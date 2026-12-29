import { stringify as yamlStringify } from 'yaml';

import { type ChainName } from '@hyperlane-xyz/sdk';
import { isNullish } from '@hyperlane-xyz/utils';

import { logGray, logGreen } from '../logger.js';
import { indentYamlOrJson, writeYamlOrJson } from '../utils/files.js';

import { isRecord } from './types.js';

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

/**
 * Writes the result of a submission: its Safe TX Builder payloads as combined
 * bundles, one per Safe, and the rest to `<chain>-<label>-<ts>-receipts.json`.
 * Returns the paths written.
 */
export function writeSubmitResults({
  receiptsDir,
  chain,
  label,
  result,
}: {
  receiptsDir: string;
  chain: ChainName;
  label: string;
  result: unknown;
}): string[] {
  if (isNullish(result)) return [];

  logGray(
    '🧾 Transaction receipts:\n\n',
    indentYamlOrJson(yamlStringify(result, null, 2), 4),
  );
  const { safePayloads, rest } = splitSafeTxBuilderPayloads(result);
  const paths = writeCombinedBundles(receiptsDir, safePayloads);
  if (!isNullish(rest)) {
    const receiptPath = `${receiptsDir}/${chain}-${label}-${Date.now()}-receipts.json`;
    writeYamlOrJson(receiptPath, rest, 'json');
    paths.push(receiptPath);
  }
  return paths;
}
