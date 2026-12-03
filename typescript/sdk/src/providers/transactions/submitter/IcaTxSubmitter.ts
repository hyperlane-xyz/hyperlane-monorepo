import { BigNumber } from 'ethers';

import {
  Address,
  ProtocolType,
  assert,
  bytes32ToAddress,
  eqAddressEvm,
  formatStandardHookMetadata,
  isNullish,
  isValidAddressEvm,
  normalizeAddressEvm,
} from '@hyperlane-xyz/utils';

import {
  InterchainAccount,
  buildInterchainAccountApp,
} from '../../../middleware/account/InterchainAccount.js';
import { ChainMap } from '../../../types.js';
import { MultiProvider } from '../../MultiProvider.js';
import {
  EV5TransactionWithMetadata,
  ProtocolTypedReceipt,
} from '../../ProviderType.js';
import { CallData } from '../types.js';

import { TxSubmitterInterface } from './TxSubmitterInterface.js';
import { TxSubmitterType } from './TxSubmitterTypes.js';
import { EvmIcaTxSubmitterProps } from './ethersV5/types.js';
import type { SubmitterGetter } from './types.js';

// Multiplier on the IGP quote so callRemote survives gas price increases before
// execution. Overpayment is refunded via hookMetadata refundAddress (the owner
// unless `refundAddress` is configured).
export const ICA_QUOTE_BUFFER_MULTIPLIER = 2;

type EvmIcaTxSubmitterConstructorConfig = Omit<
  EvmIcaTxSubmitterProps,
  'internalSubmitter' | 'type'
> & {
  originInterchainAccountRouter: Address;
};

export class EvmIcaTxSubmitter implements TxSubmitterInterface<ProtocolType.Ethereum> {
  readonly txSubmitterType: TxSubmitterType =
    TxSubmitterType.INTERCHAIN_ACCOUNT;

  protected constructor(
    protected readonly config: EvmIcaTxSubmitterConstructorConfig,
    protected readonly submitter: TxSubmitterInterface<ProtocolType.Ethereum>,
    protected readonly multiProvider: MultiProvider,
    protected readonly interchainAccountApp: InterchainAccount,
  ) {}

  static async fromConfig(
    config: EvmIcaTxSubmitterProps,
    multiProvider: MultiProvider,
    coreAddressesByChain: Readonly<ChainMap<Record<string, string>>>,
    getSubmitterFn: SubmitterGetter,
  ): Promise<EvmIcaTxSubmitter> {
    const { internalSubmitter: internalSubmitterConfig } = config;
    if (internalSubmitterConfig.type === TxSubmitterType.ACCESS_MANAGER) {
      const { accessManagerAddress } = internalSubmitterConfig;
      assert(
        eqAddressEvm(config.owner, accessManagerAddress),
        `Interchain account owner ${config.owner} on ${config.chain} must be AccessManager ${accessManagerAddress}`,
      );
      // The AccessManager cannot receive native tokens, so gas payment refunds
      // to it would revert the scheduled callRemote on execution.
      assert(
        !isNullish(config.refundAddress) &&
          !eqAddressEvm(config.refundAddress, accessManagerAddress),
        `Interchain account on ${config.chain} owned by AccessManager ${accessManagerAddress} requires a refundAddress other than the AccessManager`,
      );
    }

    const interchainAccountRouterAddress: Address | undefined =
      config.originInterchainAccountRouter ??
      coreAddressesByChain[config.chain].interchainAccountRouter;
    assert(
      interchainAccountRouterAddress,
      `Origin chain InterchainAccountRouter address not supplied and none found in the registry metadata for chain ${config.chain}`,
    );

    // Canonicalize only the origin-side addresses up front so a config value
    // with a valid shape but bad EIP-55 casing doesn't throw deep inside ethers
    // mid-submission. The origin chain is EVM here (this is the EVM ICA
    // submitter), so `owner` and the origin router are safe to normalize. The
    // destination router and ISM live on the remote chain, whose protocol we do
    // not assume is EVM, so they are passed through untouched.
    const owner = normalizeAddressEvm(config.owner);
    const refundAddress = isNullish(config.refundAddress)
      ? undefined
      : normalizeAddressEvm(config.refundAddress);
    // normalizeAddressEvm returns malformed input unchanged, and a refundAddress
    // that is not 20 bytes would be packed into hookMetadata that the hook
    // decodes with msg.sender as the refund recipient.
    assert(
      isNullish(refundAddress) || isValidAddressEvm(refundAddress),
      `Interchain account refundAddress ${config.refundAddress} on ${config.chain} must be a valid EVM address`,
    );
    const originInterchainAccountRouter = normalizeAddressEvm(
      interchainAccountRouterAddress,
    );
    const destinationInterchainAccountRouter =
      config.destinationInterchainAccountRouter;
    const interchainSecurityModule = config.interchainSecurityModule;

    const internalSubmitter = await getSubmitterFn<ProtocolType.Ethereum>(
      multiProvider,
      config.internalSubmitter,
      coreAddressesByChain,
    );

    const interchainAccountApp: InterchainAccount =
      await buildInterchainAccountApp(
        multiProvider,
        config.chain,
        {
          owner,
          origin: config.chain,
          localRouter: originInterchainAccountRouter,
          ismOverride: interchainSecurityModule,
        },
        coreAddressesByChain,
      );

    return new EvmIcaTxSubmitter(
      {
        owner,
        refundAddress,
        chain: config.chain,
        destinationChain: config.destinationChain,
        originInterchainAccountRouter,
        destinationInterchainAccountRouter,
        interchainSecurityModule,
      },
      internalSubmitter,
      multiProvider,
      interchainAccountApp,
    );
  }

  async submit(
    ...txs: EV5TransactionWithMetadata[]
  ): Promise<
    | void
    | ProtocolTypedReceipt<ProtocolType.Ethereum>['receipt']
    | ProtocolTypedReceipt<ProtocolType.Ethereum>['receipt'][]
  > {
    if (txs.length === 0) {
      return [];
    }

    const transactionChains = new Set(
      txs.map(({ transaction }) => transaction.chainId),
    );
    if (transactionChains.size !== 1) {
      throw new Error(
        'ICA transactions should have all the same destination chain',
      );
    }

    const [chainId] = transactionChains.values();
    if (!chainId) {
      throw new Error(
        'Destination domain for ICA transactions should be defined',
      );
    }

    const { chainId: destinationEvmChainId, domainId: destinationDomainId } =
      this.multiProvider.getChainMetadata(this.config.destinationChain);

    // On the EVM chains the id and domain id might be different so we match either against the
    // EVM chain id or the Hyperlane domain id
    if (chainId !== destinationDomainId && chainId !== destinationEvmChainId) {
      throw new Error(
        `Destination chain mismatch. Expected EVM chain id ${destinationEvmChainId} or Hyperlane domain id ${destinationDomainId} but received ${chainId}.`,
      );
    }

    const innerCalls: CallData[] = txs.map(
      ({ transaction: { to, data, chainId, value } }): CallData => {
        assert(chainId, 'Invalid PopulatedTransaction: "chainId" is required');
        assert(to, 'Invalid PopulatedTransaction: "to" is required');
        assert(data, 'Invalid PopulatedTransaction: "data" is required');

        return { data, to, value: value?.toString() };
      },
    );

    const refundAddress =
      this.config.refundAddress ?? bytes32ToAddress(this.config.owner);
    const icaConfig = {
      origin: this.config.chain,
      owner: this.config.owner,
      ismOverride: this.config.interchainSecurityModule,
      routerOverride: this.config.destinationInterchainAccountRouter,
      localRouter: this.config.originInterchainAccountRouter,
    };
    const gasLimit = await this.interchainAccountApp.estimateIcaHandleGas({
      origin: this.config.chain,
      destination: this.config.destinationChain,
      innerCalls,
      config: icaConfig,
    });
    const hookMetadata = formatStandardHookMetadata({
      refundAddress,
      gasLimit: gasLimit.toBigInt(),
    });

    const icaTx = await this.interchainAccountApp.getCallRemote({
      chain: this.config.chain,
      destination: this.config.destinationChain,
      innerCalls,
      config: icaConfig,
      hookMetadata,
    });

    const owner = bytes32ToAddress(this.config.owner);
    return this.submitter.submit({
      chain: this.config.chain,
      sender: owner,
      transaction: {
        chainId: this.multiProvider.getDomainId(this.config.chain),
        ...icaTx,
        value: icaTx.value
          ? BigNumber.from(icaTx.value).mul(ICA_QUOTE_BUFFER_MULTIPLIER)
          : undefined,
        // callRemote derives the ICA from msg.sender, so `from` must be the owner (not the
        // populating signer) for file output to be self-describing. Live submitters are
        // unaffected: MultiProvider.sendTransaction calls prepareTx with no `from`, which
        // overwrites tx.from with getSignerAddress(chain).
        from: owner,
      },
    });
  }
}
