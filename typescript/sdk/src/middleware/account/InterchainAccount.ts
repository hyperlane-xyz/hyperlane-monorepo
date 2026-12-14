import { BigNumber, PopulatedTransaction, ethers } from 'ethers';
import {
  InterchainAccountRouter,
  InterchainAccountRouter__factory,
} from '@hyperlane-xyz/core';
import {
  Address,
  ProtocolType,
  addBufferToGasLimit,
  addressToBytes32,
  arrayToObject,
  assert,
  bytes32ToAddress,
  eqAddress,
  formatStandardHookMetadata,
  isNullish,
  isZeroishAddress,
  objFilter,
  objMap,
  parseStandardHookMetadata,
  promiseObjAll,
  redactErrorMessage,
} from '@hyperlane-xyz/utils';

import { appFromAddressesMapHelper } from '../../contracts/contracts.js';
import {
  HyperlaneAddressesMap,
  HyperlaneContracts,
  HyperlaneContractsMap,
} from '../../contracts/types.js';
import { MultiProvider } from '../../providers/MultiProvider.js';
import { CallData as SdkCallData } from '../../providers/transactions/types.js';
import { RouterApp } from '../../router/RouterApps.js';
import { ChainMap, ChainName } from '../../types.js';
import { isMissingSelectorCallException } from '../../utils/contract.js';
import {
  estimateCallGas,
  estimateHandleGasForRecipient,
} from '../../utils/gas.js';

import {
  InterchainAccountFactories,
  interchainAccountFactories,
} from './contracts.js';
import type { PostCallsType } from './icaCalls.js';
import { AccountConfig, GetCallRemoteSettings } from './types.js';

const IGP_DEFAULT_GAS = BigNumber.from(50_000);
const ICA_OVERHEAD = BigNumber.from(50_000);
const PER_CALL_OVERHEAD = BigNumber.from(5_000);
const ICA_HANDLE_GAS_FALLBACK = BigNumber.from(200_000);
// Conservative headroom over measured ICA deployments: ~92k on V1 mainnet
// routers (139.5k undeployed vs 47.6k deployed handle) and ~86k on the
// legacy hardhat fixture.
const ICA_DEPLOYMENT_GAS_FALLBACK = BigNumber.from(150_000);

/**
 * ICA message body format: `Legacy` for routers predating
 * @hyperlane-xyz/core@8.0.0, `Salted` for the packed format with a user salt.
 */
const IcaMessageFormat = {
  Legacy: 'legacy',
  Salted: 'salted',
} as const;

type IcaMessageFormatVariant =
  | { kind: typeof IcaMessageFormat.Legacy }
  | { kind: typeof IcaMessageFormat.Salted; userSalt: string };

type IcaCall = { to: string; value: BigNumber; data: string };

/**
 * Encode the pre-@hyperlane-xyz/core@8.0.0 ICA message body.
 * Mirrors InterchainAccountMessage.encode(bytes32,bytes32,CallLib.Call[]) at core 7.1.10.
 */
function encodeLegacyIcaMessageBody(
  owner: string,
  ism: string,
  calls: IcaCall[],
): string {
  return ethers.utils.defaultAbiCoder.encode(
    ['bytes32', 'bytes32', 'tuple(bytes32 to, uint256 value, bytes data)[]'],
    [owner, ism, calls],
  );
}

export class InterchainAccount extends RouterApp<InterchainAccountFactories> {
  knownAccounts: Record<Address, AccountConfig | undefined>;

  constructor(
    contractsMap: HyperlaneContractsMap<InterchainAccountFactories>,
    multiProvider: MultiProvider,
  ) {
    super(contractsMap, multiProvider);
    this.knownAccounts = {};
  }

  override async remoteChains(chainName: string): Promise<ChainName[]> {
    return Object.keys(this.contractsMap).filter(
      (chain) => chain !== chainName,
    );
  }

  router(
    contracts: HyperlaneContracts<InterchainAccountFactories>,
  ): InterchainAccountRouter {
    return contracts.interchainAccountRouter;
  }

  static fromAddressesMap(
    addressesMap: HyperlaneAddressesMap<any>,
    multiProvider: MultiProvider,
  ): InterchainAccount {
    const helper = appFromAddressesMapHelper(
      addressesMap,
      interchainAccountFactories,
      multiProvider,
    );
    return new InterchainAccount(helper.contractsMap, helper.multiProvider);
  }

  static EMPTY_SALT = '0x' + '00'.repeat(32);

  async getAccount(
    destinationChain: ChainName,
    config: AccountConfig,
  ): Promise<Address> {
    return this.getOrDeployAccount(false, destinationChain, config);
  }

  async deployAccount(
    destinationChain: ChainName,
    config: AccountConfig,
  ): Promise<Address> {
    return this.getOrDeployAccount(true, destinationChain, config);
  }

  protected async getOrDeployAccount(
    deployIfNotExists: boolean,
    destinationChain: ChainName,
    config: AccountConfig,
  ): Promise<Address> {
    const userSalt = config.userSalt ?? InterchainAccount.EMPTY_SALT;
    const originDomain = this.multiProvider.tryGetDomainId(config.origin);
    if (isNullish(originDomain)) {
      throw new Error(
        `Origin chain (${config.origin}) metadata needed for deploying ICAs ...`,
      );
    }
    const destinationContracts = this.contractsMap[destinationChain];
    assert(
      destinationContracts?.interchainAccountRouter,
      `No interchain account router configured for ${destinationChain}`,
    );
    const destinationRouter = config.routerOverride
      ? InterchainAccountRouter__factory.connect(
          bytes32ToAddress(config.routerOverride),
          this.multiProvider.getSignerOrProvider(destinationChain),
        )
      : this.router(destinationContracts);

    // Tron uses 0x41 instead of the EVM 0xff prefix for CREATE2 address
    // derivation, so ethers.getCreate2Address cannot reproduce its result.
    const canDeriveLocally =
      this.multiProvider.getProtocol(destinationChain) ===
      ProtocolType.Ethereum;
    const bytecodeHashPromise = canDeriveLocally
      ? destinationRouter.bytecodeHash().catch((error: unknown) => {
          if (isMissingSelectorCallException(error)) return null;
          throw error;
        })
      : Promise.resolve(null);
    const [rawOriginRouter, rawIsm, bytecodeHash] = await Promise.all([
      config.localRouter ?? destinationRouter.routers(originDomain),
      config.ismOverride ?? destinationRouter.isms(originDomain),
      bytecodeHashPromise,
    ]);
    const originRouterAddress = bytes32ToAddress(rawOriginRouter);
    if (isZeroishAddress(originRouterAddress)) {
      throw new Error(
        `Origin router address is zero for ${config.origin} on ${destinationChain}`,
      );
    }

    const destinationIsmAddress = bytes32ToAddress(addressToBytes32(rawIsm));
    const owner = addressToBytes32(config.owner);
    const originRouter = addressToBytes32(originRouterAddress);
    let destinationAccount: Address;
    let legacyRouter = false;
    if (isNullish(bytecodeHash)) {
      try {
        destinationAccount = await destinationRouter[
          'getLocalInterchainAccount(uint32,bytes32,bytes32,address,bytes32)'
        ](originDomain, owner, originRouter, destinationIsmAddress, userSalt);
      } catch (error: unknown) {
        if (
          !isMissingSelectorCallException(error) ||
          userSalt !== InterchainAccount.EMPTY_SALT
        ) {
          throw error;
        }
        legacyRouter = true;
        destinationAccount = await destinationRouter[
          'getLocalInterchainAccount(uint32,address,address,address)'
        ](
          originDomain,
          bytes32ToAddress(owner),
          originRouterAddress,
          destinationIsmAddress,
        );
      }
    } else {
      const deploySalt = ethers.utils.solidityKeccak256(
        ['uint32', 'bytes32', 'bytes32', 'bytes32', 'bytes32'],
        [
          originDomain,
          owner,
          originRouter,
          ethers.utils.hexZeroPad(destinationIsmAddress, 32),
          userSalt,
        ],
      );
      destinationAccount = ethers.utils.getCreate2Address(
        destinationRouter.address,
        deploySalt,
        bytecodeHash,
      );
    }

    // If not deploying anything, return the account address.
    if (!deployIfNotExists) {
      return destinationAccount;
    }

    // If the account does not exist, deploy it.
    if (
      (await this.multiProvider
        .getProvider(destinationChain)
        .getCode(destinationAccount)) === '0x'
    ) {
      const txOverrides =
        this.multiProvider.getTransactionOverrides(destinationChain);

      // Estimate gas for deployment
      const gasEstimate = legacyRouter
        ? await destinationRouter.estimateGas[
            'getDeployedInterchainAccount(uint32,address,address,address)'
          ](
            originDomain,
            bytes32ToAddress(owner),
            originRouterAddress,
            destinationIsmAddress,
          )
        : await destinationRouter.estimateGas[
            'getDeployedInterchainAccount(uint32,bytes32,bytes32,address,bytes32)'
          ](originDomain, owner, originRouter, destinationIsmAddress, userSalt);

      // Add buffer to gas estimate
      const gasWithBuffer = addBufferToGasLimit(gasEstimate);

      // Execute deployment with buffered gas estimate
      await this.multiProvider.handleTx(
        destinationChain,
        legacyRouter
          ? destinationRouter[
              'getDeployedInterchainAccount(uint32,address,address,address)'
            ](
              originDomain,
              bytes32ToAddress(owner),
              originRouterAddress,
              destinationIsmAddress,
              { gasLimit: gasWithBuffer, ...txOverrides },
            )
          : destinationRouter[
              'getDeployedInterchainAccount(uint32,bytes32,bytes32,address,bytes32)'
            ](
              originDomain,
              owner,
              originRouter,
              destinationIsmAddress,
              userSalt,
              {
                gasLimit: gasWithBuffer,
                ...txOverrides,
              },
            ),
      );
      this.logger.debug(`Interchain account deployed at ${destinationAccount}`);
    } else {
      this.logger.debug(
        `Interchain account recovered at ${destinationAccount}`,
      );
    }

    this.knownAccounts[destinationAccount] = config;

    return destinationAccount;
  }

  /**
   * Encode the ICA message body for handle() call estimation.
   * Mirrors solidity/contracts/middleware/libs/InterchainAccountMessage.sol#encode
   */
  encodeIcaMessageBody(
    owner: string,
    ism: string,
    calls: { to: string; value: BigNumber; data: string }[],
    salt: string = ethers.constants.HashZero,
  ): string {
    const MESSAGE_TYPE_CALLS = 0;
    const prefix = ethers.utils.solidityPack(
      ['uint8', 'bytes32', 'bytes32', 'bytes32'],
      [MESSAGE_TYPE_CALLS, owner, ism, salt],
    );
    const suffix = ethers.utils.defaultAbiCoder.encode(
      ['tuple(bytes32 to, uint256 value, bytes data)[]'],
      [calls],
    );
    return ethers.utils.hexConcat([prefix, suffix]);
  }

  /**
   * Estimate gas for ICA handle() execution on destination chain.
   */
  async estimateIcaHandleGas({
    origin,
    destination,
    innerCalls,
    config,
  }: {
    origin: string;
    destination: string;
    innerCalls: SdkCallData[];
    config: AccountConfig;
  }): Promise<BigNumber> {
    const originDomain = this.multiProvider.getDomainId(origin);
    const destinationRouter = config.routerOverride
      ? InterchainAccountRouter__factory.connect(
          bytes32ToAddress(config.routerOverride),
          this.multiProvider.getProvider(destination),
        )
      : this.router(this.contractsMap[destination]);

    const localRouterAddress = config.localRouter
      ? bytes32ToAddress(config.localRouter)
      : this.routerAddress(origin);

    const remoteIsm = addressToBytes32(
      config.ismOverride ?? (await destinationRouter.isms(originDomain)),
    );

    const formattedCalls = innerCalls.map((call) => ({
      to: addressToBytes32(call.to),
      value: BigNumber.from(call.value ?? '0'),
      data: call.data,
    }));
    const owner = addressToBytes32(config.owner);
    const userSalt = config.userSalt ?? InterchainAccount.EMPTY_SALT;
    let destinationAccount: Address;
    let messageFormat: IcaMessageFormatVariant = {
      kind: IcaMessageFormat.Salted,
      userSalt,
    };
    try {
      destinationAccount = await destinationRouter[
        'getLocalInterchainAccount(uint32,bytes32,bytes32,address,bytes32)'
      ](
        originDomain,
        owner,
        addressToBytes32(localRouterAddress),
        bytes32ToAddress(remoteIsm),
        userSalt,
      );
    } catch (error: unknown) {
      if (
        !isMissingSelectorCallException(error) ||
        userSalt !== InterchainAccount.EMPTY_SALT
      ) {
        throw error;
      }
      // MinimalInterchainAccountRouter also lacks the salted overload but
      // uses the packed body, so probe the router capability instead.
      const [routerMessageFormat, account] = await Promise.all([
        this.probeIcaMessageFormat(destinationRouter, userSalt),
        destinationRouter[
          'getLocalInterchainAccount(uint32,address,address,address)'
        ](
          originDomain,
          config.owner,
          localRouterAddress,
          bytes32ToAddress(remoteIsm),
        ),
      ]);
      messageFormat = routerMessageFormat;
      destinationAccount = account;
    }

    const messageBody = this.encodeIcaMessageBodyForFormat(
      messageFormat,
      owner,
      remoteIsm,
      formattedCalls,
    );

    try {
      const mailbox = await destinationRouter.mailbox();
      const gasEstimate = await estimateHandleGasForRecipient({
        // A signer-connected contract rejects the `from: mailbox` override.
        recipient: destinationRouter.connect(
          this.multiProvider.getProvider(destination),
        ),
        origin: originDomain,
        sender: addressToBytes32(localRouterAddress),
        body: messageBody,
        mailbox,
      });

      if (gasEstimate) {
        return addBufferToGasLimit(gasEstimate);
      }
    } catch {
      // Fall through to individual call estimation
    }

    this.logger.warn(
      { destination },
      'Failed to estimate ICA handle gas, trying individual call estimation',
    );

    let provider: ethers.providers.Provider;
    let callsGas: BigNumber;
    try {
      provider = this.multiProvider.getProvider(destination);
      const individualEstimates = await Promise.all(
        formattedCalls.map((call) =>
          estimateCallGas({
            provider,
            from: destinationAccount,
            to: bytes32ToAddress(call.to),
            data: call.data,
            value: call.value,
          }),
        ),
      );
      callsGas = individualEstimates
        .reduce((sum, gas) => sum.add(gas), BigNumber.from(0))
        .add(ICA_OVERHEAD)
        .add(PER_CALL_OVERHEAD.mul(formattedCalls.length));
    } catch (error: unknown) {
      this.logger.warn(
        { destination, error: redactErrorMessage(error) },
        'Individual call estimation also failed, using static fallback',
      );
      return ICA_HANDLE_GAS_FALLBACK;
    }

    const deploymentGas = await this.estimateIcaDeploymentGas({
      destination,
      provider,
      destinationRouter,
      destinationAccount,
      messageFormat,
      originDomain,
      owner,
      localRouterAddress,
      ism: bytes32ToAddress(remoteIsm),
    });
    return addBufferToGasLimit(callsGas.add(deploymentGas));
  }

  /**
   * The public bytecodeHash() getter and the packed message body both first
   * shipped in @hyperlane-xyz/core@8.0.0, so a missing getter means the legacy body.
   */
  private async probeIcaMessageFormat(
    router: InterchainAccountRouter,
    userSalt: string,
  ): Promise<IcaMessageFormatVariant> {
    try {
      await router.bytecodeHash();
    } catch (error: unknown) {
      if (isMissingSelectorCallException(error)) {
        return { kind: IcaMessageFormat.Legacy };
      }
      throw error;
    }
    return { kind: IcaMessageFormat.Salted, userSalt };
  }

  private encodeIcaMessageBodyForFormat(
    messageFormat: IcaMessageFormatVariant,
    owner: string,
    ism: string,
    calls: IcaCall[],
  ): string {
    return messageFormat.kind === IcaMessageFormat.Legacy
      ? encodeLegacyIcaMessageBody(owner, ism, calls)
      : this.encodeIcaMessageBody(owner, ism, calls, messageFormat.userSalt);
  }

  /**
   * Gas to deploy the destination ICA, or zero if it already has code.
   * Falls back to ICA_DEPLOYMENT_GAS_FALLBACK when the deployment status or
   * cost cannot be determined.
   */
  private async estimateIcaDeploymentGas({
    destination,
    provider,
    destinationRouter,
    destinationAccount,
    messageFormat,
    originDomain,
    owner,
    localRouterAddress,
    ism,
  }: {
    destination: ChainName;
    provider: ethers.providers.Provider;
    destinationRouter: InterchainAccountRouter;
    destinationAccount: Address;
    messageFormat: IcaMessageFormatVariant;
    originDomain: number;
    owner: string;
    localRouterAddress: Address;
    ism: Address;
  }): Promise<BigNumber> {
    let code: string;
    try {
      code = await provider.getCode(destinationAccount);
    } catch (error: unknown) {
      this.logger.warn(
        { destination, destinationAccount, error: redactErrorMessage(error) },
        'Failed to check ICA deployment, assuming it is undeployed and using the deployment gas fallback',
      );
      return ICA_DEPLOYMENT_GAS_FALLBACK;
    }
    if (code !== '0x') {
      return BigNumber.from(0);
    }
    try {
      // The standalone estimate includes intrinsic and calldata gas that the
      // in-handle() deployment does not pay; kept as headroom.
      return await (messageFormat.kind === IcaMessageFormat.Legacy
        ? destinationRouter.estimateGas[
            'getDeployedInterchainAccount(uint32,address,address,address)'
          ](originDomain, bytes32ToAddress(owner), localRouterAddress, ism)
        : destinationRouter.estimateGas[
            'getDeployedInterchainAccount(uint32,bytes32,bytes32,address,bytes32)'
          ](
            originDomain,
            owner,
            addressToBytes32(localRouterAddress),
            ism,
            messageFormat.userSalt,
          ));
    } catch (error: unknown) {
      this.logger.warn(
        { destination, destinationAccount, error: redactErrorMessage(error) },
        'Failed to estimate ICA deployment gas, using the deployment gas fallback',
      );
      return ICA_DEPLOYMENT_GAS_FALLBACK;
    }
  }

  // meant for ICA governance to return the populatedTx
  async getCallRemote({
    chain,
    destination,
    innerCalls,
    config,
    hookMetadata,
  }: GetCallRemoteSettings): Promise<PopulatedTransaction> {
    const localRouter = config.localRouter
      ? InterchainAccountRouter__factory.connect(
          bytes32ToAddress(config.localRouter),
          this.multiProvider.getSignerOrProvider(chain),
        )
      : this.router(this.contractsMap[chain]);
    const originDomain = this.multiProvider.getDomainId(chain);
    const remoteDomain = this.multiProvider.getDomainId(destination);

    const remoteRouter = addressToBytes32(
      config.routerOverride ?? this.routerAddress(destination),
    );
    // ISMs are indexed by origin domain (where messages come FROM)
    // For legacy routers, we need to use routerOverride to get the ISM
    const destinationRouterForIsm = config.routerOverride
      ? InterchainAccountRouter__factory.connect(
          bytes32ToAddress(config.routerOverride),
          this.multiProvider.getProvider(destination),
        )
      : this.router(this.contractsMap[destination]);
    const remoteIsm = addressToBytes32(
      config.ismOverride ?? (await destinationRouterForIsm.isms(originDomain)),
    );

    // Handle both string and object hookMetadata formats
    const resolvedHookMetadata =
      typeof hookMetadata === 'string'
        ? hookMetadata
        : hookMetadata
          ? formatStandardHookMetadata({
              msgValue: hookMetadata.msgValue
                ? BigInt(hookMetadata.msgValue)
                : undefined,
              gasLimit: hookMetadata.gasLimit
                ? BigInt(hookMetadata.gasLimit)
                : undefined,
              refundAddress: hookMetadata.refundAddress,
            })
          : '0x';

    const gasLimitForQuote =
      typeof hookMetadata === 'object' && hookMetadata?.gasLimit
        ? BigNumber.from(hookMetadata.gasLimit)
        : resolvedHookMetadata !== '0x'
          ? (this.extractGasLimitFromMetadata(resolvedHookMetadata) ??
            IGP_DEFAULT_GAS)
          : IGP_DEFAULT_GAS;

    const formattedCalls = innerCalls.map((call) => ({
      to: addressToBytes32(call.to),
      value: BigNumber.from(call.value ?? '0'),
      data: call.data,
    }));
    const userSalt = config.userSalt ?? InterchainAccount.EMPTY_SALT;

    let quote: BigNumber;
    try {
      quote = await localRouter['quoteGasPayment(uint32,uint256)'](
        remoteDomain,
        gasLimitForQuote,
      );
    } catch {
      // Legacy ICA routers have broken quoteGasPayment that doesn't use hookMetadata.
      // Query the mailbox directly to get accurate quote with our metadata.
      // The origin router builds the dispatched body. Its format is probed
      // rather than inferred from the quote error, which a hook can also raise.
      const messageFormat = await this.probeIcaMessageFormat(
        localRouter,
        userSalt,
      );
      assert(
        messageFormat.kind !== IcaMessageFormat.Legacy ||
          userSalt === InterchainAccount.EMPTY_SALT,
        `User salts are not supported by the pre-8.0.0 ICA router on ${chain}`,
      );
      const mailboxAddress = await localRouter.mailbox();
      const mailbox = new ethers.Contract(
        mailboxAddress,
        [
          'function quoteDispatch(uint32,bytes32,bytes,bytes,address) view returns (uint256)',
          'function defaultHook() view returns (address)',
        ],
        this.multiProvider.getProvider(chain),
      );
      const defaultHook = await mailbox.defaultHook();
      const messageBody = this.encodeIcaMessageBodyForFormat(
        messageFormat,
        addressToBytes32(config.owner),
        remoteIsm,
        formattedCalls,
      );
      quote = await mailbox[
        'quoteDispatch(uint32,bytes32,bytes,bytes,address)'
      ](
        remoteDomain,
        remoteRouter,
        messageBody,
        resolvedHookMetadata,
        defaultHook,
      );
    }

    // An empty salt keeps the 5-arg overload so selector-scoped permissions
    // granted to existing callers (e.g. AccessManager roles) stay valid.
    if (userSalt === InterchainAccount.EMPTY_SALT) {
      return localRouter.populateTransaction[
        'callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32,uint256,bytes)[],bytes)'
      ](
        remoteDomain,
        remoteRouter,
        remoteIsm,
        formattedCalls,
        resolvedHookMetadata,
        { value: quote },
      );
    }
    return localRouter.populateTransaction[
      'callRemoteWithOverrides(uint32,bytes32,bytes32,(bytes32,uint256,bytes)[],bytes,bytes32)'
    ](
      remoteDomain,
      remoteRouter,
      remoteIsm,
      formattedCalls,
      resolvedHookMetadata,
      userSalt,
      { value: quote },
    );
  }

  private extractGasLimitFromMetadata(metadata: string): BigNumber | null {
    const parsed = parseStandardHookMetadata(metadata);
    return parsed ? BigNumber.from(parsed.gasLimit) : null;
  }

  // general helper for different overloaded callRemote functions
  // can override the gasLimit by StandardHookMetadata.overrideGasLimit for optional hookMetadata here
  async callRemote({
    chain,
    destination,
    innerCalls,
    config,
    hookMetadata,
  }: GetCallRemoteSettings): Promise<void> {
    await this.multiProvider.sendTransaction(
      chain,
      this.getCallRemote({
        chain,
        destination,
        innerCalls,
        config,
        hookMetadata,
      }),
    );
  }
}

export async function buildInterchainAccountApp(
  multiProvider: MultiProvider,
  chain: ChainName,
  config: AccountConfig,
  coreAddressesByChain: ChainMap<Record<string, string>>,
): Promise<InterchainAccount> {
  if (!config.localRouter) {
    throw new Error('localRouter is required for account deployment');
  }

  let remoteIcaAddresses: ChainMap<{ interchainAccountRouter: Address }>;
  const localChainAddresses = coreAddressesByChain[chain];
  // if the user specified a custom router address we need to retrieve the remote ica addresses
  // configured on the user provided router, otherwise we use the ones defined in the registry
  if (
    localChainAddresses?.interchainAccountRouter &&
    eqAddress(config.localRouter, localChainAddresses.interchainAccountRouter)
  ) {
    remoteIcaAddresses = objMap(coreAddressesByChain, (_, chainAddresses) => ({
      interchainAccountRouter: chainAddresses.interchainAccountRouter,
    }));
  } else {
    const currentIca = InterchainAccountRouter__factory.connect(
      config.localRouter,
      multiProvider.getSigner(chain),
    );

    const knownDomains = await currentIca.domains();
    remoteIcaAddresses = await promiseObjAll(
      objMap(arrayToObject(knownDomains.map(String)), async (domainId) => {
        const routerAddress = await currentIca.routers(domainId);

        return { interchainAccountRouter: bytes32ToAddress(routerAddress) };
      }),
    );
  }

  // remove the undefined or 0 addresses values
  remoteIcaAddresses = objFilter(
    remoteIcaAddresses,
    (
      _chainId,
      chainAddresses,
    ): chainAddresses is { interchainAccountRouter: Address } =>
      !!chainAddresses.interchainAccountRouter &&
      !isZeroishAddress(chainAddresses.interchainAccountRouter),
  );

  const addressesMap: HyperlaneAddressesMap<any> = {
    [chain]: {
      interchainAccountRouter: config.localRouter,
    },
    ...remoteIcaAddresses,
  };
  return InterchainAccount.fromAddressesMap(addressesMap, multiProvider);
}

export async function deployInterchainAccount(
  multiProvider: MultiProvider,
  chain: ChainName,
  config: AccountConfig,
  coreAddressesByChain: ChainMap<Record<string, string>>,
): Promise<Address> {
  const interchainAccountApp: InterchainAccount =
    await buildInterchainAccountApp(
      multiProvider,
      chain,
      config,
      coreAddressesByChain,
    );
  return interchainAccountApp.deployAccount(chain, config);
}

export async function shareCallsWithPrivateRelayer(
  serverUrl: string,
  payload: PostCallsType,
): Promise<Response> {
  const resp = await fetch(serverUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    // Read body
    const body = await resp.text();
    throw new Error(
      `Failed to share calls with relayer: ${resp.status} ${body}`,
    );
  }

  return resp;
}
