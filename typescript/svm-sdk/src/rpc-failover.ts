import {
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  isSolanaError,
} from '@solana/errors';
import {
  type RpcResponse,
  type RpcTransport,
  isJsonRpcPayload,
} from '@solana/kit';

import { type Logger, type NonEmptyArray, assert } from '@hyperlane-xyz/utils';

const MAX_ATTEMPTS = 4;
/** Wall-clock bound on one request, measured from its start. */
const DEADLINE_MS = 60_000;
/** Bound on a single attempt; shortened to whatever is left of the deadline. */
const ATTEMPT_TIMEOUT_MS = 20_000;
/** Cooldown when a retryable failure carries no usable wait header. */
const DEFAULT_WAIT_MS = 15_000;
/**
 * Upper bound of the random delay added when every endpoint is on cooldown,
 * so concurrent waiters don't all fire the moment the cooldown expires.
 */
const WAKE_JITTER_MAX_MS = 250;
/**
 * Reset header values at or above this are Unix epoch seconds (2001-09-09
 * onwards); smaller values are delta-seconds. No real delta is ~31 years.
 */
const EPOCH_SECONDS_THRESHOLD = 1_000_000_000;

const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([
  429, 502, 503, 504,
]);

/** fetch TypeError messages for network failures: Node/undici, Chrome, Firefox, Safari, undici mid-body. */
const NETWORK_FAILURE_MESSAGES: ReadonlySet<string> = new Set([
  'fetch failed',
  'Failed to fetch',
  'NetworkError when attempting to fetch resource.',
  'Load failed',
  // undici: connection reset while the response body is streaming.
  'terminated',
]);

const ATTEMPT_TIMEOUT_ERROR_NAME = 'AttemptTimeout';

const RETRY_AFTER_HEADER = 'retry-after';
const DELTA_SECONDS_PATTERN = /^\d+(\.\d+)?$/;
// Every HTTP-date form (IMF-fixdate, RFC 850, asctime) starts with a day name.
const HTTP_DATE_PATTERN = /^[A-Za-z]{3,9},?\s/;
const RESET_HEADERS = ['ratelimit-reset', 'x-ratelimit-reset'] as const;
const RATE_LIMIT_HEADER_PREFIXES = ['x-ratelimit-', 'ratelimit-'] as const;

const WaitSource = {
  RetryAfter: 'retry-after',
  RateLimitReset: 'ratelimit-reset',
  Default: 'default',
} as const;

type WaitSource = (typeof WaitSource)[keyof typeof WaitSource];

export interface ResilientRpcEndpoint {
  /** Cooldown key (the endpoint URL). Kept in memory only, never logged. */
  key: string;
  transport: RpcTransport;
}

export interface ResilientTransportDeps {
  logger: Logger;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  now: () => number;
  /** Uniform in [0, 1); drives the wake jitter. */
  random: () => number;
  createTimeoutSignal: (
    timeoutMs: number,
    parent?: AbortSignal,
  ) => { signal: AbortSignal; dispose: () => void };
}

interface RetryableFailure {
  waitMs: number;
  waitSource: WaitSource;
  // Never carries the endpoint URL: provider URLs embed API keys.
  logContext: Record<string, unknown>;
}

/**
 * Per-endpoint cooldowns (blocked-until timestamps in ms) shared by every
 * request of every client given the same instance. Cooldowns only ever
 * extend and expire by time: a shorter later wait or a successful response
 * (possibly from a request in flight before the block) never shortens one.
 */
export class RpcEndpointCooldowns {
  private readonly blockedUntilByKey = new Map<string, number>();

  /** 0 when the endpoint has never been blocked. */
  getBlockedUntil(key: string): number {
    return this.blockedUntilByKey.get(key) ?? 0;
  }

  block(key: string, untilMs: number): void {
    this.blockedUntilByKey.set(
      key,
      Math.max(this.getBlockedUntil(key), untilMs),
    );
  }
}

export class RpcAttemptTimeoutError extends Error {
  constructor(
    readonly timeoutMs: number,
    options?: ErrorOptions,
  ) {
    super(`RPC attempt timed out after ${timeoutMs}ms`, options);
    this.name = 'RpcAttemptTimeoutError';
  }
}

/**
 * Parses a Retry-After value into ms. Delta-seconds (fractions allowed) are
 * rounded up; 0 is honored. An HTTP-date is used only when it lies in the
 * future — a past or present date (e.g. clock skew) is unusable, as is any
 * other value, so the caller falls through to the next wait source.
 */
function parseRetryAfterMs(
  value: string | null,
  nowMs: number,
): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (DELTA_SECONDS_PATTERN.test(trimmed)) {
    return Math.ceil(Number(trimmed) * 1000);
  }
  if (!HTTP_DATE_PATTERN.test(trimmed)) return undefined;
  const dateMs = Date.parse(trimmed);
  if (Number.isNaN(dateMs) || dateMs <= nowMs) return undefined;
  return dateMs - nowMs;
}

/**
 * Parses a RateLimit-Reset / X-RateLimit-Reset value into ms: integer
 * delta-seconds per the IETF RateLimit header draft, or Unix epoch seconds
 * when at or above EPOCH_SECONDS_THRESHOLD. An epoch at or before now (e.g.
 * clock skew) is unusable, so the caller falls through to the next source.
 */
function parseResetMs(value: string | null, nowMs: number): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const seconds = Number(trimmed);
  if (seconds < EPOCH_SECONDS_THRESHOLD) return seconds * 1000;
  const resetMs = seconds * 1000;
  if (resetMs <= nowMs) return undefined;
  return resetMs - nowMs;
}

function resolveWait(
  headers: Headers | undefined,
  nowMs: number,
): { waitMs: number; waitSource: WaitSource } {
  const retryAfterMs = parseRetryAfterMs(
    headers?.get(RETRY_AFTER_HEADER) ?? null,
    nowMs,
  );
  if (retryAfterMs !== undefined) {
    return { waitMs: retryAfterMs, waitSource: WaitSource.RetryAfter };
  }
  for (const header of RESET_HEADERS) {
    const resetMs = parseResetMs(headers?.get(header) ?? null, nowMs);
    if (resetMs !== undefined) {
      return { waitMs: resetMs, waitSource: WaitSource.RateLimitReset };
    }
  }
  return { waitMs: DEFAULT_WAIT_MS, waitSource: WaitSource.Default };
}

function getRateLimitHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (RATE_LIMIT_HEADER_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      out[key] = value;
    }
  });
  return out;
}

function getErrorCode(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null || !('code' in cause)) {
    return undefined;
  }
  return typeof cause.code === 'string' ? cause.code : undefined;
}

function classifyRetryableFailure(
  error: unknown,
  nowMs: number,
): RetryableFailure | null {
  if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    const { statusCode, headers } = error.context;
    if (!RETRYABLE_HTTP_STATUSES.has(statusCode)) return null;
    const { waitMs, waitSource } = resolveWait(headers, nowMs);
    return {
      waitMs,
      waitSource,
      logContext: {
        statusCode,
        retryAfter: headers.get(RETRY_AFTER_HEADER),
        rateLimit: getRateLimitHeaders(headers),
      },
    };
  }
  // fetch rejects with a TypeError carrying one of these messages on
  // connection-level failures (reset, refused, DNS); every other TypeError
  // (e.g. an invalid URL) is a bug and propagates. Its cause may embed the
  // host, so only the error name and cause code are logged.
  if (
    error instanceof TypeError &&
    NETWORK_FAILURE_MESSAGES.has(error.message)
  ) {
    const { waitMs, waitSource } = resolveWait(undefined, nowMs);
    return {
      waitMs,
      waitSource,
      logContext: {
        errorName: error.name,
        errorCode: getErrorCode(error.cause),
      },
    };
  }
  return null;
}

/**
 * Returns the first URL index after `failedIndex` (wrapping, ending with
 * `failedIndex` itself) that is not blocked at `nowMs`; if every URL is
 * blocked, the one that unblocks earliest, ties broken by the same order.
 */
export function selectNextUrlIndex(
  blockedUntil: readonly number[],
  failedIndex: number,
  nowMs: number,
): number {
  let earliestIndex = failedIndex;
  let earliestUntil = Number.POSITIVE_INFINITY;
  for (let offset = 1; offset <= blockedUntil.length; offset++) {
    const index = (failedIndex + offset) % blockedUntil.length;
    const until = blockedUntil[index];
    assert(until !== undefined, `Missing block state for url ${index}`);
    if (until <= nowMs) return index;
    if (until < earliestUntil) {
      earliestIndex = index;
      earliestUntil = until;
    }
  }
  return earliestIndex;
}

function attemptTimeoutFailure(timeoutMs: number): RetryableFailure {
  return {
    waitMs: DEFAULT_WAIT_MS,
    waitSource: WaitSource.Default,
    logContext: { errorName: ATTEMPT_TIMEOUT_ERROR_NAME, timeoutMs },
  };
}

/**
 * Wraps per-endpoint transports with retry on throttling (429), gateway
 * errors (502/503/504), network failures and attempt timeouts, for at most
 * MAX_ATTEMPTS attempts within DEADLINE_MS of the request start. Each attempt
 * is cut off after ATTEMPT_TIMEOUT_MS (or the remaining deadline).
 *
 * A failed endpoint is put on cooldown in the shared `cooldowns` for exactly
 * the wait the server asked for — Retry-After, else RateLimit-Reset /
 * X-RateLimit-Reset, else DEFAULT_WAIT_MS. A request starts at the first
 * endpoint (in config order) not on cooldown and, after a failure, moves to
 * the next one in rotation immediately; it sleeps only while every endpoint
 * is on cooldown, until the earliest one is free plus up to
 * WAKE_JITTER_MAX_MS of jitter, then re-checks the shared cooldowns before
 * calling. If a sleep would reach the deadline, the last error is rethrown
 * instead. Other errors and caller
 * aborts propagate unchanged; an attempt timeout surfaces as
 * RpcAttemptTimeoutError.
 *
 * Retries every method, so it must only back read-only clients: a retried
 * sendTransaction could land twice.
 */
export function createResilientRpcTransport(
  endpoints: NonEmptyArray<ResilientRpcEndpoint>,
  cooldowns: RpcEndpointCooldowns,
  deps: ResilientTransportDeps,
): RpcTransport {
  const endpointAt = (index: number): ResilientRpcEndpoint => {
    const endpoint = endpoints[index];
    assert(endpoint, `Missing RPC endpoint at index ${index}`);
    return endpoint;
  };
  const blockedUntilSnapshot = (): number[] =>
    endpoints.map(({ key }) => cooldowns.getBlockedUntil(key));
  // Sleeping only happens when every endpoint is on cooldown; jitter spreads
  // out concurrent waiters on the same expiry.
  const sleepBeforeMs = (index: number, nowMs: number): number => {
    const remainingMs =
      cooldowns.getBlockedUntil(endpointAt(index).key) - nowMs;
    if (remainingMs <= 0) return 0;
    return remainingMs + Math.round(deps.random() * WAKE_JITTER_MAX_MS);
  };

  return async function resilientRpcTransport<TResponse>(
    config: Parameters<RpcTransport>[0],
  ): Promise<RpcResponse<TResponse>> {
    const { payload, signal } = config;
    const method = isJsonRpcPayload(payload) ? payload.method : undefined;
    const startMs = deps.now();
    const deadlineMs = startMs + DEADLINE_MS;

    /**
     * Picks the next endpoint in rotation after `afterIndex`. While every
     * endpoint is on cooldown it sleeps and then re-reads the shared cooldowns,
     * since another request may have extended one meanwhile. Calls
     * `onDeadline` (which throws) when a required sleep would reach the
     * deadline.
     */
    const awaitFreeEndpoint = async (
      afterIndex: number,
      onDeadline: (urlIndex: number, sleepMs: number) => never,
    ): Promise<number> => {
      for (;;) {
        const nowMs = deps.now();
        const urlIndex = selectNextUrlIndex(
          blockedUntilSnapshot(),
          afterIndex,
          nowMs,
        );
        const sleepMs = sleepBeforeMs(urlIndex, nowMs);
        if (sleepMs === 0) return urlIndex;
        if (nowMs + sleepMs >= deadlineMs) onDeadline(urlIndex, sleepMs);
        deps.logger.warn(
          { method, urlIndex, sleepMs },
          'Every RPC endpoint is on cooldown; waiting',
        );
        await deps.sleep(sleepMs, signal);
      }
    };

    signal?.throwIfAborted();
    let urlIndex = await awaitFreeEndpoint(
      endpoints.length - 1,
      (blockedIndex, sleepMs) => {
        deps.logger.warn(
          { method, urlIndex: blockedIndex, sleepMs },
          'RPC request not attempted; every endpoint is on cooldown past the deadline',
        );
        throw new Error(
          `Every RPC endpoint is on cooldown for at least ${sleepMs}ms, past the ${DEADLINE_MS}ms request deadline`,
        );
      },
    );

    let lastError: unknown;
    for (let attempt = 1; ; attempt++) {
      signal?.throwIfAborted();
      const endpoint = endpointAt(urlIndex);
      const attemptTimeoutMs = Math.min(
        ATTEMPT_TIMEOUT_MS,
        deadlineMs - deps.now(),
      );
      if (attemptTimeoutMs <= 0) {
        deps.logger.warn(
          { method, urlIndex, attempt },
          'RPC request failed; deadline exceeded',
        );
        throw attempt === 1
          ? new Error(`RPC request deadline of ${DEADLINE_MS}ms exceeded`)
          : lastError;
      }

      const { signal: attemptSignal, dispose } = deps.createTimeoutSignal(
        attemptTimeoutMs,
        signal,
      );
      let caught: unknown;
      let timedOut: boolean;
      try {
        return await endpoint.transport<TResponse>({
          payload,
          signal: attemptSignal,
        });
      } catch (error: unknown) {
        caught = error;
        timedOut = attemptSignal.aborted;
      } finally {
        dispose();
      }

      if (signal?.aborted) throw caught;

      const failedAtMs = deps.now();
      const failure = timedOut
        ? attemptTimeoutFailure(attemptTimeoutMs)
        : classifyRetryableFailure(caught, failedAtMs);
      if (!failure) throw caught;

      lastError = timedOut
        ? new RpcAttemptTimeoutError(attemptTimeoutMs, { cause: caught })
        : caught;
      cooldowns.block(endpoint.key, failedAtMs + failure.waitMs);

      if (attempt >= MAX_ATTEMPTS) {
        deps.logger.warn(
          {
            method,
            urlIndex,
            attempt,
            waitMs: failure.waitMs,
            waitSource: failure.waitSource,
            failure: failure.logContext,
          },
          'RPC request failed; retry attempts exhausted',
        );
        throw lastError;
      }

      const nextUrlIndex = selectNextUrlIndex(
        blockedUntilSnapshot(),
        urlIndex,
        failedAtMs,
      );
      const sleepMs = sleepBeforeMs(nextUrlIndex, failedAtMs);

      if (failedAtMs + sleepMs >= deadlineMs) {
        deps.logger.warn(
          {
            method,
            urlIndex,
            nextUrlIndex,
            attempt,
            waitMs: failure.waitMs,
            waitSource: failure.waitSource,
            sleepMs,
            failure: failure.logContext,
          },
          'RPC request failed; deadline exceeded',
        );
        throw lastError;
      }

      deps.logger.warn(
        {
          method,
          urlIndex,
          nextUrlIndex,
          attempt,
          waitMs: failure.waitMs,
          waitSource: failure.waitSource,
          sleepMs,
          failure: failure.logContext,
        },
        'RPC request failed; retrying',
      );
      if (sleepMs === 0) {
        urlIndex = nextUrlIndex;
        continue;
      }
      await deps.sleep(sleepMs, signal);
      const failedIndex = urlIndex;
      urlIndex = await awaitFreeEndpoint(
        failedIndex,
        (blockedIndex, nextSleepMs) => {
          deps.logger.warn(
            {
              method,
              urlIndex: failedIndex,
              nextUrlIndex: blockedIndex,
              attempt,
              sleepMs: nextSleepMs,
            },
            'RPC request failed; deadline exceeded',
          );
          throw lastError;
        },
      );
    }
  };
}
