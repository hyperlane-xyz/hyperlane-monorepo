import {
  BigNumber,
  PopulatedTransaction,
  constants as ethersConstants,
  utils,
} from 'ethers';

import {
  ERC20,
  ERC20__factory,
  ERC4626__factory,
  HypERC20,
  HypERC20Collateral,
  HypERC20Collateral__factory,
  HypERC20__factory,
  HypERC4626,
  HypERC4626Collateral,
  HypERC4626Collateral__factory,
  HypERC4626OwnerCollateral,
  HypERC4626OwnerCollateral__factory,
  HypERC4626__factory,
  HypXERC20,
  HypXERC20Lockbox,
  HypXERC20Lockbox__factory,
  HypXERC20__factory,
  IFiatToken__factory,
  IPostDispatchHook__factory,
  ITokenBridge__factory,
  IXERC20,
  IXERC20VS,
  IXERC20VS__factory,
  IXERC20__factory,
  MovableCollateralRouter,
  MovableCollateralRouter__factory,
  PredicateRouterWrapper__factory,
  StaticAggregationHook__factory,
  TokenRouter,
  TokenRouter__factory,
} from '@hyperlane-xyz/core';
import {
  Address,
  Domain,
  LazyAsync,
  Numberish,
  ProtocolType,
  ZERO_ADDRESS_HEX_32,
  addressToByteHexString,
  addressToBytes32,
  assert,
  bytes32ToAddress,
  convertToProtocolAddress,
  concurrentMap,
  eqAddress,
  isNullish,
  isZeroishAddress,
  normalizeAddress,
  strip0x,
  stringifyObject,
} from '@hyperlane-xyz/utils';

import { BaseEvmAdapter } from '../../app/MultiProtocolApp.js';
import { UIN256_MAX_VALUE } from '../../consts/numbers.js';
import { EthJsonRpcBlockParameterTag } from '../../metadata/chainMetadataTypes.js';
import { OnchainHookType } from '../../hook/types.js';
import type { MultiProviderAdapter } from '../../providers/MultiProviderAdapter.js';
import { ChainName } from '../../types.js';
import {
  fetchPackageVersion,
  isValidContractVersion,
  throwIfNotMissingSelector,
} from '../../utils/contract.js';
import {
  TokenMetadata,
  XERC20AevoCapConfig,
  XERC20AevoCapType,
  XERC20AevoLimitConfig,
} from '../types.js';
import { AEVO_OUTSTANDING_SELECTOR, XERC20_AEVO_ABI } from '../xerc20-abi.js';

import {
  AevoMintAuthority,
  IHypCollateralFiatAdapter,
  IHypTokenAdapter,
  IHypVSXERC20Adapter,
  IHypXERC20Adapter,
  IMovableCollateralRouterAdapter,
  IPredicateAwareAdapter,
  ITokenAdapter,
  IXERC20Adapter,
  IXERC20VSAdapter,
  InterchainGasQuote,
  Quote,
  QuoteTransferRemoteParams,
  RateLimitMidPoint,
  TransferParams,
  TransferRemoteParams,
  toAevoLimits,
  xERC20Limits,
} from './ITokenAdapter.js';
import { buildBlockTagOverrides } from './utils.js';

// Ensures an address is in EVM hex format (e.g. converts Tron bs58 addresses)
const toEvmAddress = (address: Address): Address =>
  convertToProtocolAddress(address, ProtocolType.Ethereum);

// An estimate of the gas amount for a typical EVM token router transferRemote transaction
// Computed by estimating on a few different chains, taking the max, and then adding ~50% padding
export const EVM_TRANSFER_REMOTE_GAS_ESTIMATE = 450_000n;
const TOKEN_FEE_CONTRACT_VERSION = '10.0.0';
const TOKEN_IGP_CONTRACT_VERSION = '11.0.0';
type RawTupleQuote = { 0: string; 1: BigNumber };
type RawTokenBridgeQuote = { token: string; amount: BigNumber };

// Interacts with native currencies
export class EvmNativeTokenAdapter
  extends BaseEvmAdapter
  implements ITokenAdapter<PopulatedTransaction>
{
  async getBalance(address: Address): Promise<bigint> {
    const balance = await this.getProvider().getBalance(toEvmAddress(address));
    return BigInt(balance.toString());
  }

  async getMetadata(): Promise<TokenMetadata> {
    const { nativeToken } = this.multiProvider.getChainMetadata(this.chainName);
    assert(
      nativeToken,
      `Native token data is required for ${EvmNativeTokenAdapter.name}`,
    );

    return {
      name: nativeToken.name,
      symbol: nativeToken.symbol,
      decimals: nativeToken.decimals,
    };
  }

  async getMinimumTransferAmount(_recipient: Address): Promise<bigint> {
    return 0n;
  }

  async isApproveRequired(
    _owner: Address,
    _spender: Address,
    _weiAmountOrId: Numberish,
  ): Promise<boolean> {
    return false;
  }

  async isRevokeApprovalRequired(
    _owner: Address,
    _spender: Address,
  ): Promise<boolean> {
    return false;
  }

  async populateApproveTx(
    _params: TransferParams,
  ): Promise<PopulatedTransaction> {
    throw new Error('Approve not required for native tokens');
  }

  async populateTransferTx({
    weiAmountOrId,
    recipient,
  }: TransferParams): Promise<PopulatedTransaction> {
    assert(
      !isZeroishAddress(recipient),
      `Refusing to construct EVM native transfer to zero address (${recipient})`,
    );
    const value = BigNumber.from(weiAmountOrId.toString());
    return { value, to: toEvmAddress(recipient) };
  }

  async getTotalSupply(): Promise<bigint | undefined> {
    // Not implemented, native tokens don't have an accessible total supply
    return undefined;
  }
}

// Interacts with ERC20/721 contracts
export class EvmTokenAdapter<T extends ERC20 = ERC20>
  extends EvmNativeTokenAdapter
  implements ITokenAdapter<PopulatedTransaction>
{
  public readonly contract: T;

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
    public readonly contractFactory: any = ERC20__factory,
  ) {
    super(chainName, multiProvider, addresses);
    this.contract = contractFactory.connect(
      addresses.token,
      this.getProvider(),
    );
  }

  override async getBalance(address: Address): Promise<bigint> {
    const balance = await this.readAs(
      address,
      () => this.contract.populateTransaction.balanceOf(toEvmAddress(address)),
      () => this.contract.balanceOf(toEvmAddress(address)),
    );
    return BigInt(balance.toString());
  }

  /**
   * Reads a view function, as the account itself when that is possible and
   * necessary. Seismic executes unsigned `eth_call`s with `msg.sender = 0x0`,
   * and shielded tokens only reveal `balanceOf`/`allowance` to the account in
   * question, so on a Seismic chain where the adapter was given that
   * account's signer the read is sent as a signed read. Everywhere else this
   * is the plain contract call.
   *
   * @param account  the account whose state is read
   * @param populate the typed call (`contract.populateTransaction.fn(...)`),
   *                 only invoked for the signed read
   * @param read     the plain typed call, used everywhere else
   */
  protected async readAs(
    account: Address,
    populate: () => Promise<PopulatedTransaction>,
    read: () => Promise<BigNumber>,
  ): Promise<BigNumber> {
    const signer = this.multiProvider.tryGetSeismicSigner(this.chainName);
    if (!signer || !eqAddress(await signer.getAddress(), account)) {
      return BigNumber.from(await read());
    }
    const { data } = await populate();
    assert(data, 'Expected calldata for signed read');
    const result = await signer.signedCall({ to: this.contract.address, data });
    // Typechain's typed Interface only accepts literal names; decode through
    // the generic ethers Interface using the call's own selector.
    const iface: utils.Interface = this.contract.interface;
    const fn = iface.getFunction(utils.hexDataSlice(data, 0, 4));
    const [value] = iface.decodeFunctionResult(fn, result);
    return BigNumber.from(value);
  }

  override async getMetadata(isNft?: boolean): Promise<TokenMetadata> {
    const [decimals, symbol, name] = await Promise.all([
      isNft ? 0 : this.contract.decimals(),
      this.contract.symbol(),
      this.contract.name(),
    ]);
    return { decimals, symbol, name };
  }

  override async isApproveRequired(
    owner: Address,
    spender: Address,
    weiAmountOrId: Numberish,
  ): Promise<boolean> {
    // readAs normalizes foreign BigNumberish values (e.g. a native bigint from
    // a provider that isn't a true ethers v5 BigNumber) so the comparison
    // methods below are always safe to call.
    const allowance = await this.allowanceAs(owner, spender);
    return allowance.lt(weiAmountOrId);
  }

  async isRevokeApprovalRequired(
    owner: Address,
    spender: Address,
  ): Promise<boolean> {
    const allowance = await this.allowanceAs(owner, spender);
    return !allowance.isZero();
  }

  /** `allowance(owner, spender)` read as `owner` where that matters (see readAs). */
  protected allowanceAs(owner: Address, spender: Address): Promise<BigNumber> {
    return this.readAs(
      owner,
      () =>
        this.contract.populateTransaction.allowance(
          toEvmAddress(owner),
          toEvmAddress(spender),
        ),
      () => this.contract.allowance(toEvmAddress(owner), toEvmAddress(spender)),
    );
  }

  override populateApproveTx({
    weiAmountOrId,
    recipient,
  }: TransferParams): Promise<PopulatedTransaction> {
    assert(
      !isZeroishAddress(recipient),
      `Refusing to approve to zero address (${recipient})`,
    );
    return this.contract.populateTransaction.approve(
      toEvmAddress(recipient),
      weiAmountOrId.toString(),
    );
  }

  override populateTransferTx({
    weiAmountOrId,
    recipient,
  }: TransferParams): Promise<PopulatedTransaction> {
    assert(
      !isZeroishAddress(recipient),
      `Refusing to construct ERC20 transfer to zero address (${recipient})`,
    );
    return this.contract.populateTransaction.transfer(
      toEvmAddress(recipient),
      weiAmountOrId.toString(),
    );
  }

  async getTotalSupply(): Promise<bigint> {
    const totalSupply = await this.contract.totalSupply();
    return totalSupply.toBigInt();
  }
}

// Interacts with Hyp Synthetic token contracts (aka 'HypTokens')
export class EvmHypSyntheticAdapter
  extends EvmTokenAdapter<HypERC20>
  implements IHypTokenAdapter<PopulatedTransaction>, IPredicateAwareAdapter
{
  protected predicateWrapperAddress: Address | null | undefined;

  clearPredicateCache(): void {
    this.predicateWrapperAddress = undefined;
  }

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
    public readonly contractFactory: any = HypERC20__factory,
  ) {
    super(chainName, multiProvider, addresses, contractFactory);
  }

  override async isApproveRequired(
    owner: Address,
    spender: Address,
    weiAmountOrId: Numberish,
  ): Promise<boolean> {
    if (eqAddress(spender, this.addresses.token)) {
      // Synthetics with PredicateWrapper need approval to the wrapper instead.
      // Without a wrapper, only a token-paid fee hook needs a router allowance.
      const predicateWrapper = await this.getPredicateWrapperAddress();
      if (predicateWrapper) {
        return super.isApproveRequired(owner, predicateWrapper, weiAmountOrId);
      }

      if (!(await this.hasTokenFeeHook())) {
        return false;
      }
    }

    // Token-paid gas and external spenders use the standard ERC20 allowance check.
    return super.isApproveRequired(owner, spender, weiAmountOrId);
  }

  override async isRevokeApprovalRequired(
    owner: Address,
    spender: Address,
  ): Promise<boolean> {
    if (eqAddress(spender, this.addresses.token)) {
      // When a predicate wrapper is present, allowance was granted to the wrapper.
      // Check whether the wrapper has a non-zero allowance that must be revoked first
      // (relevant for USDT-like tokens that require zeroing before re-approval).
      const predicateWrapper = await this.getPredicateWrapperAddress();
      if (predicateWrapper) {
        return super.isRevokeApprovalRequired(owner, predicateWrapper);
      }

      // Synthetic ERC20s allow replacing a nonzero router allowance directly.
      return false;
    }
    return super.isRevokeApprovalRequired(owner, spender);
  }

  override async populateApproveTx(
    params: TransferParams,
  ): Promise<PopulatedTransaction> {
    if (eqAddress(params.recipient, this.addresses.token)) {
      // Synthetics with PredicateWrapper approve the wrapper, not the route contract
      const predicateWrapper = await this.getPredicateWrapperAddress();
      if (predicateWrapper) {
        return this.contract.populateTransaction.approve(
          predicateWrapper,
          params.weiAmountOrId.toString(),
        );
      }
    }

    // External spender or no predicate wrapper — standard ERC20 approve
    return super.populateApproveTx(params);
  }

  async getPredicateWrapperAddress(): Promise<Address | null> {
    if (this.predicateWrapperAddress !== undefined) {
      return this.predicateWrapperAddress;
    }

    const hookAddress = await this.contract.hook();

    if (hookAddress === ethersConstants.AddressZero) {
      this.predicateWrapperAddress = null;
      return null;
    }

    const provider = this.getProvider();
    const warpRouteAddress = this.addresses.token.toLowerCase();

    // findPredicateWrapperInHook returns null when the hook structure contains no
    // matching wrapper (a confirmed structural absence). Any exception here is an
    // unexpected RPC/network failure — don't cache null so the next call can retry.
    const foundWrapper = await this.findPredicateWrapperInHook(
      hookAddress,
      warpRouteAddress,
      provider,
    );

    this.predicateWrapperAddress = foundWrapper;
    return this.predicateWrapperAddress;
  }

  private async findPredicateWrapperInHook(
    hookAddress: Address,
    warpRouteAddress: string,
    provider: ReturnType<typeof this.getProvider>,
  ): Promise<Address | null> {
    const hook = IPostDispatchHook__factory.connect(hookAddress, provider);

    let hookType: number;
    try {
      hookType = await hook.hookType();
    } catch (error: unknown) {
      // CALL_EXCEPTION means the contract at hookAddress doesn't implement hookType()
      // (e.g. an old or incompatible hook). Treat as "no wrapper here".
      // Any other error (network timeout, RPC failure) is unexpected — rethrow.
      if (
        error instanceof Error &&
        'code' in error &&
        error.code === 'CALL_EXCEPTION'
      )
        return null;
      throw error;
    }

    if (hookType === OnchainHookType.PREDICATE_ROUTER_WRAPPER) {
      const wrapper = PredicateRouterWrapper__factory.connect(
        hookAddress,
        provider,
      );
      const warpRouteFromWrapper = await wrapper.warpRoute();
      const matches = warpRouteFromWrapper.toLowerCase() === warpRouteAddress;
      if (matches) {
        return hookAddress;
      }
    }

    if (hookType === OnchainHookType.AGGREGATION) {
      const aggregationHook = StaticAggregationHook__factory.connect(
        hookAddress,
        provider,
      );
      const subHooks = await aggregationHook.hooks('0x');
      for (const subHook of subHooks) {
        const found = await this.findPredicateWrapperInHook(
          subHook,
          warpRouteAddress,
          provider,
        );
        if (found) {
          return found;
        }
      }
    }

    // Known constraint: recursion only descends into AGGREGATION hooks.
    // FALLBACK_ROUTING, DOMAIN_ROUTING, and AMOUNT_ROUTING hooks are not traversed.
    // In practice this is fine because PredicateWrapperDeployer always places the
    // wrapper inside a StaticAggregationHook. A wrapper nested inside a routing hook
    // would not be detected and predicate support would silently degrade to disabled.
    return null;
  }

  getDomains(): Promise<Domain[]> {
    return this.contract.domains();
  }

  async getRouterAddress(domain: Domain): Promise<Buffer> {
    const routerAddressesAsBytes32 = await this.contract.routers(domain);
    // Evm addresses will be padded with 12 bytes
    if (routerAddressesAsBytes32.startsWith('0x000000000000000000000000')) {
      return Buffer.from(
        strip0x(bytes32ToAddress(routerAddressesAsBytes32)),
        'hex',
      );
      // Otherwise leave the address unchanged
    } else {
      return Buffer.from(strip0x(routerAddressesAsBytes32), 'hex');
    }
  }

  async getAllRouters(): Promise<Array<{ domain: Domain; address: Buffer }>> {
    const domains = await this.getDomains();
    const routers: Buffer[] = await Promise.all(
      domains.map((d) => this.getRouterAddress(d)),
    );
    return domains.map((d, i) => ({ domain: d, address: routers[i] }));
  }

  async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint | undefined> {
    const overrides = buildBlockTagOverrides(options?.blockTag);
    const totalSupply = await this.contract.totalSupply(overrides);
    return totalSupply.toBigInt();
  }

  async getContractPackageVersion() {
    return fetchPackageVersion(
      this.getProvider(),
      this.contract.address,
      this.logger,
    );
  }

  async quoteTransferRemoteGas({
    destination,
    recipient,
    amount,
  }: QuoteTransferRemoteParams): Promise<InterchainGasQuote> {
    const contractVersion = await this.getContractPackageVersion();
    const hasQuoteTransferRemote = isValidContractVersion(
      contractVersion,
      TOKEN_FEE_CONTRACT_VERSION,
    );
    // Version does not support quoteTransferRemote defaulting to quoteGasPayment
    if (!hasQuoteTransferRemote) {
      const gasPayment = await this.contract.quoteGasPayment(destination);
      return { igpQuote: { amount: BigInt(gasPayment.toString()) } };
    }

    assert(
      !isNullish(amount),
      'Amount must be defined for quoteTransferRemoteGas',
    );
    assert(recipient, 'Recipient must be defined for quoteTransferRemoteGas');

    const recipBytes32 = addressToBytes32(addressToByteHexString(recipient));
    const rawQuotes: RawTupleQuote[] = await this.contract[
      'quoteTransferRemote(uint32,bytes32,uint256)'
    ](destination, recipBytes32, amount.toString());

    // Per the TokenRouter.quoteTransferRemote convention the contract returns:
    //   [0] gas payment (native when feeToken()==address(0), else token())
    //   [1] transfer amount + internal warp route fee (denominated in token())
    //   [2] external bridging fee (denominated in token())
    // Subtract the transfer amount from index 1 so only the fee portion remains.
    // This must happen before classifying quotes by denom: for native routes
    // (token()==address(0)) index 1 is denominated in address(0), so leaving the
    // bridged amount in would miscount it as a native fee and inflate the IGP quote.
    const feeQuotes = rawQuotes.map((q, i) => ({
      addressOrDenom: q[0],
      amount: BigInt(q[1].toString()) - (i === 1 ? amount : 0n),
    }));

    // Native fees (denom == address(0)) → msg.value sent with transferRemote.
    const nativeAmount = feeQuotes
      .filter((q) => isZeroishAddress(q.addressOrDenom))
      .reduce((sum, q) => sum + q.amount, 0n);

    // ERC20 fees → must be approved before transferRemote.
    const erc20Quotes = feeQuotes.filter(
      (q) => !isZeroishAddress(q.addressOrDenom),
    );
    const erc20Denoms = new Set(
      erc20Quotes.map((q) => q.addressOrDenom.toLowerCase()),
    );
    assert(
      erc20Denoms.size <= 1,
      `Unexpected multi-token ERC20 fee quotes: ${[...erc20Denoms].join(', ')}`,
    );
    const tokenFeeAmount = erc20Quotes.reduce((sum, q) => sum + q.amount, 0n);
    const tokenFeeQuote: Quote | undefined =
      tokenFeeAmount > 0n
        ? {
            addressOrDenom: erc20Quotes[0].addressOrDenom,
            amount: tokenFeeAmount,
          }
        : undefined;

    return {
      igpQuote: { amount: nativeAmount },
      tokenFeeQuote,
    };
  }

  protected async hasTokenFeeHook(): Promise<boolean> {
    if (
      !isValidContractVersion(
        await this.getContractPackageVersion(),
        TOKEN_IGP_CONTRACT_VERSION,
      )
    ) {
      return false;
    }
    return !isZeroishAddress(await this.contract.feeHook());
  }

  /**
   * Check if this warp route supports Predicate attestations
   * @returns True if a PredicateRouterWrapper is configured on the hook
   */
  async supportsAttestation(): Promise<boolean> {
    const wrapperAddress = await this.getPredicateWrapperAddress();
    return wrapperAddress !== null;
  }

  protected async populatePredicateTransferRemoteTx(
    params: TransferRemoteParams,
    nativeValue: bigint,
  ): Promise<PopulatedTransaction> {
    const { weiAmountOrId, destination, recipient, attestation } = params;
    assert(attestation, 'attestation is required');

    const predicateWrapperAddress = await this.getPredicateWrapperAddress();
    if (!predicateWrapperAddress) {
      throw new Error(
        'Attestation provided but no PredicateRouterWrapper detected on warp route hook. ' +
          'Attestations can only be used with routes that have a PredicateRouterWrapper configured.',
      );
    }

    let { interchainGas } = params;
    if (!interchainGas) {
      interchainGas = await this.quoteTransferRemoteGas({
        destination,
        recipient,
        amount: BigInt(weiAmountOrId),
      });
    }

    nativeValue += interchainGas.igpQuote.amount;
    if (
      !interchainGas.tokenFeeQuote?.addressOrDenom ||
      isZeroishAddress(interchainGas.tokenFeeQuote?.addressOrDenom)
    ) {
      nativeValue += interchainGas.tokenFeeQuote?.amount ?? 0n;
    }

    const recipBytes32 = addressToBytes32(addressToByteHexString(recipient));

    const predicateWrapper = PredicateRouterWrapper__factory.connect(
      predicateWrapperAddress,
      this.getProvider(),
    );

    const contractAttestation = {
      uuid: attestation.uuid,
      expiration: attestation.expiration,
      attester: attestation.attester,
      signature: attestation.signature,
    };

    return predicateWrapper.populateTransaction.transferRemoteWithAttestation(
      contractAttestation,
      destination,
      recipBytes32,
      weiAmountOrId,
      { value: nativeValue.toString() },
    );
  }

  async populateTransferRemoteTx(
    params: TransferRemoteParams,
    nativeValue = 0n,
  ): Promise<PopulatedTransaction> {
    const { weiAmountOrId, destination, recipient, attestation } = params;

    if (attestation) {
      return this.populatePredicateTransferRemoteTx(params, nativeValue);
    }

    let { interchainGas } = params;
    if (!interchainGas)
      interchainGas = await this.quoteTransferRemoteGas({
        destination,
        recipient,
        amount: BigInt(weiAmountOrId),
      });

    // add igp to native value
    nativeValue += interchainGas.igpQuote.amount;

    // add token fee to native value if the denom is undefined or zero address (native token)
    if (
      !interchainGas.tokenFeeQuote?.addressOrDenom ||
      isZeroishAddress(interchainGas.tokenFeeQuote?.addressOrDenom)
    ) {
      nativeValue += interchainGas.tokenFeeQuote?.amount ?? 0n;
    }

    const recipBytes32 = addressToBytes32(addressToByteHexString(recipient));
    return this.contract.populateTransaction[
      'transferRemote(uint32,bytes32,uint256)'
    ](destination, recipBytes32, weiAmountOrId, {
      value: nativeValue.toString(),
    });
  }
}

class BaseEvmHypCollateralAdapter
  extends EvmHypSyntheticAdapter
  implements IHypTokenAdapter<PopulatedTransaction>
{
  public readonly collateralContract: TokenRouter;
  protected readonly wrappedTokenAddress = new LazyAsync(() =>
    this.loadWrappedTokenAddress(),
  );

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);
    this.collateralContract = TokenRouter__factory.connect(
      addresses.token,
      this.getProvider(),
    );
  }

  async getWrappedTokenAddress(): Promise<Address> {
    return this.wrappedTokenAddress.get();
  }

  protected async loadWrappedTokenAddress(): Promise<Address> {
    return this.collateralContract.token();
  }

  protected async getWrappedTokenAdapter(): Promise<EvmTokenAdapter> {
    return new EvmTokenAdapter(this.chainName, this.multiProvider, {
      token: await this.getWrappedTokenAddress(),
    });
  }

  // TODO(seismic): WarpCore.validateDestinationCollateral reads the router's
  // own collateral balance (`balanceOf(router)`) unsigned. A shielded
  // collateral token on a Seismic destination rejects that for anyone but the
  // router, so such routes need either a public collateral getter on the token
  // or a router-side view; the sender's signer cannot help here.
  override async getBalance(address: Address): Promise<bigint> {
    const wrappedTokenAdapter = await this.getWrappedTokenAdapter();
    return wrappedTokenAdapter.getBalance(address);
  }

  override async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint | undefined> {
    const wrappedTokenAddress = await this.getWrappedTokenAddress();
    const wrappedContract = ERC20__factory.connect(
      wrappedTokenAddress,
      this.getProvider(),
    );
    const overrides = buildBlockTagOverrides(options?.blockTag);
    const balance = await wrappedContract.balanceOf(
      this.addresses.token,
      overrides,
    );
    return BigInt(balance.toString());
  }

  override getMetadata(isNft?: boolean): Promise<TokenMetadata> {
    return this.getWrappedTokenAdapter().then((t) => t.getMetadata(isNft));
  }

  override async isApproveRequired(
    owner: Address,
    spender: Address,
    weiAmountOrId: Numberish,
  ): Promise<boolean> {
    const wrappedTokenAdapter = await this.getWrappedTokenAdapter();
    let effectiveSpender = spender;
    if (eqAddress(spender, this.addresses.token)) {
      const predicateWrapper = await this.getPredicateWrapperAddress();
      if (predicateWrapper) effectiveSpender = predicateWrapper;
    }
    return wrappedTokenAdapter.isApproveRequired(
      owner,
      effectiveSpender,
      weiAmountOrId,
    );
  }

  override async isRevokeApprovalRequired(
    owner: Address,
    spender: Address,
  ): Promise<boolean> {
    const collateral = await this.getWrappedTokenAdapter();
    let effectiveSpender = spender;
    if (eqAddress(spender, this.addresses.token)) {
      const predicateWrapper = await this.getPredicateWrapperAddress();
      if (predicateWrapper) effectiveSpender = predicateWrapper;
    }
    return collateral.isRevokeApprovalRequired(owner, effectiveSpender);
  }

  override async populateApproveTx(
    params: TransferParams,
  ): Promise<PopulatedTransaction> {
    const wrappedTokenAdapter = await this.getWrappedTokenAdapter();
    let effectiveRecipient = params.recipient;
    if (eqAddress(params.recipient, this.addresses.token)) {
      const predicateWrapper = await this.getPredicateWrapperAddress();
      if (predicateWrapper) effectiveRecipient = predicateWrapper;
    }
    return wrappedTokenAdapter.populateApproveTx({
      ...params,
      recipient: effectiveRecipient,
    });
  }

  /**
   * Check if this warp route supports Predicate attestations
   * @returns True if a PredicateRouterWrapper is configured on the hook
   */
  async supportsAttestation(): Promise<boolean> {
    const wrapperAddress = await this.getPredicateWrapperAddress();
    return wrapperAddress !== null;
  }

  override async populateTransferRemoteTx(
    params: TransferRemoteParams,
    nativeValue = 0n,
  ): Promise<PopulatedTransaction> {
    if (params.attestation) {
      return this.populatePredicateTransferRemoteTx(params, nativeValue);
    }

    return super.populateTransferRemoteTx(params, nativeValue);
  }

  override populateTransferTx(
    params: TransferParams,
  ): Promise<PopulatedTransaction> {
    return this.getWrappedTokenAdapter().then((t) =>
      t.populateTransferTx(params),
    );
  }
}

// Interacts with HypCollateral contracts
export class EvmHypCollateralAdapter
  extends BaseEvmHypCollateralAdapter
  implements IHypTokenAdapter<PopulatedTransaction>
{
  public readonly collateralContract: HypERC20Collateral;

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);
    this.collateralContract = HypERC20Collateral__factory.connect(
      addresses.token,
      this.getProvider(),
    );
  }

  protected override async loadWrappedTokenAddress(): Promise<Address> {
    return this.collateralContract.wrappedToken();
  }
}

export class EvmMovableCollateralAdapter
  extends EvmHypCollateralAdapter
  implements IMovableCollateralRouterAdapter<PopulatedTransaction>
{
  movableCollateral(): MovableCollateralRouter {
    return MovableCollateralRouter__factory.connect(
      this.addresses.token,
      this.getProvider(),
    );
  }

  async isRebalancer(account: Address): Promise<boolean> {
    const rebalancers = await this.movableCollateral().allowedRebalancers();

    return rebalancers.includes(toEvmAddress(account));
  }

  async getAllowedDestination(domain: Domain): Promise<Address> {
    const allowedDestinationBytes32 =
      await this.movableCollateral().allowedRecipient(domain);

    // If allowedRecipient is not set (returns bytes32(0)),
    // fall back to the enrolled remote router for that domain,
    // matching the contract's fallback logic in MovableCollateralRouter.sol
    if (allowedDestinationBytes32 === ZERO_ADDRESS_HEX_32) {
      const routerBytes32 = await this.movableCollateral().routers(domain);
      return bytes32ToAddress(routerBytes32);
    }

    return bytes32ToAddress(allowedDestinationBytes32);
  }

  async isBridgeAllowed(domain: Domain, bridge: Address): Promise<boolean> {
    const allowedBridges =
      await this.movableCollateral().allowedBridges(domain);

    return allowedBridges
      .map((bridgeAddress) => normalizeAddress(bridgeAddress))
      .includes(normalizeAddress(toEvmAddress(bridge)));
  }

  async getRebalanceQuotes(
    bridge: Address,
    domain: Domain,
    recipient: Address,
    amount: Numberish,
  ): Promise<InterchainGasQuote[]> {
    const bridgeContract = ITokenBridge__factory.connect(
      toEvmAddress(bridge),
      this.getProvider(),
    );

    const quotes = await bridgeContract[
      'quoteTransferRemote(uint32,bytes32,uint256)'
    ](domain, addressToBytes32(recipient), amount);

    return quotes.map((quote: RawTokenBridgeQuote) => ({
      igpQuote: {
        addressOrDenom:
          quote.token === ethersConstants.AddressZero ? undefined : quote.token,
        amount: BigInt(quote.amount.toString()),
      },
    }));
  }

  /**
   * @param quotes - The quotes returned by getRebalanceQuotes
   */
  populateRebalanceTx(
    domain: Domain,
    amount: Numberish,
    bridge: Address,
    quotes: InterchainGasQuote[],
  ): Promise<PopulatedTransaction> {
    // Obtains the trx value by adding the amount of all quotes with no addressOrDenom (native tokens)
    const value = quotes.reduce(
      (value, quote) =>
        !quote.igpQuote.addressOrDenom ? value + quote.igpQuote.amount : value,
      0n,
    );

    return this.movableCollateral().populateTransaction.rebalance(
      domain,
      amount,
      bridge,
      {
        value,
      },
    );
  }
}

export class EvmHypCollateralFiatAdapter
  extends EvmHypCollateralAdapter
  implements IHypCollateralFiatAdapter<PopulatedTransaction>
{
  /**
   * Note this may be inaccurate, as this returns the total supply
   * of the fiat token, which may be used by other bridges.
   * However this is the best we can do with a simple view call.
   */
  override async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint> {
    const wrappedTokenAddress = await this.getWrappedTokenAddress();
    const wrappedContract = ERC20__factory.connect(
      wrappedTokenAddress,
      this.getProvider(),
    );
    const overrides = buildBlockTagOverrides(options?.blockTag);
    const totalSupply = await wrappedContract.totalSupply(overrides);
    return BigInt(totalSupply.toString());
  }

  async getMintLimit(): Promise<bigint> {
    const wrappedToken = await this.getWrappedTokenAddress();
    const fiatToken = IFiatToken__factory.connect(
      wrappedToken,
      this.getProvider(),
    );

    const isMinter = await fiatToken.isMinter(this.addresses.token);
    if (!isMinter) {
      return 0n;
    }

    // if the minterAllowance call fails it probably is because the underlying
    // mintable contract does not define the method and instead does not restrict
    // minting for allowed contracts
    // example: https://etherscan.io/token/0x6468e79A80C0eaB0F9A2B574c8d5bC374Af59414#readContract
    try {
      const limit = await fiatToken.minterAllowance(this.addresses.token);

      return limit.toBigInt();
    } catch (error) {
      throwIfNotMissingSelector(error);
      return UIN256_MAX_VALUE;
    }
  }
}

export class EvmHypRebaseCollateralAdapter
  extends BaseEvmHypCollateralAdapter
  implements IHypTokenAdapter<PopulatedTransaction>
{
  public override collateralContract: HypERC4626Collateral;

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);
    this.collateralContract = HypERC4626Collateral__factory.connect(
      addresses.token,
      this.getProvider(),
    );
  }

  protected override async loadWrappedTokenAddress(): Promise<Address> {
    return this.collateralContract.wrappedToken();
  }

  override async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint> {
    const vault = ERC4626__factory.connect(
      await this.collateralContract.vault(),
      this.getProvider(),
    );
    const overrides = buildBlockTagOverrides(options?.blockTag);
    const assets = await vault.maxWithdraw(this.addresses.token, overrides);
    return assets.toBigInt();
  }
}

export class EvmHypOwnerCollateralAdapter
  extends EvmHypRebaseCollateralAdapter
  implements IHypTokenAdapter<PopulatedTransaction>
{
  public override collateralContract: HypERC4626OwnerCollateral;

  constructor(
    chainName: ChainName,
    multiProvider: MultiProviderAdapter,
    addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);
    this.collateralContract = HypERC4626OwnerCollateral__factory.connect(
      addresses.token,
      this.getProvider(),
    );
  }

  override async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint> {
    const overrides = buildBlockTagOverrides(options?.blockTag);
    const assetDeposited =
      await this.collateralContract.assetDeposited(overrides);
    return assetDeposited.toBigInt();
  }
}

export class EvmHypSyntheticRebaseAdapter
  extends EvmHypSyntheticAdapter
  implements IHypTokenAdapter<PopulatedTransaction>
{
  declare public contract: HypERC4626;

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses, HypERC4626__factory);
  }

  override async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint> {
    const overrides = buildBlockTagOverrides(options?.blockTag);
    const totalShares = await this.contract.totalShares(overrides);
    return totalShares.toBigInt();
  }
}

abstract class BaseEvmHypXERC20Adapter<X extends IXERC20 | IXERC20VS>
  extends EvmHypCollateralAdapter
  implements IHypXERC20Adapter<PopulatedTransaction>
{
  public readonly hypXERC20: HypXERC20;

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);
    this.hypXERC20 = HypXERC20__factory.connect(
      addresses.token,
      this.getProvider(),
    );
  }

  protected abstract connectXERC20(xerc20Addr: Address): X;

  async getXERC20(): Promise<X> {
    const xerc20Addr = await this.hypXERC20.wrappedToken();
    return this.connectXERC20(xerc20Addr);
  }

  override async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint> {
    const xerc20 = await this.getXERC20();
    // Both IXERC20 and IXERC20VS have totalSupply, name, etc. if they extend ERC20
    const overrides = buildBlockTagOverrides(options?.blockTag);
    const totalSupply = await xerc20.totalSupply(overrides);
    return totalSupply.toBigInt();
  }

  async getMintLimit(): Promise<bigint> {
    const xerc20 = await this.getXERC20();
    const limit = await xerc20.mintingCurrentLimitOf(this.contract.address);
    return limit.toBigInt();
  }

  async getMintMaxLimit(): Promise<bigint> {
    const xerc20 = await this.getXERC20();
    const limit = await xerc20.mintingMaxLimitOf(this.contract.address);
    return limit.toBigInt();
  }

  async getBurnLimit(): Promise<bigint> {
    const xerc20 = await this.getXERC20();
    const limit = await xerc20.burningCurrentLimitOf(this.contract.address);
    return limit.toBigInt();
  }

  async getBurnMaxLimit(): Promise<bigint> {
    const xerc20 = await this.getXERC20();
    const limit = await xerc20.burningMaxLimitOf(this.contract.address);
    return limit.toBigInt();
  }
}

abstract class BaseEvmHypXERC20LockboxAdapter<X extends IXERC20 | IXERC20VS>
  extends EvmHypCollateralAdapter
  implements IHypXERC20Adapter<PopulatedTransaction>
{
  protected readonly hypXERC20Lockbox: HypXERC20Lockbox;

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);

    this.hypXERC20Lockbox = HypXERC20Lockbox__factory.connect(
      addresses.token,
      this.getProvider(),
    );
  }

  protected override async loadWrappedTokenAddress(): Promise<Address> {
    return this.hypXERC20Lockbox.wrappedToken();
  }

  /**
   * Note this may be inaccurate, as this returns the balance
   * of the lockbox contract, which may be used by other bridges.
   * However this is the best we can do with a simple view call.
   */
  override async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint> {
    const [lockboxAddress, wrappedTokenAddress] = await concurrentMap(
      2,
      [
        () => this.hypXERC20Lockbox.lockbox(),
        () => this.getWrappedTokenAddress(),
      ],
      (read) => read(),
    );
    const wrappedContract = ERC20__factory.connect(
      wrappedTokenAddress,
      this.getProvider(),
    );
    const overrides = buildBlockTagOverrides(options?.blockTag);
    const balance = await wrappedContract.balanceOf(lockboxAddress, overrides);
    return BigInt(balance.toString());
  }

  async getXERC20(): Promise<X> {
    const xERC20Addr = await this.hypXERC20Lockbox.xERC20();
    return this.connectXERC20(xERC20Addr);
  }

  protected abstract connectXERC20(xERC20Addr: Address): X;

  async getMintLimit(): Promise<bigint> {
    const xERC20 = await this.getXERC20();
    const limit = await xERC20.mintingCurrentLimitOf(this.contract.address);
    return limit.toBigInt();
  }

  async getMintMaxLimit(): Promise<bigint> {
    const xERC20 = await this.getXERC20();
    const limit = await xERC20.mintingMaxLimitOf(this.contract.address);
    return limit.toBigInt();
  }

  async getBurnLimit(): Promise<bigint> {
    const xERC20 = await this.getXERC20();
    const limit = await xERC20.burningCurrentLimitOf(this.contract.address);
    return limit.toBigInt();
  }

  async getBurnMaxLimit(): Promise<bigint> {
    const xERC20 = await this.getXERC20();
    const limit = await xERC20.burningMaxLimitOf(this.contract.address);
    return limit.toBigInt();
  }
}

// Interacts with HypXERC20Lockbox contracts
export class EvmHypXERC20LockboxAdapter extends BaseEvmHypXERC20LockboxAdapter<IXERC20> {
  protected connectXERC20(xERC20Addr: Address): IXERC20 {
    return IXERC20__factory.connect(xERC20Addr, this.getProvider());
  }
}

export class EvmHypVSXERC20LockboxAdapter
  extends BaseEvmHypXERC20LockboxAdapter<IXERC20VS>
  implements IHypVSXERC20Adapter<PopulatedTransaction>
{
  protected connectXERC20(xERC20Addr: Address): IXERC20VS {
    return IXERC20VS__factory.connect(xERC20Addr, this.getProvider());
  }

  // If you need to expose rate-limiting calls or other VS-specific logic:
  async getRateLimits(): Promise<RateLimitMidPoint> {
    const xERC20 = await this.getXERC20();
    const rateLimits = await xERC20.rateLimits(this.contract.address);

    return {
      rateLimitPerSecond: BigInt(rateLimits.rateLimitPerSecond.toString()),
      bufferCap: BigInt(rateLimits.bufferCap.toString()),
      lastBufferUsedTime: Number(rateLimits.lastBufferUsedTime),
      bufferStored: BigInt(rateLimits.bufferStored.toString()),
      midPoint: BigInt(rateLimits.midPoint.toString()),
    };
  }
  async populateSetBufferCapTx(
    newBufferCap: bigint,
  ): Promise<PopulatedTransaction> {
    const xERC20 = await this.getXERC20();
    return xERC20.populateTransaction.setBufferCap(
      this.addresses.token,
      newBufferCap,
    );
  }

  async populateSetRateLimitPerSecondTx(
    newRateLimitPerSecond: bigint,
  ): Promise<PopulatedTransaction> {
    const xERC20 = await this.getXERC20();
    return xERC20.populateTransaction.setRateLimitPerSecond(
      this.addresses.token,
      newRateLimitPerSecond,
    );
  }

  async populateAddBridgeTx(
    bufferCap: bigint,
    rateLimitPerSecond: bigint,
  ): Promise<PopulatedTransaction> {
    const xERC20 = await this.getXERC20();
    return xERC20.populateTransaction.addBridge({
      bufferCap,
      rateLimitPerSecond,
      bridge: this.addresses.token,
    });
  }
}

// Interacts with HypXERC20 contracts
export class EvmHypXERC20Adapter extends BaseEvmHypXERC20Adapter<IXERC20> {
  protected connectXERC20(xerc20Addr: string): IXERC20 {
    return IXERC20__factory.connect(xerc20Addr, this.getProvider());
  }
}

export class EvmHypVSXERC20Adapter
  extends BaseEvmHypXERC20Adapter<IXERC20VS>
  implements IHypVSXERC20Adapter<PopulatedTransaction>
{
  protected connectXERC20(xerc20Addr: string): IXERC20VS {
    return IXERC20VS__factory.connect(xerc20Addr, this.getProvider());
  }

  async getRateLimits(): Promise<RateLimitMidPoint> {
    const xERC20 = await this.getXERC20();
    const rateLimits = await xERC20.rateLimits(this.contract.address);

    return {
      rateLimitPerSecond: BigInt(rateLimits.rateLimitPerSecond.toString()),
      bufferCap: BigInt(rateLimits.bufferCap.toString()),
      lastBufferUsedTime: Number(rateLimits.lastBufferUsedTime),
      bufferStored: BigInt(rateLimits.bufferStored.toString()),
      midPoint: BigInt(rateLimits.midPoint.toString()),
    };
  }

  async populateSetBufferCapTx(
    newBufferCap: bigint,
  ): Promise<PopulatedTransaction> {
    const xERC20 = await this.getXERC20();
    return xERC20.populateTransaction.setBufferCap(
      this.addresses.token,
      newBufferCap,
    );
  }

  async populateSetRateLimitPerSecondTx(
    newRateLimitPerSecond: bigint,
  ): Promise<PopulatedTransaction> {
    const xERC20 = await this.getXERC20();
    return xERC20.populateTransaction.setRateLimitPerSecond(
      this.addresses.token,
      newRateLimitPerSecond,
    );
  }

  async populateAddBridgeTx(
    bufferCap: bigint,
    rateLimitPerSecond: bigint,
  ): Promise<PopulatedTransaction> {
    const xERC20 = await this.getXERC20();
    return xERC20.populateTransaction.addBridge({
      bufferCap,
      rateLimitPerSecond,
      bridge: this.addresses.token,
    });
  }
}

// The number of the latest block, which the reads of what an Aevo token holds
// are pinned to. Not getBlockNumber, which a provider never reports below the
// highest block it has seen, so that a node that reverted to an earlier block is
// not asked for one it no longer has.
async function getLatestBlockNumber(adapter: BaseEvmAdapter): Promise<number> {
  const block = await adapter.getProvider().getBlock('latest');
  assert(block, `Missing the latest block of ${adapter.chainName}`);
  return block.number;
}

// What a cap bounds the count of a router to, undefined where it bounds none.
function aevoCapBound(cap: XERC20AevoCapConfig): bigint | undefined {
  switch (cap.type) {
    case XERC20AevoCapType.Unlimited:
      return undefined;
    case XERC20AevoCapType.Raw:
      return BigInt(cap.value);
    default: {
      const exhaustiveCheck: never = cap;
      throw new Error(
        `Unknown Aevo cap: ${stringifyObject(exhaustiveCheck, 'json')}`,
      );
    }
  }
}

// The most a router may mint at once, which its authority and its cap alone
// decide.
function aevoMintMaxLimit(limits: XERC20AevoLimitConfig): bigint {
  if (!limits.authorized) return 0n;

  return aevoCapBound(limits.cap) ?? UIN256_MAX_VALUE;
}

// What is left of its cap for a router to mint, which needs the count of what it
// has minted only where it has a cap.
async function aevoMintLimit(
  limits: XERC20AevoLimitConfig,
  outstanding: () => Promise<bigint>,
): Promise<bigint> {
  if (!limits.authorized) return 0n;

  const cap = aevoCapBound(limits.cap);
  if (cap === undefined) return UIN256_MAX_VALUE;

  const minted = await outstanding();
  return cap > minted ? cap - minted : 0n;
}

// What a router may burn is what it has minted and not burned, if it may.
async function aevoBurnLimit(
  limits: XERC20AevoLimitConfig,
  outstanding: () => Promise<bigint>,
): Promise<bigint> {
  return limits.authorized ? outstanding() : 0n;
}

// The most a router may burn at once: its cap, or what it has minted and not
// burned where that is beyond it, as a burn is bound by the count and not by the
// cap. The count is needed only where there is a cap.
async function aevoBurnMaxLimit(
  limits: XERC20AevoLimitConfig,
  outstanding: () => Promise<bigint>,
): Promise<bigint> {
  if (!limits.authorized) return 0n;

  const cap = aevoCapBound(limits.cap);
  if (cap === undefined) return UIN256_MAX_VALUE;

  const minted = await outstanding();
  return cap > minted ? cap : minted;
}

/**
 * Adapter for a HypXERC20 router over an Aevo token, which keeps for each minter
 * an authority, a cap and a count of what the minter has minted and not burned.
 * A mint raises the count and is refused beyond the cap, unless the cap is zero,
 * a burn lowers it and is refused beyond it, and both are refused for a minter
 * without authority. The limits of the router are what that comes to:
 * - Not authorized: 0 for the four.
 * - Authorized without a cap: the largest uint256 for the mint limit and for
 *   both maximums, and the count for the burn limit.
 * - Authorized with a cap: the cap for the mint maximum, what is left of it, 0
 *   once the count is beyond it, for the mint limit, the count for the burn
 *   limit, and the cap for the burn maximum, or the count where it is beyond the
 *   cap, as the token bounds a burn by the count and not by the cap.
 *
 * What the authority, the cap and the count hold at one block is what a limit is
 * read from, so that a block that changes them while they are read is not seen
 * in part. The count is read only where the limit needs it: the mint maximum
 * never needs it, and neither do the mint limit and the burn maximum without a
 * cap.
 *
 * What the router has bridged is its count, not the supply of the token: the
 * minters other than the router have minted the rest of it. The count is read
 * through the getter whose selector the token carries, which answers its
 * mapping at storage slot 11. It is no documented interface, so a token that
 * changes it breaks this.
 */
export class EvmHypAevoXERC20Adapter
  extends EvmHypCollateralAdapter
  implements IHypXERC20Adapter<PopulatedTransaction>
{
  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);
  }

  // The burn of the token takes no allowance, which is how the router takes
  // what it bridges, so the router needs none from the sender, unless a
  // predicate wrapper takes the tokens first. Any other spender is checked as
  // an allowance of the token, as a collateral router does.
  override async isApproveRequired(
    owner: Address,
    spender: Address,
    weiAmountOrId: Numberish,
  ): Promise<boolean> {
    if (await this.takesNoAllowance(spender)) return false;

    return super.isApproveRequired(owner, spender, weiAmountOrId);
  }

  override async isRevokeApprovalRequired(
    owner: Address,
    spender: Address,
  ): Promise<boolean> {
    if (await this.takesNoAllowance(spender)) return false;

    return super.isRevokeApprovalRequired(owner, spender);
  }

  async getMintLimit(): Promise<bigint> {
    const { limits, outstanding } = await this.pinned();

    return aevoMintLimit(limits, outstanding);
  }

  async getMintMaxLimit(): Promise<bigint> {
    return aevoMintMaxLimit((await this.pinned()).limits);
  }

  async getBurnLimit(): Promise<bigint> {
    const { limits, outstanding } = await this.pinned();

    return aevoBurnLimit(limits, outstanding);
  }

  async getBurnMaxLimit(): Promise<bigint> {
    const { limits, outstanding } = await this.pinned();

    return aevoBurnMaxLimit(limits, outstanding);
  }

  /**
   * The four limits of the router, read at one block.
   */
  async getLimits(): Promise<{
    mint: bigint;
    mintMax: bigint;
    burn: bigint;
    burnMax: bigint;
  }> {
    const { limits, outstanding } = await this.pinned();
    const [mint, burn, burnMax] = await Promise.all([
      aevoMintLimit(limits, outstanding),
      aevoBurnLimit(limits, outstanding),
      aevoBurnMaxLimit(limits, outstanding),
    ]);

    return { mint, mintMax: aevoMintMaxLimit(limits), burn, burnMax };
  }

  override async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint> {
    const token = await this.getAevoToken();

    return token.getOutstanding(this.addresses.token, options?.blockTag);
  }

  private async takesNoAllowance(spender: Address): Promise<boolean> {
    return (
      eqAddress(spender, this.addresses.token) &&
      !(await this.getPredicateWrapperAddress())
    );
  }

  private async getAevoToken(): Promise<EvmXERC20AevoAdapter> {
    return new EvmXERC20AevoAdapter(this.chainName, this.multiProvider, {
      token: await this.getWrappedTokenAddress(),
    });
  }

  // What the token holds for the router at the latest block, as one block: its
  // authority and cap are read, and what it has minted is read, at most once,
  // by whoever needs it.
  private async pinned(): Promise<{
    limits: XERC20AevoLimitConfig;
    outstanding: () => Promise<bigint>;
  }> {
    const token = await this.getAevoToken();
    const block = await getLatestBlockNumber(this);
    const limits = toAevoLimits(
      await token.getMintAuthority(this.addresses.token, block),
    );
    let outstanding: Promise<bigint> | undefined;

    return {
      limits,
      outstanding: () =>
        (outstanding ??= token.getOutstanding(this.addresses.token, block)),
    };
  }
}

// Interacts HypNative contracts
export class EvmHypNativeAdapter
  extends EvmMovableCollateralAdapter
  implements IHypTokenAdapter<PopulatedTransaction>
{
  override async getBalance(address: Address): Promise<bigint> {
    const provider = this.getProvider();
    const balance = await provider.getBalance(toEvmAddress(address));

    return BigInt(balance.toString());
  }

  override async isApproveRequired(): Promise<boolean> {
    return false;
  }

  override async isRevokeApprovalRequired(
    _owner: Address,
    _spender: Address,
  ): Promise<boolean> {
    return false;
  }

  /**
   * @param quotes - The quotes returned by getRebalanceQuotes
   */
  override populateRebalanceTx(
    domain: Domain,
    amount: Numberish,
    bridge: Address,
    quotes: InterchainGasQuote[],
  ): Promise<PopulatedTransaction> {
    // Obtains the trx value by adding the amount of all quotes with no addressOrDenom (native tokens)
    const value = quotes.reduce(
      (value, quote) =>
        !quote.igpQuote.addressOrDenom ? value + quote.igpQuote.amount : value,
      // Uses the amount to transfer as base value given that the amount is defined in native tokens for this adapter
      BigInt(amount),
    );

    return this.movableCollateral().populateTransaction.rebalance(
      domain,
      amount,
      bridge,
      {
        value,
      },
    );
  }

  async populateTransferRemoteTx({
    weiAmountOrId,
    destination,
    recipient,
    interchainGas,
    attestation,
  }: TransferRemoteParams): Promise<PopulatedTransaction> {
    // For native tokens the token amount is itself msg.value, so pass it as the
    // initial nativeValue. populatePredicateTransferRemoteTx / super both add
    // IGP fees on top of this base value.
    const nativeValue = BigInt(weiAmountOrId);

    if (attestation) {
      return this.populatePredicateTransferRemoteTx(
        { weiAmountOrId, destination, recipient, interchainGas, attestation },
        nativeValue,
      );
    }

    return super.populateTransferRemoteTx(
      { weiAmountOrId, destination, recipient, interchainGas },
      nativeValue,
    );
  }

  override async getBridgedSupply(options?: {
    blockTag?: number | EthJsonRpcBlockParameterTag;
  }): Promise<bigint | undefined> {
    const balance = await this.getProvider().getBalance(
      this.addresses.token,
      options?.blockTag,
    );
    return BigInt(balance.toString());
  }
}

export class EvmXERC20Adapter
  extends EvmTokenAdapter
  implements IXERC20Adapter<PopulatedTransaction>
{
  xERC20: IXERC20;

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);

    this.xERC20 = IXERC20__factory.connect(addresses.token, this.getProvider());
  }

  async getLimits(bridge: Address): Promise<xERC20Limits> {
    const bridgeAddress = toEvmAddress(bridge);
    const [mint, burn] = await concurrentMap(
      2,
      [
        () => this.xERC20.mintingMaxLimitOf(bridgeAddress),
        () => this.xERC20.burningMaxLimitOf(bridgeAddress),
      ],
      (read) => read(),
    );

    return {
      mint: BigInt(mint.toString()),
      burn: BigInt(burn.toString()),
    };
  }

  async populateSetLimitsTx(
    bridge: Address,
    mint: bigint,
    burn: bigint,
  ): Promise<PopulatedTransaction> {
    return this.xERC20.populateTransaction.setLimits(
      toEvmAddress(bridge),
      mint.toString(),
      burn.toString(),
    );
  }
}

export class EvmXERC20VSAdapter
  extends EvmTokenAdapter
  implements IXERC20VSAdapter<PopulatedTransaction>
{
  xERC20VS: IXERC20VS;

  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);

    this.xERC20VS = IXERC20VS__factory.connect(
      addresses.token,
      this.getProvider(),
    );
  }

  async getRateLimits(bridge: Address): Promise<RateLimitMidPoint> {
    const result = await this.xERC20VS.rateLimits(toEvmAddress(bridge));

    const rateLimits: RateLimitMidPoint = {
      rateLimitPerSecond: BigInt(result.rateLimitPerSecond.toString()),
      bufferCap: BigInt(result.bufferCap.toString()),
      lastBufferUsedTime: Number(result.lastBufferUsedTime),
      bufferStored: BigInt(result.bufferStored.toString()),
      midPoint: BigInt(result.midPoint.toString()),
    };

    return rateLimits;
  }

  // remove bridge
  async populateRemoveBridgeTx(bridge: Address): Promise<PopulatedTransaction> {
    return this.xERC20VS.populateTransaction.removeBridge(toEvmAddress(bridge));
  }

  async populateSetBufferCapTx(
    bridge: Address,
    newBufferCap: bigint,
  ): Promise<PopulatedTransaction> {
    return this.xERC20VS.populateTransaction.setBufferCap(
      toEvmAddress(bridge),
      newBufferCap.toString(),
    );
  }

  async populateSetRateLimitPerSecondTx(
    bridge: Address,
    newRateLimitPerSecond: bigint,
  ): Promise<PopulatedTransaction> {
    return this.xERC20VS.populateTransaction.setRateLimitPerSecond(
      toEvmAddress(bridge),
      newRateLimitPerSecond.toString(),
    );
  }

  async populateAddBridgeTx(
    bufferCap: bigint,
    rateLimitPerSecond: bigint,
    bridge: Address,
  ): Promise<PopulatedTransaction> {
    return this.xERC20VS.populateTransaction.addBridge({
      bufferCap: bufferCap.toString(),
      rateLimitPerSecond: rateLimitPerSecond.toString(),
      bridge: toEvmAddress(bridge),
    });
  }
}

// Reads and writes through ethers' Interface rather than viem's decoder: it is
// what turns revert data into a CALL_EXCEPTION, which a viem decoder would take
// for a uint256 whenever the revert data happens to be word sized.
const AEVO_INTERFACE = new utils.Interface(XERC20_AEVO_ABI);

// Only decodes the answer of the getter of what a minter has outstanding, for
// the same reason. The name is not the token's, which is not known: its call
// data is built from its selector.
const AEVO_OUTSTANDING_INTERFACE = new utils.Interface([
  'function outstanding(address minter) view returns (uint256)',
]);

// Interacts with Aevo tokens, which hold a mint authority and a cap for each
// minter in place of the Standard or Velodrome xERC20 limits
export class EvmXERC20AevoAdapter extends EvmTokenAdapter {
  constructor(
    public readonly chainName: ChainName,
    public readonly multiProvider: MultiProviderAdapter,
    public readonly addresses: { token: Address },
  ) {
    super(chainName, multiProvider, addresses);
  }

  /**
   * What the token holds for the minter, its authority and its cap read at one
   * block: the block asked for, or the latest one when none is. Two reads of the
   * latest state may straddle the block that sets the cap and authorizes the
   * minter, and pair the old cap with the new authority. A named tag that moves,
   * latest or pending, pins nothing.
   */
  async getMintAuthority(
    minter: Address,
    blockTag?: number | EthJsonRpcBlockParameterTag,
  ): Promise<AevoMintAuthority> {
    const block = blockTag ?? (await getLatestBlockNumber(this));
    const [authorized, cap] = await Promise.all([
      this.readAuthority(toEvmAddress(minter), block),
      this.readCap(toEvmAddress(minter), block),
    ]);

    return { authorized, cap };
  }

  async populateUpdateAuthorityTx(
    minter: Address,
    authorized: boolean,
  ): Promise<PopulatedTransaction> {
    return {
      to: this.addresses.token,
      data: AEVO_INTERFACE.encodeFunctionData('updateAuthority', [
        toEvmAddress(minter),
        authorized,
      ]),
    };
  }

  async populateSetCapTx(
    minter: Address,
    cap: bigint,
  ): Promise<PopulatedTransaction> {
    return {
      to: this.addresses.token,
      data: AEVO_INTERFACE.encodeFunctionData('setCap', [
        toEvmAddress(minter),
        cap,
      ]),
    };
  }

  /**
   * What the minter has minted and not burned: a mint is refused beyond the cap
   * by it, and a burn beyond it.
   */
  async getOutstanding(
    minter: Address,
    blockTag?: number | EthJsonRpcBlockParameterTag,
  ): Promise<bigint> {
    const [outstanding]: readonly unknown[] =
      AEVO_OUTSTANDING_INTERFACE.decodeFunctionResult(
        'outstanding',
        await this.call(
          `${AEVO_OUTSTANDING_SELECTOR}${strip0x(
            utils.defaultAbiCoder.encode(['address'], [toEvmAddress(minter)]),
          )}`,
          blockTag,
        ),
      );
    assert(
      BigNumber.isBigNumber(outstanding),
      `Expected a uint256 outstanding of ${minter} from ${this.addresses.token} on chain ${this.chainName}`,
    );
    return outstanding.toBigInt();
  }

  private async readAuthority(
    minter: Address,
    blockTag: number | EthJsonRpcBlockParameterTag,
  ): Promise<boolean> {
    const [authorized]: readonly unknown[] =
      AEVO_INTERFACE.decodeFunctionResult(
        'authorities',
        await this.call(
          AEVO_INTERFACE.encodeFunctionData('authorities', [minter]),
          blockTag,
        ),
      );
    assert(
      typeof authorized === 'boolean',
      `Expected a bool authority of ${minter} from ${this.addresses.token} on chain ${this.chainName}`,
    );
    return authorized;
  }

  private async readCap(
    minter: Address,
    blockTag: number | EthJsonRpcBlockParameterTag,
  ): Promise<bigint> {
    const [cap]: readonly unknown[] = AEVO_INTERFACE.decodeFunctionResult(
      'caps',
      await this.call(
        AEVO_INTERFACE.encodeFunctionData('caps', [minter]),
        blockTag,
      ),
    );
    assert(
      BigNumber.isBigNumber(cap),
      `Expected a uint256 cap of ${minter} from ${this.addresses.token} on chain ${this.chainName}`,
    );
    return cap.toBigInt();
  }

  private call(
    data: string,
    blockTag?: number | EthJsonRpcBlockParameterTag,
  ): Promise<string> {
    return this.getProvider().call(
      { to: this.addresses.token, data },
      blockTag,
    );
  }
}
