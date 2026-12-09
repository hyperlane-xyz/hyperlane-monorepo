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
 * Upper bound on how long a failure keeps an endpoint on cooldown in the
 * shared store, so a huge (but representable) wait header can't block a URL
 * for the store's lifetime: the URL becomes eligible again at most a minute
 * after the failure (it may still go unused while another URL answers).
 * The request that received the header never waits it out on that URL: a
 * cooldown of this length plus MIN_ATTEMPT_BUDGET_MS ends past its deadline
 * (failedAt >= start), so it moves to another endpoint that can be tried, or
 * fails if there is none.
 */
const MAX_STORED_COOLDOWN_MS = 60_000;
/**
 * Least time an attempt must have before the deadline for it to be worth
 * sending. A sleep that would leave less than this fails the request instead,
 * so a request never wakes into a sliver of budget, times itself out, and
 * puts a healthy endpoint on cooldown.
 */
const MIN_ATTEMPT_BUDGET_MS = 5_000;
/**
 * Reset header values at or above this are Unix epoch seconds (2001-09-09
 * onwards); smaller values are delta-seconds. No real delta is ~31 years.
 */
const EPOCH_SECONDS_THRESHOLD = 1_000_000_000;

/**
 * Statuses meaning this endpoint rejected our credentials (e.g. an expired API
 * key on a backup URL). The endpoint is skipped for the rest of the request so
 * a healthy later URL is still tried; other requests may still use it.
 */
const ENDPOINT_AUTH_FAILURE_STATUSES: ReadonlySet<number> = new Set([401, 403]);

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
// The three RFC 9110 HTTP-date forms, all UTC. The leading day name is not
// checked against the date.
// IMF-fixdate, e.g. `Sun, 06 Nov 1994 08:49:37 GMT`.
const IMF_FIXDATE_PATTERN =
  /^[A-Za-z]{3}, (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
// RFC 850, e.g. `Sunday, 06-Nov-94 08:49:37 GMT` (two-digit year).
const RFC_850_PATTERN =
  /^[A-Za-z]{6,9}, (\d{2})-([A-Za-z]{3})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
// asctime, e.g. `Sun Nov  6 08:49:37 1994`.
const ASCTIME_PATTERN =
  /^[A-Za-z]{3} ([A-Za-z]{3}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;
/** RFC 9110 §5.6.7: an RFC 850 year more than this far ahead is a past year. */
const RFC_850_MAX_YEARS_AHEAD = 50;
const MONTH_ABBREVIATIONS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;
const RESET_HEADERS = ['ratelimit-reset', 'x-ratelimit-reset'] as const;
/**
 * Rate-limit headers are logged only under well-known names: an optional
 * `x-` prefix, then `ratelimit-`, an optional known dimension (`rps`,
 * `method`, `conn`) and `limit` / `remaining` / `reset` / `used`, e.g.
 * `ratelimit-reset` or `x-ratelimit-rps-remaining`. Any other name may embed
 * an identifier (tenant, key) and never reaches logs.
 */
const LOGGABLE_RATE_LIMIT_HEADER_PATTERN =
  /^(x-)?ratelimit-(?:(?:rps|method|conn)-)?(limit|remaining|reset|used)$/;
/**
 * Rate-limit header values are logged only when they are numbers or
 * `unlimited` (e.g. `250`, `-8626`, `0.5`, `unlimited`), so upstream values
 * that could carry URLs, API keys or other text never reach logs.
 */
const LOGGABLE_HEADER_VALUE_PATTERN = /^(-?\d{1,15}(\.\d{1,6})?|unlimited)$/i;

const WaitSource = {
  RetryAfter: 'retry-after',
  RateLimitReset: 'ratelimit-reset',
  Default: 'default',
} as const;

type WaitSource = (typeof WaitSource)[keyof typeof WaitSource];

export interface ResilientRpcEndpoint {
  /** Cooldown key (the endpoint URL). Kept in memory only, never logged. */
  key: string;
  /**
   * The URL's host, including a non-default port. The only part of the URL
   * that may be logged: path, query and userinfo can carry API keys.
   */
  host: string;
  transport: RpcTransport;
}

export interface ResilientTransportDeps {
  logger: Logger;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  /**
   * Monotonic clock in ms. Drives deadlines, attempt timing and cooldowns so a
   * wall-clock jump can't stretch or shrink them.
   */
  now: () => number;
  /**
   * Wall-clock time in ms since the Unix epoch. Used only to turn absolute
   * HTTP-date / epoch-seconds wait headers into a delay.
   */
  wallNow: () => number;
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
 * Per-endpoint cooldowns (blocked-until timestamps on the transport's
 * monotonic clock, in ms) shared by every request of every client given the
 * same instance. Cooldowns only ever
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

/** A wait is usable only as a finite, non-negative safe integer of ms. */
function asUsableWaitMs(ms: number): number | undefined {
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

interface HttpDateFields {
  year: number;
  month: string;
  day: number;
  hours: number;
  minutes: number;
  seconds: number;
}

/**
 * UTC ms for the given calendar fields, or undefined if any field is out of
 * range. Date.UTC rolls such fields over (Feb 30 → Mar 2, hour 99 → days
 * later); that is a malformed date, not a different valid one.
 */
function utcMsFromFields(fields: HttpDateFields): number | undefined {
  const monthIndex = MONTH_ABBREVIATIONS.findIndex(
    (name) => name === fields.month,
  );
  if (monthIndex < 0) return undefined;
  const ms = Date.UTC(
    fields.year,
    monthIndex,
    fields.day,
    fields.hours,
    fields.minutes,
    fields.seconds,
  );
  const date = new Date(ms);
  const roundTrips =
    date.getUTCFullYear() === fields.year &&
    date.getUTCMonth() === monthIndex &&
    date.getUTCDate() === fields.day &&
    date.getUTCHours() === fields.hours &&
    date.getUTCMinutes() === fields.minutes &&
    date.getUTCSeconds() === fields.seconds;
  return roundTrips ? ms : undefined;
}

/**
 * RFC 9110 §5.6.7: a two-digit RFC 850 year is taken in the current century
 * unless that puts it more than RFC_850_MAX_YEARS_AHEAD years in the future,
 * in which case it is the most recent past year with the same last two digits.
 */
function expandRfc850Year(twoDigitYear: number, wallNowMs: number): number {
  const currentYear = new Date(wallNowMs).getUTCFullYear();
  const year = currentYear - (currentYear % 100) + twoDigitYear;
  return year > currentYear + RFC_850_MAX_YEARS_AHEAD ? year - 100 : year;
}

/**
 * Parses an HTTP-date (IMF-fixdate, RFC 850 or asctime) as UTC without
 * Date.parse, which reads zone-less asctime in the host's local time and rolls
 * invalid calendar dates over. Returns undefined for anything else.
 */
function parseHttpDateMs(value: string, wallNowMs: number): number | undefined {
  const imf = IMF_FIXDATE_PATTERN.exec(value);
  if (imf !== null) {
    const [, day, month, year, hours, minutes, seconds] = imf;
    assert(
      day && month && year && hours && minutes && seconds,
      'IMF-fixdate pattern must capture every date field',
    );
    return utcMsFromFields({
      year: Number(year),
      month,
      day: Number(day),
      hours: Number(hours),
      minutes: Number(minutes),
      seconds: Number(seconds),
    });
  }
  const rfc850 = RFC_850_PATTERN.exec(value);
  if (rfc850 !== null) {
    const [, day, month, year, hours, minutes, seconds] = rfc850;
    assert(
      day && month && year && hours && minutes && seconds,
      'RFC 850 date pattern must capture every date field',
    );
    return utcMsFromFields({
      year: expandRfc850Year(Number(year), wallNowMs),
      month,
      day: Number(day),
      hours: Number(hours),
      minutes: Number(minutes),
      seconds: Number(seconds),
    });
  }
  const asctime = ASCTIME_PATTERN.exec(value);
  if (asctime !== null) {
    const [, month, day, hours, minutes, seconds, year] = asctime;
    assert(
      month && day && hours && minutes && seconds && year,
      'asctime pattern must capture every date field',
    );
    return utcMsFromFields({
      year: Number(year),
      month,
      day: Number(day.trim()),
      hours: Number(hours),
      minutes: Number(minutes),
      seconds: Number(seconds),
    });
  }
  return undefined;
}

/**
 * Parses a Retry-After value into ms. Delta-seconds (fractions allowed) are
 * rounded up; 0 is honored. An HTTP-date (IMF-fixdate, RFC 850 or asctime,
 * all read as UTC, with invalid calendar fields rejected) is used only when it
 * lies in the
 * future of `wallNowMs` — a past or present date (e.g. clock skew) is
 * unusable, as is any other value or a wait too large to represent, so the
 * caller falls through to the next wait source.
 */
function parseRetryAfterMs(
  value: string | null,
  wallNowMs: number,
): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (DELTA_SECONDS_PATTERN.test(trimmed)) {
    return asUsableWaitMs(Math.ceil(Number(trimmed) * 1000));
  }
  const dateMs = parseHttpDateMs(trimmed, wallNowMs);
  if (dateMs === undefined || dateMs <= wallNowMs) return undefined;
  return asUsableWaitMs(dateMs - wallNowMs);
}

/**
 * Parses a RateLimit-Reset / X-RateLimit-Reset value into ms: integer
 * delta-seconds per the IETF RateLimit header draft, or Unix epoch seconds
 * when at or above EPOCH_SECONDS_THRESHOLD. An epoch at or before `wallNowMs`
 * (e.g. clock skew), or a value too large to represent, is unusable, so the
 * caller falls through to the next source.
 */
function parseResetMs(
  value: string | null,
  wallNowMs: number,
): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const ms = asUsableWaitMs(Number(trimmed) * 1000);
  if (ms === undefined) return undefined;
  if (ms < EPOCH_SECONDS_THRESHOLD * 1000) return ms;
  if (ms <= wallNowMs) return undefined;
  return asUsableWaitMs(ms - wallNowMs);
}

function resolveWait(
  headers: Headers | undefined,
  wallNowMs: number,
): { waitMs: number; waitSource: WaitSource } {
  const retryAfterMs = parseRetryAfterMs(
    headers?.get(RETRY_AFTER_HEADER) ?? null,
    wallNowMs,
  );
  if (retryAfterMs !== undefined) {
    return { waitMs: retryAfterMs, waitSource: WaitSource.RetryAfter };
  }
  for (const header of RESET_HEADERS) {
    const resetMs = parseResetMs(headers?.get(header) ?? null, wallNowMs);
    if (resetMs !== undefined) {
      return { waitMs: resetMs, waitSource: WaitSource.RateLimitReset };
    }
  }
  return { waitMs: DEFAULT_WAIT_MS, waitSource: WaitSource.Default };
}

function getRateLimitHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    if (
      LOGGABLE_RATE_LIMIT_HEADER_PATTERN.test(key) &&
      LOGGABLE_HEADER_VALUE_PATTERN.test(value)
    ) {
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
  wallNowMs: number,
): RetryableFailure | null {
  if (isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    const { statusCode, headers } = error.context;
    if (!RETRYABLE_HTTP_STATUSES.has(statusCode)) return null;
    const { waitMs, waitSource } = resolveWait(headers, wallNowMs);
    return {
      waitMs,
      waitSource,
      // The raw Retry-After is not logged; the parsed wait is.
      logContext: {
        statusCode,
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
    const { waitMs, waitSource } = resolveWait(undefined, wallNowMs);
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

function endpointAuthFailureStatus(error: unknown): number | undefined {
  if (!isSolanaError(error, SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR)) {
    return undefined;
  }
  const { statusCode } = error.context;
  return ENDPOINT_AUTH_FAILURE_STATUSES.has(statusCode)
    ? statusCode
    : undefined;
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
 * A failed endpoint is put on cooldown in the shared `cooldowns` for the wait
 * the server asked for — Retry-After, else RateLimit-Reset /
 * X-RateLimit-Reset, else DEFAULT_WAIT_MS — capped at MAX_STORED_COOLDOWN_MS. A request starts at the first
 * endpoint (in config order) not on cooldown and, after a failure, moves to
 * the next one in rotation immediately; it sleeps only while every endpoint
 * is on cooldown, until the earliest one is free plus up to
 * WAKE_JITTER_MAX_MS of jitter. Right before each dispatch it re-checks the
 * shared cooldowns and reselects (without using up an attempt) if another
 * request put the chosen endpoint on cooldown meanwhile. If a sleep would
 * leave less than MIN_ATTEMPT_BUDGET_MS before the deadline, the request fails
 * instead (rethrowing the last error, if any); an attempt the deadline cut
 * short that times out doesn't put its endpoint on cooldown. Waits that are not
 * representable (non-finite or beyond safe integers) are ignored in favour of
 * the next wait source. Deadlines and cooldowns run on the monotonic
 * `deps.now`; wall time is used only to interpret absolute wait headers.
 * An HTTP 401/403 skips that endpoint for the rest of the request without a
 * cooldown, moving on to the next one; if none is left, it is rethrown
 * unchanged. Other errors propagate unchanged, a caller abort rejects with the caller's
 * reason, and an attempt timeout surfaces as RpcAttemptTimeoutError. Logs
 * identify an endpoint by its position and host, never by its full URL.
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
  const hostAt = (index: number): string => endpointAt(index).host;
  // Endpoints excluded for the current request read as blocked forever, so
  // selection never returns one while any other endpoint remains.
  const blockedUntilSnapshot = (excluded: ReadonlySet<number>): number[] =>
    endpoints.map(({ key }, index) =>
      excluded.has(index)
        ? Number.POSITIVE_INFINITY
        : cooldowns.getBlockedUntil(key),
    );
  // Sleeping only happens when every endpoint is on cooldown; jitter spreads
  // out concurrent waiters on the same expiry.
  const isOnCooldown = (index: number, nowMs: number): boolean =>
    cooldowns.getBlockedUntil(endpointAt(index).key) > nowMs;
  const sleepBeforeMs = (index: number, nowMs: number): number => {
    const remainingMs = Math.ceil(
      cooldowns.getBlockedUntil(endpointAt(index).key) - nowMs,
    );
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
    // Endpoints that rejected our credentials during this request.
    const excluded = new Set<number>();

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
        // A caller abort that lands as a sleep fulfils wins over any deadline
        // error from the re-read cooldowns.
        signal?.throwIfAborted();
        const nowMs = deps.now();
        const urlIndex = selectNextUrlIndex(
          blockedUntilSnapshot(excluded),
          afterIndex,
          nowMs,
        );
        const sleepMs = sleepBeforeMs(urlIndex, nowMs);
        if (sleepMs === 0) return urlIndex;
        if (nowMs + sleepMs + MIN_ATTEMPT_BUDGET_MS > deadlineMs) {
          onDeadline(urlIndex, sleepMs);
        }
        deps.logger.warn(
          { method, urlIndex, host: hostAt(urlIndex), sleepMs },
          'Every RPC endpoint is on cooldown; waiting',
        );
        await deps.sleep(sleepMs, signal);
      }
    };

    let lastError: unknown;
    // Before any attempt has failed there is no last error to rethrow.
    const failBeforeFirstAttempt = (
      blockedIndex: number,
      sleepMs: number,
    ): never => {
      deps.logger.warn(
        {
          method,
          urlIndex: blockedIndex,
          host: hostAt(blockedIndex),
          sleepMs,
        },
        'RPC request not attempted; every endpoint is on cooldown too close to the deadline',
      );
      throw new Error(
        `Every RPC endpoint is on cooldown for at least ${sleepMs}ms, leaving under ${MIN_ATTEMPT_BUDGET_MS}ms of the ${DEADLINE_MS}ms request deadline`,
      );
    };

    // A caller abort that lands while a selection is rejecting wins over the
    // selection's deadline error.
    const selectFreeEndpoint = async (
      afterIndex: number,
      onDeadline: (urlIndex: number, sleepMs: number) => never,
    ): Promise<number> => {
      try {
        return await awaitFreeEndpoint(afterIndex, onDeadline);
      } catch (error: unknown) {
        signal?.throwIfAborted();
        throw error;
      }
    };

    signal?.throwIfAborted();
    let urlIndex = await selectFreeEndpoint(
      endpoints.length - 1,
      failBeforeFirstAttempt,
    );

    for (let attempt = 1; ; attempt++) {
      // Another request may have put the selected endpoint on cooldown since it
      // was chosen; re-check synchronously right before dispatch and reselect
      // without consuming an attempt.
      for (;;) {
        signal?.throwIfAborted();
        if (!isOnCooldown(urlIndex, deps.now())) break;
        const blockedIndex = urlIndex;
        urlIndex = await selectFreeEndpoint(
          blockedIndex,
          attempt === 1
            ? failBeforeFirstAttempt
            : (nextIndex, sleepMs) => {
                deps.logger.warn(
                  {
                    method,
                    urlIndex: blockedIndex,
                    host: hostAt(blockedIndex),
                    nextUrlIndex: nextIndex,
                    nextHost: hostAt(nextIndex),
                    attempt,
                    sleepMs,
                  },
                  'RPC request failed; deadline exceeded',
                );
                throw lastError;
              },
        );
      }
      const endpoint = endpointAt(urlIndex);
      const remainingMs = deadlineMs - deps.now();
      if (remainingMs < MIN_ATTEMPT_BUDGET_MS) {
        deps.logger.warn(
          { method, urlIndex, host: hostAt(urlIndex), attempt, remainingMs },
          'RPC request failed; deadline exceeded',
        );
        throw attempt === 1
          ? new Error(`RPC request deadline of ${DEADLINE_MS}ms exceeded`)
          : lastError;
      }
      const attemptTimeoutMs = Math.min(ATTEMPT_TIMEOUT_MS, remainingMs);

      const { signal: attemptSignal, dispose } = deps.createTimeoutSignal(
        attemptTimeoutMs,
        signal,
      );
      let result: { response: RpcResponse<TResponse> } | undefined;
      let caught: unknown;
      let timedOut = false;
      try {
        result = {
          response: await endpoint.transport<TResponse>({
            payload,
            signal: attemptSignal,
          }),
        };
      } catch (error: unknown) {
        caught = error;
        timedOut = attemptSignal.aborted;
      } finally {
        dispose();
      }

      // A caller abort wins over both a result and a failure that landed first.
      signal?.throwIfAborted();
      if (result) return result.response;

      const authFailureStatus = timedOut
        ? undefined
        : endpointAuthFailureStatus(caught);
      if (authFailureStatus !== undefined) {
        excluded.add(urlIndex);
        lastError = caught;
        deps.logger.warn(
          {
            method,
            urlIndex,
            host: hostAt(urlIndex),
            statusCode: authFailureStatus,
            attempt,
          },
          'RPC endpoint rejected the request credentials; skipping it for the rest of this request',
        );
        if (excluded.size === endpoints.length || attempt >= MAX_ATTEMPTS) {
          throw caught;
        }
        const failedIndex = urlIndex;
        urlIndex = await selectFreeEndpoint(
          failedIndex,
          (nextIndex, sleepMs) => {
            deps.logger.warn(
              {
                method,
                urlIndex: failedIndex,
                host: hostAt(failedIndex),
                nextUrlIndex: nextIndex,
                nextHost: hostAt(nextIndex),
                attempt,
                sleepMs,
              },
              'RPC request failed; deadline exceeded',
            );
            throw caught;
          },
        );
        continue;
      }

      const failedAtMs = deps.now();
      const failure = timedOut
        ? attemptTimeoutFailure(attemptTimeoutMs)
        : classifyRetryableFailure(caught, deps.wallNow());
      if (!failure) throw caught;

      lastError = timedOut
        ? new RpcAttemptTimeoutError(attemptTimeoutMs, { cause: caught })
        : caught;
      // A timeout on an attempt the deadline cut short says nothing about the
      // endpoint's health, so it doesn't put the endpoint on cooldown.
      const truncatedTimeout =
        timedOut && attemptTimeoutMs < ATTEMPT_TIMEOUT_MS;
      const cooldownMs = truncatedTimeout
        ? 0
        : Math.min(failure.waitMs, MAX_STORED_COOLDOWN_MS);
      if (cooldownMs > 0) {
        cooldowns.block(endpoint.key, failedAtMs + cooldownMs);
      }

      if (attempt >= MAX_ATTEMPTS) {
        deps.logger.warn(
          {
            method,
            urlIndex,
            host: hostAt(urlIndex),
            attempt,
            waitMs: failure.waitMs,
            cooldownMs,
            waitSource: failure.waitSource,
            failure: failure.logContext,
          },
          'RPC request failed; retry attempts exhausted',
        );
        throw lastError;
      }

      const nextUrlIndex = selectNextUrlIndex(
        blockedUntilSnapshot(excluded),
        urlIndex,
        failedAtMs,
      );
      const sleepMs = sleepBeforeMs(nextUrlIndex, failedAtMs);

      if (failedAtMs + sleepMs + MIN_ATTEMPT_BUDGET_MS > deadlineMs) {
        deps.logger.warn(
          {
            method,
            urlIndex,
            host: hostAt(urlIndex),
            nextUrlIndex,
            nextHost: hostAt(nextUrlIndex),
            attempt,
            waitMs: failure.waitMs,
            cooldownMs,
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
          host: hostAt(urlIndex),
          nextUrlIndex,
          nextHost: hostAt(nextUrlIndex),
          attempt,
          waitMs: failure.waitMs,
          cooldownMs,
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
      urlIndex = await selectFreeEndpoint(
        failedIndex,
        (blockedIndex, nextSleepMs) => {
          deps.logger.warn(
            {
              method,
              urlIndex: failedIndex,
              host: hostAt(failedIndex),
              nextUrlIndex: blockedIndex,
              nextHost: hostAt(blockedIndex),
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
