import {
  type ChainName,
  type MultiProvider,
  type ProtocolTransactionWithMetadata,
  RoutingSenderSubmissionError,
  type TxSubmitterBuilder,
  hasSubmittedTransactions,
} from '@hyperlane-xyz/sdk';
import { type ProtocolType, isEVMLike } from '@hyperlane-xyz/utils';

import { logGreen, logRed } from '../logger.js';
import { writeYamlOrJson } from '../utils/files.js';

import { CustomTxSubmitterType, isRecord } from './types.js';

export type SafeTxBuilderPayload = {
  version: string;
  chainId: string;
  meta: Record<string, unknown>;
  transactions: object[];
};

export function isSafeTxBuilderPayload(
  value: unknown,
): value is SafeTxBuilderPayload {
  return (
    isRecord(value) && 'chainId' in value && Array.isArray(value.transactions)
  );
}

/**
 * Splits a submit result into its Safe TX Builder payloads and the remaining
 * receipts. Composite submitters (timelock, AccessManager) return the
 * proposer's payload followed by the deferred execute txs, which end up in
 * `rest`.
 */
export function splitSafeTxBuilderPayloads<T>(result: void | T | T[]): {
  safePayloads: SafeTxBuilderPayload[];
  rest: void | T | T[];
} {
  if (!Array.isArray(result)) {
    return isSafeTxBuilderPayload(result)
      ? { safePayloads: [result], rest: undefined }
      : { safePayloads: [], rest: result };
  }

  const safePayloads: SafeTxBuilderPayload[] = [];
  const rest: T[] = [];
  for (const item of result) {
    if (isSafeTxBuilderPayload(item)) {
      safePayloads.push(item);
    } else {
      rest.push(item);
    }
  }

  if (safePayloads.length === 0) {
    return { safePayloads, rest: result };
  }
  return { safePayloads, rest: rest.length > 0 ? rest : undefined };
}

/** Writes one combined bundle per (chainId, safeAddress) and returns their paths. */
export function writeCombinedBundles(
  receiptsDir: string,
  payloads: SafeTxBuilderPayload[],
): string[] {
  // Group by (chainId, safeAddress) — payloads for different Safes on the same origin
  // chain stay separate; main and fee payloads for the same Safe are merged together.
  const byGroup = new Map<string, SafeTxBuilderPayload[]>();
  for (const payload of payloads) {
    const { createdFromSafeAddress } = payload.meta;
    const safeAddress =
      typeof createdFromSafeAddress === 'string' ? createdFromSafeAddress : '';
    const groupKey = `${payload.chainId}:${safeAddress}`;
    const list = byGroup.get(groupKey) ?? [];
    list.push(payload);
    byGroup.set(groupKey, list);
  }
  const writtenPaths: string[] = [];
  for (const [groupKey, group] of byGroup.entries()) {
    const [chainId, safeAddress] = groupKey.split(':');
    const combined: SafeTxBuilderPayload = {
      version: group[0].version,
      chainId,
      meta: group[0].meta,
      transactions: group.flatMap((p) => p.transactions),
    };
    const safeSegment = safeAddress ? `-safe${safeAddress.slice(0, 8)}` : '';
    const path = `${receiptsDir}/combined-chainId${chainId}${safeSegment}-${Date.now()}-receipts.json`;
    writeYamlOrJson(path, combined);
    writtenPaths.push(path);
    logGreen(
      `Combined ${group.length} bundle(s) (${combined.transactions.length} txs) for chain ID ${chainId} written to ${path}`,
    );
  }
  return writtenPaths;
}

type SubmitResult = Awaited<
  ReturnType<TxSubmitterBuilder<ProtocolType>['submit']>
>;

/**
 * Submits `transactions` on `chain` through `submitter` and returns its Safe
 * TX Builder payloads apart from its other receipts, writing neither, so that
 * callers write them once the submission can no longer be retried (see
 * writeReceipts and writeCombinedBundles). On failure what is known to have
 * been sent is logged and the error is rethrown unchanged.
 */
export async function submitBatch({
  multiProvider,
  chain,
  submitter,
  transactions,
}: {
  multiProvider: Pick<MultiProvider, 'getProtocol'>;
  chain: ChainName;
  submitter: TxSubmitterBuilder<ProtocolType>;
  transactions: ProtocolTransactionWithMetadata<ProtocolType>[];
}): Promise<{ safePayloads: SafeTxBuilderPayload[]; receipts: SubmitResult }> {
  let result: SubmitResult;
  try {
    result = await submitter.submit(...transactions);
  } catch (error: unknown) {
    logSubmitFailure({
      chain,
      protocol: multiProvider.getProtocol(chain),
      submitterType: submitter.txSubmitterType,
      transactionCount: transactions.length,
      error,
    });
    throw error;
  }

  const { safePayloads, rest: receipts } = splitSafeTxBuilderPayloads(result);
  return { safePayloads, receipts };
}

/**
 * Writes `receipts` to `<chain>-<label>-<ts>-receipts.json` in `receiptsDir`
 * and logs the path written, not the receipts.
 */
export function writeReceipts({
  receiptsDir,
  chain,
  protocol,
  label,
  receipts,
}: {
  receiptsDir: string;
  chain: ChainName;
  protocol: ProtocolType;
  label: string;
  receipts: unknown;
}): string {
  const receiptPath = `${receiptsDir}/${chain}-${label}-${Date.now()}-receipts.json`;
  writeYamlOrJson(receiptPath, receipts, 'json');
  logGreen(
    `Transaction receipts for ${protocol} chain ${chain} successfully written to ${receiptPath}`,
  );
  return receiptPath;
}

/** The transaction hash or signature of a result, never its other fields. */
function describeSubmitResult(result: unknown): string {
  if (!isRecord(result)) return 'a result without a transaction hash';
  if (typeof result.transactionHash === 'string') return result.transactionHash;
  if (typeof result.signature === 'string') return result.signature;
  if (isSafeTxBuilderPayload(result)) {
    return `a Safe Transaction Builder payload (${result.transactions.length} transaction(s))`;
  }
  return 'a result without a transaction hash';
}

/**
 * Logs what a failed submission is known to have sent: the results of the
 * routingSender buckets completed before the failure, the transactions the
 * EVM jsonRpc submitter broadcast, or, for an AltVM submitter, which does not
 * report its progress, that some transactions may have been sent.
 */
function logSubmitFailure({
  chain,
  protocol,
  submitterType,
  transactionCount,
  error,
}: {
  chain: ChainName;
  protocol: ProtocolType;
  submitterType: string;
  transactionCount: number;
  error: unknown;
}): void {
  logRed(
    `⛔️ Failed to submit ${transactionCount} transaction(s) on ${chain}:`,
    error instanceof Error ? error.message : String(error),
  );
  const unknownProgress = (failedSubmitterType: string) =>
    isEVMLike(protocol) || failedSubmitterType === CustomTxSubmitterType.FILE
      ? ''
      : ` Transactions sent by an AltVM ${failedSubmitterType} submitter before it failed are not reported, so some may have been sent: check ${chain} before submitting again.`;
  if (error instanceof RoutingSenderSubmissionError) {
    const completed = error.completedResults.map(describeSubmitResult);
    const failed = error.failedBucket;
    const failedSentText = hasSubmittedTransactions(error.cause)
      ? ` It had sent [${error.cause.submittedTransactions.map(({ transactionHash }) => transactionHash).join(', ')}] before failing.`
      : unknownProgress(failed.submitterType);
    logRed(
      `Results of the routingSender buckets completed on ${chain} before the failure: [${completed.join(', ')}]. The ${failed.submitterType} submitter of ${'sender' in failed ? `sender ${failed.sender}` : 'the fallback'} failed with ${failed.transactionCount} transaction(s).${failedSentText}`,
    );
    return;
  }
  if (hasSubmittedTransactions(error)) {
    logRed(
      `Transactions sent on ${chain} before the failure: [${error.submittedTransactions.map(({ transactionHash }) => transactionHash).join(', ')}]`,
    );
    return;
  }
  const progress = unknownProgress(submitterType);
  if (progress) logRed(progress.trim());
}
