import {
  type Address,
  type MaybeEncodedAccount,
  type Rpc,
  type SolanaRpcApi,
  createDefaultRpcTransport,
  createSolanaRpc,
  createSolanaRpcFromTransport,
  fetchEncodedAccount,
  fetchEncodedAccounts,
} from '@solana/kit';

import {
  type NonEmptyArray,
  rootLogger,
  sleepWithSignal,
} from '@hyperlane-xyz/utils';

import { createTimeoutSignal } from './abort-signal.js';
import {
  type ResilientRpcEndpoint,
  type RpcEndpointCooldowns,
  createResilientRpcTransport,
} from './rpc-failover.js';

const resilientRpcLogger = rootLogger.child({ module: 'svm-resilient-rpc' });

export function createRpc(url: string): Rpc<SolanaRpcApi> {
  return createSolanaRpc(url);
}

/**
 * Creates a read-only RPC client over `urls` (at least one), retrying
 * throttling (429), gateway (502/503/504), network failures and per-attempt
 * timeouts (20s) up to 4 attempts within a 60s per-request deadline. A failed
 * URL is put on cooldown in `cooldowns` for the wait its response asks for
 * (Retry-After, else RateLimit-Reset / X-RateLimit-Reset, else 15s; stored for
 * at most 1 minute, after which the URL is eligible again), so every client
 * sharing `cooldowns` skips it; the next URL not on cooldown is tried
 * immediately, and a request sleeps (plus up to 250ms of jitter) only while
 * every URL is on cooldown, failing instead when no URL can be tried with at
 * least 5s of its deadline left. Never use it to submit transactions:
 * retries apply to every method. Low-level writers created by
 * SvmProtocolProvider's artifact managers read through the signer's RPC to
 * avoid lagging fallback state. High-level writer orchestration still reads
 * through this client and can make transaction decisions using stale fallback
 * reads; pinning those reads to the signer is a separate follow-up.
 */
export function createResilientRpc(
  urls: NonEmptyArray<string>,
  cooldowns: RpcEndpointCooldowns,
): Rpc<SolanaRpcApi> {
  const [firstUrl, ...otherUrls] = urls;
  const endpoints: NonEmptyArray<ResilientRpcEndpoint> = [
    { key: firstUrl, transport: createDefaultRpcTransport({ url: firstUrl }) },
    ...otherUrls.map((url) => ({
      key: url,
      transport: createDefaultRpcTransport({ url }),
    })),
  ];
  return createSolanaRpcFromTransport(
    createResilientRpcTransport(endpoints, cooldowns, {
      logger: resilientRpcLogger,
      sleep: sleepWithSignal,
      now: () => performance.now(),
      wallNow: () => Date.now(),
      random: () => Math.random(),
      createTimeoutSignal,
    }),
  );
}

// Returns MaybeEncodedAccount to preserve Kit's explicit existence-check shape.
// Callers should branch on .exists or use assertAccountExists().
export async function fetchAccount(
  rpc: Rpc<SolanaRpcApi>,
  address: Address,
): Promise<MaybeEncodedAccount> {
  return fetchEncodedAccount(rpc, address);
}

/**
 * Fetches raw account data bytes, returning null when the account does not exist.
 */
export async function fetchAccountDataRaw(
  rpc: Rpc<SolanaRpcApi>,
  address: Address,
): Promise<Uint8Array | null> {
  const maybeAccount = await fetchEncodedAccount(rpc, address, {
    commitment: 'confirmed',
  });
  if (!maybeAccount.exists) return null;
  return maybeAccount.data;
}

// getMultipleAccounts rejects requests for more than 100 accounts.
const MAX_MULTIPLE_ACCOUNTS = 100;

/** The result is aligned with `addresses`; null for accounts that do not exist. */
export async function fetchAccountDataRawBatch(
  rpc: Rpc<SolanaRpcApi>,
  addresses: readonly Address[],
): Promise<(Uint8Array | null)[]> {
  const out: (Uint8Array | null)[] = [];
  for (let i = 0; i < addresses.length; i += MAX_MULTIPLE_ACCOUNTS) {
    const accounts = await fetchEncodedAccounts(
      rpc,
      addresses.slice(i, i + MAX_MULTIPLE_ACCOUNTS),
      { commitment: 'confirmed' },
    );
    for (const account of accounts) {
      out.push(account.exists ? account.data : null);
    }
  }
  return out;
}

export type SolanaRpcClient = Rpc<SolanaRpcApi>;
