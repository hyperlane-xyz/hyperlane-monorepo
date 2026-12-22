import SafeApiKit from '@safe-global/api-kit';
import Safe, { generateTypedData } from '@safe-global/protocol-kit';
import { MetaTransactionData, SafeTransaction } from '@safe-global/types-kit';
import { PopulatedTransaction, Signer } from 'ethers';
import { Logger } from 'pino';

import { Address, assert, retryAsync, rootLogger } from '@hyperlane-xyz/utils';

import {
  SAFE_API_BASE_RETRY_MS,
  SAFE_API_RETRIES,
  canProposeSafeTransactions,
  getSafe,
  getSafeQueueService,
  getSafeService,
} from '../../../../utils/gnosisSafe.js';
import { SafeQueueService } from '../../../../utils/safeQueueService.js';
import { MultiProvider } from '../../../MultiProvider.js';
import { EV5TransactionWithMetadata } from '../../../ProviderType.js';
import { TxSubmitterType } from '../TxSubmitterTypes.js';

import { EV5TxSubmitterInterface } from './EV5TxSubmitterInterface.js';
import { EV5GnosisSafeTxSubmitterProps } from './types.js';

export class EV5GnosisSafeTxSubmitter implements EV5TxSubmitterInterface {
  public readonly txSubmitterType: TxSubmitterType =
    TxSubmitterType.GNOSIS_SAFE;

  protected readonly logger: Logger = rootLogger.child({
    module: 'gnosis-safe-submitter',
  });

  constructor(
    public readonly multiProvider: MultiProvider,
    public readonly props: EV5GnosisSafeTxSubmitterProps,
    protected safe: Safe.default,
    protected safeService: SafeApiKit.default,
    private readonly safeQueueService?: Pick<
      SafeQueueService,
      'getNextNonce' | 'proposeTransaction'
    >,
  ) {}

  protected static async initSafeAndService(
    chain: string,
    multiProvider: MultiProvider,
    safeAddress: Address,
    signerKey?: string,
  ): Promise<{ safe: Safe.default; safeService: SafeApiKit.default }> {
    const { gnosisSafeTransactionServiceUrl } =
      multiProvider.getChainMetadata(chain);
    assert(
      gnosisSafeTransactionServiceUrl,
      `Must set gnosisSafeTransactionServiceUrl in the Registry metadata for ${chain}`,
    );

    const safe = await getSafe(chain, multiProvider, safeAddress, signerKey);
    const safeService = await getSafeService(chain, multiProvider);
    return { safe, safeService };
  }

  static async create(
    multiProvider: MultiProvider,
    props: EV5GnosisSafeTxSubmitterProps,
  ): Promise<EV5GnosisSafeTxSubmitter> {
    const { chain, safeAddress } = props;

    const signer = multiProvider.getSigner(chain);
    const signerAddress = await signer.getAddress();
    const authorized = await canProposeSafeTransactions(
      signerAddress,
      chain,
      multiProvider,
      safeAddress,
    );
    assert(
      authorized,
      `Signer ${signerAddress} is not an authorized Safe Proposer for ${safeAddress}`,
    );

    const { safe, safeService } =
      await EV5GnosisSafeTxSubmitter.initSafeAndService(
        chain,
        multiProvider,
        safeAddress,
      );

    return new EV5GnosisSafeTxSubmitter(
      multiProvider,
      props,
      safe,
      safeService,
      getSafeQueueService(chain, multiProvider),
    );
  }

  protected async getNextNonce(): Promise<number> {
    const queue = this.safeQueueService;
    const safeAddress = this.props.safeAddress;
    const nextNonce = await retryAsync(
      () =>
        queue
          ? queue.getNextNonce(safeAddress, () => this.safe.getNonce())
          : this.safeService.getNextNonce(safeAddress),
      SAFE_API_RETRIES,
      SAFE_API_BASE_RETRY_MS,
    );

    const nonce = Number(nextNonce);
    assert(Number.isSafeInteger(nonce), `Invalid Safe nonce: ${nextNonce}`);
    return nonce;
  }

  public async createSafeTransaction(
    ...transactions: PopulatedTransaction[]
  ): Promise<SafeTransaction> {
    const nextNonce = await this.getNextNonce();
    const submitterChainId = this.multiProvider.getChainId(this.props.chain);

    const safeTransactionData = transactions.map(
      ({ to, data, value, chainId }): MetaTransactionData => {
        assert(chainId, 'Invalid AnnotatedEV5Transaction: chainId is required');
        assert(
          chainId === submitterChainId,
          `Invalid AnnotatedEV5Transaction: Cannot submit tx for chain ID ${chainId} to submitter for chain ID ${submitterChainId}.`,
        );
        assert(
          data,
          `Invalid AnnotatedEV5Transaction: calldata is required for gnosis safe transaction on chain with ID ${submitterChainId}`,
        );
        assert(
          to,
          `Invalid AnnotatedEV5Transaction: target address is required for gnosis safe transaction on chain with ID ${submitterChainId}`,
        );
        return { to, data, value: value?.toString() ?? '0' };
      },
    );

    const isMultiSend = transactions.length > 1;
    const safeTransaction = await this.safe.createTransaction({
      transactions: safeTransactionData,
      onlyCalls: isMultiSend,
      options: {
        nonce: nextNonce,
      },
    });

    return safeTransaction;
  }

  public async submit(...txs: EV5TransactionWithMetadata[]): Promise<void> {
    const safeTransaction = await this.createSafeTransaction(
      ...txs.map(({ transaction }) => transaction),
    );
    return this.proposeSafeTransaction(safeTransaction);
  }

  private async proposeSafeTransaction(
    safeTransaction: SafeTransaction,
  ): Promise<void> {
    const safeTxHash: string =
      await this.safe.getTransactionHash(safeTransaction);
    const signer = this.multiProvider.getSigner(this.props.chain);
    const senderSignature = await signSafeTransactionWithSigner(
      this.safe,
      safeTransaction,
      signer,
    );

    this.logger.info(
      `Submitting transaction proposal to ${this.props.safeAddress} on ${this.props.chain}: ${safeTxHash}`,
    );

    const proposal = {
      safeAddress: this.props.safeAddress,
      safeTransactionData: safeTransaction.data,
      safeTxHash,
      senderAddress: await signer.getAddress(),
      senderSignature,
    };
    const queue = this.safeQueueService;
    if (queue) {
      return retryAsync(
        () =>
          queue.proposeTransaction({
            ...proposal,
            getCurrentOwners: () => this.safe.getOwners(),
          }),
        SAFE_API_RETRIES,
        SAFE_API_BASE_RETRY_MS,
      );
    }

    return retryAsync(
      () => this.safeService.proposeTransaction(proposal),
      SAFE_API_RETRIES,
      SAFE_API_BASE_RETRY_MS,
    );
  }
}

export async function signSafeTransactionWithSigner(
  safe: Pick<Safe.default, 'getAddress' | 'getContractVersion' | 'getChainId'>,
  safeTransaction: SafeTransaction,
  signer: Signer,
): Promise<string> {
  assert(
    '_signTypedData' in signer && typeof signer._signTypedData === 'function',
    'Signer must support EIP-712 typed-data signing to propose Safe transactions',
  );

  const typedData = generateTypedData({
    safeAddress: await safe.getAddress(),
    safeVersion: safe.getContractVersion(),
    chainId: await safe.getChainId(),
    data: safeTransaction.data,
  });
  assert(
    typedData.primaryType === 'SafeTx',
    'Expected Safe transaction typed data',
  );

  return signer._signTypedData(
    typedData.domain,
    { SafeTx: typedData.types.SafeTx },
    typedData.message,
  );
}
