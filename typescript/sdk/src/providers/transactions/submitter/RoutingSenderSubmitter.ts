import { Logger } from 'pino';

import type { TransactionWithMetadata } from '@hyperlane-xyz/provider-sdk/module';
import {
  Address,
  ProtocolType,
  addressToBytesTron,
  assert,
  bytesToAddressEvm,
  eqAddress,
  formatError,
  isAddressTron,
  isEVMLike,
  isNullish,
  isValidAddress,
  normalizeAddress,
  retryAsync,
  rootLogger,
} from '@hyperlane-xyz/utils';

import { ChainMap, ChainName } from '../../../types.js';
import { MultiProvider } from '../../MultiProvider.js';
import {
  AnyProtocolReceipt,
  ProtocolTransaction,
  ProtocolTransactionWithMetadata,
  ProtocolTypedReceipt,
} from '../../ProviderType.js';

import { TxSubmitterInterface } from './TxSubmitterInterface.js';
import { TxSubmitterType } from './TxSubmitterTypes.js';
import {
  EV5JsonRpcSubmissionError,
  hasSubmittedTransactions,
} from './ethersV5/EV5JsonRpcTxSubmitter.js';
import { RoutingSenderSubmitterProps } from './ethersV5/types.js';
import type { NestedSubmitterMetadata, SubmitterGetter } from './types.js';

export const ROUTING_SENDER_SUBMIT_ATTEMPTS = 5;
const ROUTING_SENDER_SUBMIT_BASE_RETRY_MS = 100;

export const RoutingBucketKind = {
  Sender: 'sender',
  Fallback: 'fallback',
} as const;

/** The transactions routed to one child submitter, in their original order. */
export type RoutedTxBucket<TTx> =
  | {
      kind: typeof RoutingBucketKind.Sender;
      /** The configured submitter key the transaction senders matched. */
      sender: Address;
      submitter: NestedSubmitterMetadata;
      transactions: TransactionWithMetadata<TTx>[];
    }
  | {
      kind: typeof RoutingBucketKind.Fallback;
      submitter: NestedSubmitterMetadata;
      transactions: TransactionWithMetadata<TTx>[];
    };

type SenderBucket<TTx> = Extract<
  RoutedTxBucket<TTx>,
  { kind: typeof RoutingBucketKind.Sender }
>;

type FallbackBucket<TTx> = Extract<
  RoutedTxBucket<TTx>,
  { kind: typeof RoutingBucketKind.Fallback }
>;

type SubmitResult<TProtocol extends ProtocolType> =
  | ProtocolTypedReceipt<TProtocol>['receipt']
  | ProtocolTypedReceipt<TProtocol>['receipt'][]
  | void;

const BucketOutcome = {
  Submitted: 'submitted',
  Broadcast: 'broadcast',
} as const;

type BucketAttemptOutcome<TProtocol extends ProtocolType> =
  | { kind: typeof BucketOutcome.Submitted; result: SubmitResult<TProtocol> }
  | { kind: typeof BucketOutcome.Broadcast; error: EV5JsonRpcSubmissionError };

/** The bucket whose submission failed, without its submitter metadata. */
export type FailedRoutedBucket =
  | {
      kind: typeof RoutingBucketKind.Sender;
      sender: Address;
      submitterType: NestedSubmitterMetadata['type'];
      transactionCount: number;
    }
  | {
      kind: typeof RoutingBucketKind.Fallback;
      submitterType: NestedSubmitterMetadata['type'];
      transactionCount: number;
    };

/**
 * Retains the results of the buckets submitted before a bucket failed. The
 * submission is not recoverable as a whole: re-running it would re-submit the
 * completed buckets, and each bucket was already retried on its own.
 */
export class RoutingSenderSubmissionError extends Error {
  readonly name = 'RoutingSenderSubmissionError';
  readonly isRecoverable = false;

  constructor(
    message: string,
    public readonly completedResults: AnyProtocolReceipt[],
    public readonly failedBucket: FailedRoutedBucket,
    public readonly cause: unknown,
  ) {
    super(message);
  }
}

/** The parts of a routingSender config its sender keys are checked against. */
export type RoutingSenderKeysConfig = {
  chain: ChainName;
  submitters: Record<Address, { type: string; userAddress?: Address }>;
};

// Tron routes are updated through the EVM modules, whose senders are EVM hex
// addresses, so base58 Tron addresses are compared in that form.
function toComparableSender(protocol: ProtocolType, address: Address): Address {
  return protocol === ProtocolType.Tron && isAddressTron(address)
    ? bytesToAddressEvm(addressToBytesTron(address))
    : address;
}

/**
 * Compares two transaction senders of a chain of `protocol`. eqAddress infers
 * the protocol from the address shape, which is ambiguous for some formats (a
 * 64 hex char Starknet address reads as CosmosNative), so the chain's protocol
 * normalizes both addresses as well, and Tron base58 addresses are compared in
 * their EVM hex form.
 */
export function eqSenderAddress(
  protocol: ProtocolType,
  a: Address,
  b: Address,
): boolean {
  const comparableA = toComparableSender(protocol, a);
  const comparableB = toComparableSender(protocol, b);
  return (
    eqAddress(comparableA, comparableB) ||
    normalizeAddress(comparableA, protocol) ===
      normalizeAddress(comparableB, protocol)
  );
}

function bucketKey<TTx>(bucket: RoutedTxBucket<TTx>): string {
  return bucket.kind === RoutingBucketKind.Sender
    ? `${RoutingBucketKind.Sender}:${bucket.sender}`
    : RoutingBucketKind.Fallback;
}

function describeBucketOwner<TTx>(bucket: RoutedTxBucket<TTx>): string {
  return bucket.kind === RoutingBucketKind.Sender
    ? `sender ${bucket.sender}`
    : 'the fallback';
}

function toFailedBucket<TTx>(bucket: RoutedTxBucket<TTx>): FailedRoutedBucket {
  return bucket.kind === RoutingBucketKind.Sender
    ? {
        kind: RoutingBucketKind.Sender,
        sender: bucket.sender,
        submitterType: bucket.submitter.type,
        transactionCount: bucket.transactions.length,
      }
    : {
        kind: RoutingBucketKind.Fallback,
        submitterType: bucket.submitter.type,
        transactionCount: bucket.transactions.length,
      };
}

function describeResult(result: unknown): string {
  if (typeof result !== 'object' || result === null) {
    return 'a result without a transaction hash';
  }
  if (
    'transactionHash' in result &&
    typeof result.transactionHash === 'string'
  ) {
    return result.transactionHash;
  }
  if (
    'meta' in result &&
    typeof result.meta === 'object' &&
    result.meta !== null &&
    'createdFromSafeAddress' in result.meta &&
    typeof result.meta.createdFromSafeAddress === 'string' &&
    'transactions' in result &&
    Array.isArray(result.transactions)
  ) {
    return `Safe Transaction Builder payload for Safe ${result.meta.createdFromSafeAddress} (${result.transactions.length} transaction(s))`;
  }
  if ('to' in result && typeof result.to === 'string') {
    return `unsent transaction to ${result.to}`;
  }
  return 'a result without a transaction hash';
}

function describeTransactions<TTx>(
  transactions: TransactionWithMetadata<TTx>[],
): string {
  return transactions
    .map(
      ({ sender, annotation }) =>
        `${annotation ?? 'unannotated transaction'} (sender: ${sender ?? 'unknown'})`,
    )
    .join('; ');
}

/**
 * Routes the transactions of one chain to the submitter configured for their
 * sender, and the ones of any other or unknown sender to the fallback
 * submitter. Child submitters are only built for buckets that have
 * transactions and reused across submissions. Each bucket is retried on its
 * own so a failing bucket never re-submits one already submitted. A bucket
 * whose child already broadcast some of its transactions is not retried, and
 * a failing bucket throws a RoutingSenderSubmissionError carrying the results
 * of the buckets submitted before it.
 */
export class RoutingSenderSubmitter<
  TProtocol extends ProtocolType,
> implements TxSubmitterInterface<TProtocol> {
  public readonly txSubmitterType: TxSubmitterType =
    TxSubmitterType.ROUTING_SENDER;

  protected readonly logger: Logger = rootLogger.child({
    module: 'routing-sender-submitter',
  });

  private readonly senders: Address[];
  private readonly children = new Map<
    string,
    TxSubmitterInterface<TProtocol>
  >();

  protected constructor(
    protected readonly config: RoutingSenderSubmitterProps,
    protected readonly protocol: ProtocolType,
    protected readonly multiProvider: MultiProvider,
    protected readonly coreAddressesByChain: ChainMap<Record<string, string>>,
    protected readonly getSubmitterFn: SubmitterGetter,
  ) {
    RoutingSenderSubmitter.assertValidSenderKeys(config, protocol);
    this.senders = Object.keys(config.submitters);
  }

  /**
   * Asserts that every submitter key is an address of the chain's protocol,
   * that no two keys are the same sender and that every jsonRpc or
   * impersonatedAccount child with a userAddress sends as its key.
   */
  static assertValidSenderKeys(
    config: RoutingSenderKeysConfig,
    protocol: ProtocolType,
  ): void {
    const senders = Object.keys(config.submitters);
    for (const sender of senders) {
      assert(
        isValidAddress(sender, protocol),
        `routingSender submitter on ${config.chain} has the submitter key ${sender}, which is not a valid ${protocol} address`,
      );
    }
    senders.forEach((sender, index) => {
      const duplicate = senders
        .slice(index + 1)
        .find((other) => eqSenderAddress(protocol, sender, other));
      assert(
        isNullish(duplicate),
        `routingSender submitter on ${config.chain} has duplicate submitters for ${sender} and ${duplicate}`,
      );
    });
    for (const [sender, child] of Object.entries(config.submitters)) {
      if (
        child.type !== TxSubmitterType.IMPERSONATED_ACCOUNT &&
        child.type !== TxSubmitterType.JSON_RPC
      ) {
        continue;
      }
      const { userAddress } = child;
      assert(
        isNullish(userAddress) ||
          eqSenderAddress(protocol, sender, userAddress),
        `routingSender submitter on ${config.chain} has a ${child.type} submitter for ${sender} with the userAddress ${userAddress}`,
      );
    }
  }

  static fromConfig<TProtocol extends ProtocolType>(
    config: RoutingSenderSubmitterProps,
    multiProvider: MultiProvider,
    coreAddressesByChain: ChainMap<Record<string, string>>,
    getSubmitterFn: SubmitterGetter,
  ): RoutingSenderSubmitter<TProtocol> {
    return new RoutingSenderSubmitter<TProtocol>(
      config,
      multiProvider.getProtocol(config.chain),
      multiProvider,
      coreAddressesByChain,
      getSubmitterFn,
    );
  }

  get chain(): ChainName {
    return this.config.chain;
  }

  private isSameSender(a: Address, b: Address): boolean {
    return eqSenderAddress(this.protocol, a, b);
  }

  /**
   * Partitions the transactions by sender. Buckets are ordered by the first
   * transaction routed to each, and keep their transactions in order.
   */
  route<TTx>(
    transactions: readonly TransactionWithMetadata<TTx>[],
  ): RoutedTxBucket<TTx>[] {
    const buckets: RoutedTxBucket<TTx>[] = [];
    const senderBuckets = new Map<Address, SenderBucket<TTx>>();
    let fallback: FallbackBucket<TTx> | undefined;

    for (const tx of transactions) {
      const { sender } = tx;
      const configuredSender = isNullish(sender)
        ? undefined
        : this.senders.find((key) => this.isSameSender(key, sender));

      if (isNullish(configuredSender)) {
        if (!fallback) {
          fallback = {
            kind: RoutingBucketKind.Fallback,
            submitter: this.config.fallbackSubmitter,
            transactions: [],
          };
          buckets.push(fallback);
        }
        fallback.transactions.push(tx);
        continue;
      }

      let bucket = senderBuckets.get(configuredSender);
      if (!bucket) {
        bucket = {
          kind: RoutingBucketKind.Sender,
          sender: configuredSender,
          submitter: this.config.submitters[configuredSender],
          transactions: [],
        };
        senderBuckets.set(configuredSender, bucket);
        buckets.push(bucket);
      }
      bucket.transactions.push(tx);
    }
    return buckets;
  }

  /**
   * Submits the transactions of a bucket through its child submitter,
   * retrying on failure unless the child reports transactions it already
   * broadcast. The child is built once per bucket and reused afterwards, so
   * state it keeps across submissions, such as the AccessManager deferring
   * calls behind earlier schedules, persists.
   */
  async submitBucket(
    bucket: RoutedTxBucket<ProtocolTransaction<TProtocol>>,
  ): Promise<SubmitResult<TProtocol>> {
    const outcome = await retryAsync<BucketAttemptOutcome<TProtocol>>(
      async () => {
        const child = await this.getBucketSubmitter(bucket);
        try {
          return {
            kind: BucketOutcome.Submitted,
            result: await child.submit(...bucket.transactions),
          };
        } catch (error) {
          if (hasSubmittedTransactions(error)) {
            return { kind: BucketOutcome.Broadcast, error };
          }
          throw error;
        }
      },
      this.bucketAttempts(bucket),
      ROUTING_SENDER_SUBMIT_BASE_RETRY_MS,
    );
    if (outcome.kind === BucketOutcome.Broadcast) throw outcome.error;
    return outcome.result;
  }

  // The AltVM jsonRpc and impersonatedAccount submitters do not report the
  // transactions they broadcast before failing, so a retry could resend them.
  private bucketAttempts(
    bucket: RoutedTxBucket<ProtocolTransaction<TProtocol>>,
  ): number {
    const { type } = bucket.submitter;
    const mayHaveBroadcast =
      !isEVMLike(this.protocol) &&
      (type === TxSubmitterType.JSON_RPC ||
        type === TxSubmitterType.IMPERSONATED_ACCOUNT);
    return mayHaveBroadcast ? 1 : ROUTING_SENDER_SUBMIT_ATTEMPTS;
  }

  async submit(
    ...txs: ProtocolTransactionWithMetadata<TProtocol>[]
  ): Promise<ProtocolTypedReceipt<TProtocol>['receipt'][]> {
    const buckets = this.route(txs);
    for (const bucket of buckets) {
      if (bucket.kind !== RoutingBucketKind.Fallback) continue;
      this.logger.warn(
        `No submitter is configured on ${this.config.chain} for the sender of ${bucket.transactions.length} transaction(s); they go to the fallback ${bucket.submitter.type} submitter: ${describeTransactions(bucket.transactions)}`,
      );
    }

    const receipts: ProtocolTypedReceipt<TProtocol>['receipt'][] = [];
    const completed: string[] = [];
    for (const [index, bucket] of buckets.entries()) {
      let result: SubmitResult<TProtocol>;
      try {
        result = await this.submitBucket(bucket);
      } catch (error) {
        this.logCompletedBuckets(
          bucket,
          index,
          buckets.length,
          completed,
          error,
        );
        throw new RoutingSenderSubmissionError(
          `Failed to submit ${bucket.transactions.length} transaction(s) of ${describeBucketOwner(bucket)} through the ${bucket.submitter.type} submitter on ${this.config.chain} after ${index} of ${buckets.length} bucket(s) were submitted: ${formatError(error)}`,
          receipts,
          toFailedBucket(bucket),
          error,
        );
      }
      const bucketResults = !result
        ? []
        : Array.isArray(result)
          ? result
          : [result];
      receipts.push(...bucketResults);
      completed.push(
        `${bucket.submitter.type} for ${describeBucketOwner(bucket)}: [${bucketResults.map(describeResult).join(', ')}]`,
      );
    }
    return receipts;
  }

  // Never logs the child submitter metadata, which may hold a private key.
  private logCompletedBuckets(
    failedBucket: RoutedTxBucket<ProtocolTransaction<TProtocol>>,
    failedIndex: number,
    bucketCount: number,
    completed: string[],
    error: unknown,
  ): void {
    const completedText = completed.length > 0 ? completed.join('; ') : 'none';
    const sentText = hasSubmittedTransactions(error)
      ? `; already sent by the failed bucket: [${error.submittedTransactions.map(({ transactionHash }) => transactionHash).join(', ')}]`
      : '';
    this.logger.error(
      `The ${failedBucket.submitter.type} submitter of ${describeBucketOwner(failedBucket)} on ${this.config.chain} failed after ${failedIndex} of ${bucketCount} bucket(s) were submitted. Completed buckets: ${completedText}${sentText}`,
    );
  }

  private async getBucketSubmitter(
    bucket: RoutedTxBucket<ProtocolTransaction<TProtocol>>,
  ): Promise<TxSubmitterInterface<TProtocol>> {
    const key = bucketKey(bucket);
    const cached = this.children.get(key);
    if (cached) return cached;

    const child = await this.getSubmitterFn<TProtocol>(
      this.multiProvider,
      bucket.submitter,
      this.coreAddressesByChain,
    );
    this.children.set(key, child);
    return child;
  }
}
