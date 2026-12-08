import { expect } from 'chai';
import { afterEach, describe, it } from 'mocha';
import sinon from 'sinon';

import {
  SOLANA_ERROR__JSON_RPC__INVALID_PARAMS,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SolanaError,
} from '@solana/errors';
import { type RpcResponse, type RpcTransport, address } from '@solana/kit';

import {
  type NonEmptyArray,
  assert,
  rootLogger,
  sleepWithSignal,
} from '@hyperlane-xyz/utils';

import {
  type ResilientRpcEndpoint,
  RpcAttemptTimeoutError,
  RpcEndpointCooldowns,
  createResilientRpcTransport,
  selectNextUrlIndex,
} from './rpc-failover.js';
import { createResilientRpc } from './rpc.js';

const PAYLOAD = {
  jsonrpc: '2.0',
  id: '1',
  method: 'getAccountInfo',
  params: [],
} as const;

const SECRET_HOST = 'secret-rpc.example';

interface ErrorStep {
  error: unknown;
  beforeThrow?: () => void;
  elapseMs?: number;
}

interface ResultStep {
  result: string;
  /** Held until resolved, to interleave concurrent requests. */
  gate?: Promise<void>;
  beforeResolve?: () => void;
}

/** Never responds; the attempt's timeout fires (advancing the clock). */
interface HangStep {
  hang: true;
}

type Step = ErrorStep | ResultStep | HangStep;

function httpError(
  statusCode: number,
  headers: Record<string, string> = {},
): SolanaError<typeof SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR> {
  return new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    headers: new Headers(headers),
    message: '',
    statusCode,
  });
}

function networkError(message: string): TypeError {
  return new TypeError(message, {
    cause: {
      code: 'ECONNRESET',
      message: `read ECONNRESET https://${SECRET_HOST}/api-key`,
    },
  });
}

function connectionError(): TypeError {
  return networkError('fetch failed');
}

const endpointKey = (urlIndex: number) => `url-${urlIndex}`;
const endpointHost = (urlIndex: number) => `rpc-${urlIndex}.example`;

/** Counts events and lets a test await a count without polling. */
function createCounter() {
  let count = 0;
  const waiters: { target: number; resolve: () => void }[] = [];
  return {
    increment(): void {
      count++;
      for (const waiter of waiters.filter(({ target }) => target <= count)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    },
    reached(target: number): Promise<void> {
      if (count >= target) return Promise.resolve();
      return new Promise<void>((resolve) => {
        waiters.push({ target, resolve });
      });
    },
  };
}

interface AttemptTimer {
  timeoutMs: number;
  controller: AbortController;
}

interface Harness {
  transport: RpcTransport;
  /** Another client over the same endpoints, clock and cooldown store. */
  newTransport: () => RpcTransport;
  cooldowns: RpcEndpointCooldowns;
  /** Monotonic clock (`deps.now`). */
  clock: { ms: number };
  /** Wall clock (`deps.wallNow`); advances with `clock` unless a test jumps it. */
  wallClock: { ms: number };
  calls: number[];
  callsReached: (count: number) => Promise<void>;
  sleeps: number[];
  attemptTimeouts: number[];
  disposals: { count: number };
  warn: sinon.SinonStub;
}

interface HarnessOptions {
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  wallStartMs?: number;
  random?: () => number;
}

function createHarness(
  stepsPerUrl: NonEmptyArray<Step[]>,
  { sleep, wallStartMs = 0, random = () => 0 }: HarnessOptions = {},
): Harness {
  const calls: number[] = [];
  const callCounter = createCounter();
  const sleeps: number[] = [];
  const timers: AttemptTimer[] = [];
  const disposals = { count: 0 };
  const clock = { ms: 0 };
  const wallClock = { ms: wallStartMs };
  const elapse = (ms: number) => {
    clock.ms += ms;
    wallClock.ms += ms;
  };
  const cooldowns = new RpcEndpointCooldowns();
  const logger = rootLogger.child({ module: 'resilient-rpc-test' });
  const warn = sinon.stub(logger, 'warn');

  const createFake = (urlIndex: number, steps: Step[]): RpcTransport => {
    const queue = [...steps];
    return async <TResponse>({
      signal,
    }: Parameters<RpcTransport>[0]): Promise<RpcResponse<TResponse>> => {
      calls.push(urlIndex);
      callCounter.increment();
      const step = queue.shift();
      assert(step, `No scripted response left for url ${urlIndex}`);
      if ('result' in step) {
        await step.gate;
        step.beforeResolve?.();
        // CAST: test double for a transport that is generic over every RPC
        // response; the tests only ever request a string result.
        return step.result as TResponse;
      }
      if ('hang' in step) {
        const timer = timers.at(-1);
        assert(timer, 'Hanging attempt has no timeout signal');
        elapse(timer.timeoutMs);
        timer.controller.abort();
        assert(signal, 'Hanging attempt has no signal');
        signal.throwIfAborted();
        throw new Error('Attempt signal did not abort');
      }
      step.beforeThrow?.();
      elapse(step.elapseMs ?? 0);
      throw step.error;
    };
  };

  const [firstSteps, ...otherSteps] = stepsPerUrl;
  const endpoints: NonEmptyArray<ResilientRpcEndpoint> = [
    {
      key: endpointKey(0),
      host: endpointHost(0),
      transport: createFake(0, firstSteps),
    },
    ...otherSteps.map((steps, i) => ({
      key: endpointKey(i + 1),
      host: endpointHost(i + 1),
      transport: createFake(i + 1, steps),
    })),
  ];

  const newTransport = () =>
    createResilientRpcTransport(endpoints, cooldowns, {
      logger,
      sleep:
        sleep ??
        (async (ms) => {
          sleeps.push(ms);
          elapse(ms);
        }),
      now: () => clock.ms,
      wallNow: () => wallClock.ms,
      random,
      createTimeoutSignal: (timeoutMs, parent) => {
        const controller = new AbortController();
        timers.push({ timeoutMs, controller });
        const onParentAbort = () => controller.abort(parent?.reason);
        if (parent?.aborted) controller.abort(parent.reason);
        else parent?.addEventListener('abort', onParentAbort, { once: true });
        return {
          signal: controller.signal,
          dispose: () => {
            disposals.count++;
            parent?.removeEventListener('abort', onParentAbort);
          },
        };
      },
    });

  return {
    transport: newTransport(),
    newTransport,
    cooldowns,
    clock,
    wallClock,
    calls,
    callsReached: (count) => callCounter.reached(count),
    sleeps,
    get attemptTimeouts() {
      return timers.map(({ timeoutMs }) => timeoutMs);
    },
    disposals,
    warn,
  };
}

type Outcome<T> = { value: T } | { error: unknown };

/**
 * Handles `promise` at once, so a rejection that lands while the test awaits
 * something else (ticks, other requests) is an assertion failure, not an
 * unhandled rejection.
 */
function captureOutcome<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
}

async function expectRejection(
  promise: Promise<unknown>,
  expected: unknown,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).to.equal(expected);
    return;
  }
  expect.fail('Expected promise to reject');
}

describe('createResilientRpcTransport', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('tries the next url immediately after a 429 blocks the failed one', async () => {
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '5' }) }],
      [{ result: 'ok' }],
    ]);

    const result = await h.transport<string>({ payload: PAYLOAD });

    expect(result).to.equal('ok');
    expect(h.calls).to.deep.equal([0, 1]);
    expect(h.sleeps).to.deep.equal([]);
    expect(h.warn.callCount).to.equal(1);
    expect(h.warn.firstCall.args[0]).to.deep.equal({
      method: 'getAccountInfo',
      urlIndex: 0,
      host: 'rpc-0.example',
      nextUrlIndex: 1,
      nextHost: 'rpc-1.example',
      attempt: 1,
      waitMs: 5000,
      cooldownMs: 5000,
      waitSource: 'retry-after',
      sleepMs: 0,
      failure: { statusCode: 429, rateLimit: {} },
    });
  });

  interface WaitCase {
    name: string;
    error: () => unknown;
    wallNowMs: number;
    expectedSleepMs: number;
    expectedWaitSource: string;
  }

  const DATE_NOW_MS = Date.parse('2026-11-30T00:00:00.250Z');
  const EPOCH_NOW_MS = 1_795_996_800_000;

  const waitCases: WaitCase[] = [
    {
      name: 'Retry-After delta-seconds',
      error: () => httpError(429, { 'retry-after': '10' }),
      wallNowMs: 0,
      expectedSleepMs: 10_000,
      expectedWaitSource: 'retry-after',
    },
    {
      name: 'Retry-After HTTP-date',
      error: () =>
        httpError(429, { 'retry-after': 'Mon, 30 Nov 2026 00:00:10 GMT' }),
      wallNowMs: DATE_NOW_MS,
      expectedSleepMs: 9_750,
      expectedWaitSource: 'retry-after',
    },
    {
      name: 'Retry-After over RateLimit-Reset',
      error: () =>
        httpError(429, { 'retry-after': '2', 'ratelimit-reset': '9' }),
      wallNowMs: 0,
      expectedSleepMs: 2_000,
      expectedWaitSource: 'retry-after',
    },
    {
      name: 'RateLimit-Reset delta-seconds',
      error: () => httpError(429, { 'ratelimit-reset': '7' }),
      wallNowMs: 0,
      expectedSleepMs: 7_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'X-RateLimit-Reset delta-seconds',
      error: () => httpError(429, { 'x-ratelimit-reset': '3' }),
      wallNowMs: 0,
      expectedSleepMs: 3_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'X-RateLimit-Reset epoch seconds',
      error: () => httpError(429, { 'x-ratelimit-reset': '1795996812' }),
      wallNowMs: EPOCH_NOW_MS,
      expectedSleepMs: 12_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'RateLimit-Reset when Retry-After is unparseable',
      error: () =>
        httpError(429, { 'retry-after': 'soon', 'ratelimit-reset': '4' }),
      wallNowMs: 0,
      expectedSleepMs: 4_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'default for a 429 without wait headers',
      error: () => httpError(429),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for an unparseable reset header',
      error: () => httpError(429, { 'x-ratelimit-reset': 'soon' }),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for HTTP 502',
      error: () => httpError(502),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for HTTP 503',
      error: () => httpError(503),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for HTTP 504',
      error: () => httpError(504),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for a Node fetch network failure',
      error: () => connectionError(),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for a Chrome fetch network failure',
      error: () => new TypeError('Failed to fetch'),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for a Firefox fetch network failure',
      error: () =>
        new TypeError('NetworkError when attempting to fetch resource.'),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for a Safari fetch network failure',
      error: () => new TypeError('Load failed'),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for an undici mid-body connection reset',
      error: () =>
        new TypeError('terminated', {
          cause: { code: 'UND_ERR_SOCKET', message: 'other side closed' },
        }),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'fractional Retry-After rounded up',
      // 1.5001s is 1500.1ms, so only rounding up yields 1501ms.
      error: () => httpError(429, { 'retry-after': '1.5001' }),
      wallNowMs: 0,
      expectedSleepMs: 1_501,
      expectedWaitSource: 'retry-after',
    },
    {
      name: 'sub-second Retry-After',
      error: () => httpError(429, { 'retry-after': '0.5' }),
      wallNowMs: 0,
      expectedSleepMs: 500,
      expectedWaitSource: 'retry-after',
    },
    {
      name: 'fractional Retry-After over a reset header',
      error: () =>
        httpError(429, { 'retry-after': '1.5', 'x-ratelimit-reset': '5' }),
      wallNowMs: 0,
      expectedSleepMs: 1_500,
      expectedWaitSource: 'retry-after',
    },
    {
      name: 'reset header when Retry-After is negative',
      error: () =>
        httpError(429, { 'retry-after': '-5', 'x-ratelimit-reset': '5' }),
      wallNowMs: 0,
      expectedSleepMs: 5_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'default for a garbage Retry-After',
      error: () => httpError(429, { 'retry-after': 'soon' }),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'reset header when the Retry-After HTTP-date is past',
      error: () =>
        httpError(429, {
          'retry-after': 'Sun, 29 Nov 2026 23:59:00 GMT',
          'ratelimit-reset': '6',
        }),
      wallNowMs: DATE_NOW_MS,
      expectedSleepMs: 6_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'default when the Retry-After HTTP-date is past',
      error: () =>
        httpError(429, { 'retry-after': 'Sun, 29 Nov 2026 23:59:00 GMT' }),
      wallNowMs: DATE_NOW_MS,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default when the epoch reset is past',
      error: () => httpError(429, { 'x-ratelimit-reset': '1795996700' }),
      wallNowMs: EPOCH_NOW_MS,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'RFC 850 Retry-After',
      error: () =>
        httpError(429, {
          'retry-after': 'Friday, 06-Nov-26 08:49:37 GMT',
        }),
      wallNowMs: Date.UTC(2026, 10, 6, 8, 49, 27),
      expectedSleepMs: 10_000,
      expectedWaitSource: 'retry-after',
    },
    {
      name: 'default when an RFC 850 year over 50 years ahead is read as past',
      // `99` would be 2099; RFC 9110 makes it 1999, which is in the past.
      error: () =>
        httpError(429, {
          'retry-after': 'Saturday, 06-Nov-99 08:49:37 GMT',
        }),
      wallNowMs: Date.UTC(2026, 10, 6, 8, 49, 27),
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'reset header when an IMF-fixdate Retry-After has day Feb 30',
      error: () =>
        httpError(429, {
          'retry-after': 'Mon, 30 Feb 2026 08:49:37 GMT',
          'ratelimit-reset': '6',
        }),
      wallNowMs: Date.UTC(2026, 1, 1),
      expectedSleepMs: 6_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'reset header when an RFC 850 Retry-After has day Feb 30',
      error: () =>
        httpError(429, {
          'retry-after': 'Monday, 30-Feb-26 08:49:37 GMT',
          'ratelimit-reset': '6',
        }),
      wallNowMs: Date.UTC(2026, 1, 1),
      expectedSleepMs: 6_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'asctime Retry-After read as UTC',
      error: () =>
        httpError(429, { 'retry-after': 'Sun Nov  6 08:49:37 1994' }),
      wallNowMs: Date.UTC(1994, 10, 6, 8, 49, 27),
      expectedSleepMs: 10_000,
      expectedWaitSource: 'retry-after',
    },
    {
      name: 'reset header when an asctime Retry-After has day Feb 30',
      error: () =>
        httpError(429, {
          'retry-after': 'Mon Feb 30 08:49:37 1994',
          'ratelimit-reset': '6',
        }),
      wallNowMs: Date.UTC(1994, 1, 1),
      expectedSleepMs: 6_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'default when an asctime Retry-After has hour 99',
      error: () =>
        httpError(429, { 'retry-after': 'Sun Nov  6 99:49:37 1994' }),
      wallNowMs: Date.UTC(1994, 10, 6),
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for an out-of-range Retry-After',
      error: () => httpError(429, { 'retry-after': '9'.repeat(400) }),
      wallNowMs: 0,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'reset header when Retry-After is out of range',
      error: () =>
        httpError(429, {
          'retry-after': '9'.repeat(400),
          'ratelimit-reset': '7',
        }),
      wallNowMs: 0,
      expectedSleepMs: 7_000,
      expectedWaitSource: 'ratelimit-reset',
    },
    {
      name: 'default for an out-of-range reset header',
      error: () => httpError(429, { 'x-ratelimit-reset': '9'.repeat(400) }),
      wallNowMs: EPOCH_NOW_MS,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
    {
      name: 'default for a reset header beyond safe integer ms',
      error: () => httpError(429, { 'x-ratelimit-reset': '9'.repeat(20) }),
      wallNowMs: EPOCH_NOW_MS,
      expectedSleepMs: 15_000,
      expectedWaitSource: 'default',
    },
  ];

  for (const c of waitCases) {
    it(`waits per ${c.name} when the only url is blocked`, async () => {
      const h = createHarness([[{ error: c.error() }, { result: 'ok' }]], {
        wallStartMs: c.wallNowMs,
      });

      const result = await h.transport<string>({ payload: PAYLOAD });

      expect(result).to.equal('ok');
      expect(h.calls).to.deep.equal([0, 0]);
      expect(h.sleeps).to.deep.equal([c.expectedSleepMs]);
      // Cooldowns live on the monotonic clock, which starts at 0 here.
      expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(
        c.expectedSleepMs,
      );
      expect(h.warn.firstCall.args[0]).to.include({
        waitMs: c.expectedSleepMs,
        waitSource: c.expectedWaitSource,
        sleepMs: c.expectedSleepMs,
      });
    });
  }

  it('retries the only url immediately on Retry-After: 0', async () => {
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '0' }) }, { result: 'ok' }],
    ]);

    const result = await h.transport<string>({ payload: PAYLOAD });

    expect(result).to.equal('ok');
    expect(h.calls).to.deep.equal([0, 0]);
    expect(h.sleeps).to.deep.equal([]);
    expect(h.warn.firstCall.args[0]).to.include({
      waitMs: 0,
      waitSource: 'retry-after',
      sleepMs: 0,
    });
  });

  interface SelectionCase {
    name: string;
    stepsPerUrl: () => NonEmptyArray<Step[]>;
    expectedCalls: readonly number[];
    expectedSleeps: readonly number[];
  }

  const ra = (seconds: string) => httpError(429, { 'retry-after': seconds });

  const selectionCases: SelectionCase[] = [
    {
      name: 'sleeps for the url that unblocks earliest, not the next in rotation',
      stepsPerUrl: () => [
        [{ error: ra('30') }],
        [{ error: ra('5') }, { result: 'ok' }],
        [{ error: ra('20') }],
      ],
      expectedCalls: [0, 1, 2, 1],
      expectedSleeps: [5_000],
    },
    {
      name: 'skips a still-blocked url across the wrap to reach an unblocked one',
      stepsPerUrl: () => [
        [{ error: ra('30') }],
        [{ error: ra('0') }, { result: 'ok' }],
        [{ error: ra('10') }],
      ],
      expectedCalls: [0, 1, 2, 1],
      expectedSleeps: [],
    },
    {
      name: 'breaks an unblock-time tie in rotation order after the failed url',
      stepsPerUrl: () => [
        [{ error: ra('10') }, { error: ra('10') }],
        [{ error: ra('20') }, { result: 'ok' }],
      ],
      expectedCalls: [0, 1, 0, 1],
      expectedSleeps: [10_000, 10_000],
    },
    {
      name: 're-selects the failed url without sleeping when its wait is zero',
      stepsPerUrl: () => [
        [{ error: ra('30') }],
        [{ error: ra('0') }, { result: 'ok' }],
      ],
      expectedCalls: [0, 1, 1],
      expectedSleeps: [],
    },
  ];

  for (const c of selectionCases) {
    it(c.name, async () => {
      const h = createHarness(c.stepsPerUrl());

      const result = await h.transport<string>({ payload: PAYLOAD });

      expect(result).to.equal('ok');
      expect(h.calls).to.deep.equal(c.expectedCalls);
      expect(h.sleeps).to.deep.equal(c.expectedSleeps);
    });
  }

  it('honors a Retry-After longer than any former cap', async () => {
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '45' }) }, { result: 'ok' }],
    ]);

    const result = await h.transport<string>({ payload: PAYLOAD });

    expect(result).to.equal('ok');
    expect(h.calls).to.deep.equal([0, 0]);
    expect(h.sleeps).to.deep.equal([45_000]);
    // The second attempt only gets what is left of the 60s deadline.
    expect(h.attemptTimeouts).to.deep.equal([20_000, 15_000]);
    expect(h.disposals.count).to.equal(2);
  });

  it('fails without sleeping when the required wait reaches the deadline', async () => {
    const error = httpError(429, { 'retry-after': '120' });
    const h = createHarness([[{ error }]]);

    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    expect(h.calls).to.deep.equal([0]);
    expect(h.sleeps).to.deep.equal([]);
    expect(h.warn.lastCall.args[1]).to.equal(
      'RPC request failed; deadline exceeded',
    );
    expect(h.warn.lastCall.args[0]).to.include({
      waitMs: 120_000,
      cooldownMs: 60_000,
      sleepMs: 60_000,
    });
  });

  it('caps a day-long Retry-After cooldown at one minute while still failing fast', async () => {
    const error = httpError(429, { 'retry-after': '86400' });
    const h = createHarness([[{ error, elapseMs: 500 }, { result: 'ok' }]]);

    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    expect(h.calls).to.deep.equal([0]);
    expect(h.sleeps).to.deep.equal([]);
    expect(h.warn.lastCall.args[0]).to.include({
      waitMs: 86_400_000,
      cooldownMs: 60_000,
    });
    // failedAt is 500 on the monotonic clock.
    expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(60_500);

    h.clock.ms = 60_500;
    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('ok');
    expect(h.calls).to.deep.equal([0, 0]);
    expect(h.sleeps).to.deep.equal([]);
  });

  it('fails a request without calling or sleeping when a capped cooldown leaves too little of its deadline', async () => {
    const error = httpError(429, { 'retry-after': '86400' });
    const h = createHarness([[{ error }, { result: 'unused' }]]);
    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    h.clock.ms = 100;
    let caught: unknown;
    try {
      await h.transport({ payload: PAYLOAD });
    } catch (e) {
      caught = e;
    }

    assert(caught instanceof Error, 'Expected an error');
    expect(caught.message).to.equal(
      'Every RPC endpoint is on cooldown for at least 59900ms, leaving under 5000ms of the 60000ms request deadline',
    );
    expect(h.calls).to.deep.equal([0]);
    expect(h.sleeps).to.deep.equal([]);
    expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(60_000);
  });

  it('waits out a capped cooldown when enough of the deadline remains', async () => {
    const error = httpError(429, { 'retry-after': '86400' });
    const h = createHarness([[{ error }, { result: 'ok' }]]);
    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    h.clock.ms = 10_000;
    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('ok');

    expect(h.sleeps).to.deep.equal([50_000]);
    expect(h.calls).to.deep.equal([0, 0]);
    expect(h.attemptTimeouts).to.deep.equal([20_000, 10_000]);
  });

  it('does not put an endpoint on cooldown for a timeout the deadline cut short', async () => {
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '45' }) }, { hang: true }],
    ]);

    let caught: unknown;
    try {
      await h.transport({ payload: PAYLOAD });
    } catch (e) {
      caught = e;
    }

    assert(caught instanceof RpcAttemptTimeoutError, 'Expected a timeout');
    expect(caught.timeoutMs).to.equal(15_000);
    expect(h.attemptTimeouts).to.deep.equal([20_000, 15_000]);
    // Still the cooldown from the 429; the truncated timeout added none.
    expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(45_000);
    expect(h.warn.lastCall.args[0]).to.include({
      waitMs: 15_000,
      cooldownMs: 0,
    });
  });

  it('stores cooldowns under one minute unchanged', async () => {
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '59' }) }],
      [{ result: 'b' }],
    ]);

    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('b');

    expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(59_000);
    expect(h.warn.firstCall.args[0]).to.include({
      waitMs: 59_000,
      cooldownMs: 59_000,
    });
  });

  it('retries a hung attempt on the next url once its timeout fires', async () => {
    const h = createHarness([[{ hang: true }], [{ result: 'ok' }]]);

    const result = await h.transport<string>({ payload: PAYLOAD });

    expect(result).to.equal('ok');
    expect(h.calls).to.deep.equal([0, 1]);
    expect(h.sleeps).to.deep.equal([]);
    expect(h.attemptTimeouts).to.deep.equal([20_000, 20_000]);
    expect(h.disposals.count).to.equal(2);
    expect(h.warn.firstCall.args[0]).to.deep.equal({
      method: 'getAccountInfo',
      urlIndex: 0,
      host: 'rpc-0.example',
      nextUrlIndex: 1,
      nextHost: 'rpc-1.example',
      attempt: 1,
      waitMs: 15_000,
      cooldownMs: 15_000,
      waitSource: 'default',
      sleepMs: 0,
      failure: { errorName: 'AttemptTimeout', timeoutMs: 20_000 },
    });
    expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(35_000);
  });

  it('surfaces repeated attempt timeouts as RpcAttemptTimeoutError at the deadline', async () => {
    const h = createHarness([[{ hang: true }, { hang: true }]]);

    let caught: unknown;
    try {
      await h.transport({ payload: PAYLOAD });
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof RpcAttemptTimeoutError, 'Expected a timeout');
    expect(caught.timeoutMs).to.equal(20_000);
    expect(h.calls).to.deep.equal([0, 0]);
    expect(h.sleeps).to.deep.equal([15_000]);
    expect(h.attemptTimeouts).to.deep.equal([20_000, 20_000]);
  });

  it('skips a url on cooldown from an earlier request and reuses it once free', async () => {
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '30' }) }, { result: 'a' }],
      [{ result: 'b' }, { result: 'b' }],
    ]);

    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('b');
    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('b');
    expect(h.calls).to.deep.equal([0, 1, 1]);

    h.clock.ms = 30_000;
    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('a');
    expect(h.calls).to.deep.equal([0, 1, 1, 0]);
    expect(h.sleeps).to.deep.equal([]);
  });

  it('shares cooldowns between clients built on the same store', async () => {
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '30' }) }],
      [{ result: 'b' }, { result: 'b' }],
    ]);
    const otherClient = h.newTransport();

    await h.transport<string>({ payload: PAYLOAD });
    expect(await otherClient<string>({ payload: PAYLOAD })).to.equal('b');

    expect(h.calls).to.deep.equal([0, 1, 1]);
  });

  it('waits for the earliest url when every url is on cooldown at request start', async () => {
    const h = createHarness([[{ result: 'unused' }], [{ result: 'b' }]]);
    h.cooldowns.block(endpointKey(0), 10_000);
    h.cooldowns.block(endpointKey(1), 5_000);

    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('b');

    expect(h.calls).to.deep.equal([1]);
    expect(h.sleeps).to.deep.equal([5_000]);
    expect(h.warn.args).to.deep.equal([
      [
        {
          method: 'getAccountInfo',
          urlIndex: 1,
          host: 'rpc-1.example',
          sleepMs: 5_000,
        },
        'Every RPC endpoint is on cooldown; waiting',
      ],
    ]);
  });

  it('fails without calling any url when every cooldown outlasts the deadline', async () => {
    const h = createHarness([[{ result: 'unused' }], [{ result: 'unused' }]]);
    h.cooldowns.block(endpointKey(0), 90_000);
    h.cooldowns.block(endpointKey(1), 70_000);

    let caught: unknown;
    try {
      await h.transport({ payload: PAYLOAD });
    } catch (error) {
      caught = error;
    }

    assert(caught instanceof Error, 'Expected an error');
    expect(caught.message).to.equal(
      'Every RPC endpoint is on cooldown for at least 70000ms, leaving under 5000ms of the 60000ms request deadline',
    );
    expect(h.calls).to.deep.equal([]);
    expect(h.sleeps).to.deep.equal([]);
    expect(h.warn.args).to.deep.equal([
      [
        {
          method: 'getAccountInfo',
          urlIndex: 1,
          host: 'rpc-1.example',
          sleepMs: 70_000,
        },
        'RPC request not attempted; every endpoint is on cooldown too close to the deadline',
      ],
    ]);
  });

  it('rejects with the caller reason when the caller aborts as the start selection fails', async () => {
    const h = createHarness([[{ result: 'unused' }]]);
    h.cooldowns.block(endpointKey(0), 90_000);
    const controller = new AbortController();
    const reason = new Error('caller aborted');
    // The deadline callback logs, then throws; the abort lands in between.
    h.warn.callsFake(() => controller.abort(reason));

    await expectRejection(
      h.transport({ payload: PAYLOAD, signal: controller.signal }),
      reason,
    );

    expect(h.calls).to.deep.equal([]);
  });

  it('rejects with the caller reason when the caller aborts as a post-failure reselection fails', async () => {
    const controller = new AbortController();
    const reason = new Error('caller aborted');
    let h: Harness | undefined;
    h = createHarness(
      [
        [
          { error: httpError(429, { 'retry-after': '10' }) },
          { result: 'unused' },
        ],
      ],
      {
        // While this request sleeps, a concurrent failure extends the
        // cooldown past the deadline.
        sleep: async (ms) => {
          assert(h, 'harness not ready');
          h.sleeps.push(ms);
          h.clock.ms += ms;
          h.cooldowns.block(endpointKey(0), 120_000);
        },
      },
    );
    h.warn.callsFake((_fields: unknown, message: unknown) => {
      if (message === 'RPC request failed; deadline exceeded') {
        controller.abort(reason);
      }
    });

    await expectRejection(
      h.transport({ payload: PAYLOAD, signal: controller.signal }),
      reason,
    );

    expect(h.calls).to.deep.equal([0]);
    expect(h.sleeps).to.deep.equal([10_000]);
  });

  it('skips a url that rejects credentials and tries the next one without sleeping', async () => {
    const h = createHarness([
      [{ error: httpError(429) }],
      [{ error: httpError(401) }],
      [{ result: 'c' }],
    ]);

    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('c');

    expect(h.calls).to.deep.equal([0, 1, 2]);
    expect(h.sleeps).to.deep.equal([]);
    expect(h.cooldowns.getBlockedUntil(endpointKey(1))).to.equal(0);
    expect(h.warn.secondCall.args[0]).to.deep.equal({
      method: 'getAccountInfo',
      urlIndex: 1,
      host: 'rpc-1.example',
      statusCode: 401,
      attempt: 2,
    });
  });

  it('rethrows an auth failure on the only url without sleeping or a cooldown', async () => {
    const error = httpError(401);
    const h = createHarness([[{ error }, { result: 'unused' }]]);

    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    expect(h.calls).to.deep.equal([0]);
    expect(h.sleeps).to.deep.equal([]);
    expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(0);
  });

  it('rethrows the last auth failure once every url rejected credentials', async () => {
    const lastAuthError = httpError(403);
    const h = createHarness([
      [{ error: httpError(401) }],
      [{ error: lastAuthError }],
    ]);

    await expectRejection(h.transport({ payload: PAYLOAD }), lastAuthError);

    expect(h.calls).to.deep.equal([0, 1]);
    expect(h.sleeps).to.deep.equal([]);
  });

  it('never reselects a url that rejected credentials within the request', async () => {
    const h = createHarness([
      [{ error: httpError(401) }],
      [{ error: httpError(429, { 'retry-after': '10' }) }, { result: 'b' }],
    ]);

    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('b');

    // url0 is free (no cooldown) but excluded, so only url1's cooldown is
    // waited out.
    expect(h.calls).to.deep.equal([0, 1, 1]);
    expect(h.sleeps).to.deep.equal([10_000]);
  });

  it('lets a later request try a url that rejected credentials earlier', async () => {
    const h = createHarness([
      [{ error: httpError(401) }, { result: 'a' }],
      [{ result: 'b' }],
    ]);

    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('b');
    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('a');

    expect(h.calls).to.deep.equal([0, 1, 0]);
  });

  it('never shortens an existing cooldown with a shorter later wait', async () => {
    let h: Harness | undefined;
    h = createHarness([
      [
        {
          error: httpError(429, { 'retry-after': '5' }),
          // A concurrent request's failure lands first with a longer wait.
          beforeThrow: () => h?.cooldowns.block(endpointKey(0), 30_000),
        },
      ],
      [{ result: 'b' }, { result: 'b' }],
    ]);

    await h.transport<string>({ payload: PAYLOAD });
    h.clock.ms = 10_000;
    await h.transport<string>({ payload: PAYLOAD });

    expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(30_000);
    expect(h.calls).to.deep.equal([0, 1, 1]);
  });

  it('keeps a cooldown when a request in flight before it succeeds', async () => {
    let h: Harness | undefined;
    h = createHarness([
      [
        {
          result: 'a',
          // Another request's failure blocks url0 while this one is in flight.
          beforeResolve: () => h?.cooldowns.block(endpointKey(0), 30_000),
        },
      ],
      [{ result: 'b' }],
    ]);

    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('a');
    expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(30_000);
    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('b');
    expect(h.calls).to.deep.equal([0, 1]);
  });

  it('adds wake jitter when every url is on cooldown', async () => {
    const h = createHarness(
      [[{ error: httpError(429, { 'retry-after': '10' }) }, { result: 'ok' }]],
      { random: () => 0.5 },
    );

    await h.transport<string>({ payload: PAYLOAD });

    expect(h.sleeps).to.deep.equal([10_125]);
    expect(h.warn.firstCall.args[0]).to.include({
      waitMs: 10_000,
      sleepMs: 10_125,
    });
  });

  it('adds wake jitter to the wait at request start', async () => {
    const h = createHarness([[{ result: 'ok' }]], { random: () => 0.5 });
    h.cooldowns.block(endpointKey(0), 5_000);

    await h.transport<string>({ payload: PAYLOAD });

    expect(h.sleeps).to.deep.equal([5_125]);
  });

  it('counts wake jitter against the deadline', async () => {
    const withoutJitter = createHarness(
      [
        [
          { error: httpError(429, { 'retry-after': '54.9' }) },
          { result: 'ok' },
        ],
      ],
      { random: () => 0 },
    );
    expect(
      await withoutJitter.transport<string>({ payload: PAYLOAD }),
    ).to.equal('ok');
    expect(withoutJitter.sleeps).to.deep.equal([54_900]);

    // Jitter of 125ms leaves under 5s of the deadline after the sleep.
    const error = httpError(429, { 'retry-after': '54.9' });
    const withJitter = createHarness([[{ error }, { result: 'unused' }]], {
      random: () => 0.5,
    });
    await expectRejection(withJitter.transport({ payload: PAYLOAD }), error);
    expect(withJitter.sleeps).to.deep.equal([]);
    expect(withJitter.warn.lastCall.args[0]).to.include({ sleepMs: 55_025 });
  });

  it('allows a wait that leaves exactly the minimum attempt budget', async () => {
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '55' }) }, { result: 'ok' }],
    ]);

    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('ok');

    expect(h.sleeps).to.deep.equal([55_000]);
    expect(h.attemptTimeouts).to.deep.equal([20_000, 5_000]);
  });

  it('lets a concurrent request see a cooldown set by an in-flight one', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '30' }) }],
      [{ result: 'a', gate }, { result: 'b' }],
    ]);

    const first = captureOutcome(h.transport<string>({ payload: PAYLOAD }));
    await h.callsReached(2);
    const second = await h.transport<string>({ payload: PAYLOAD });
    release();

    expect(second).to.equal('b');
    expect(await first).to.deep.equal({ value: 'a' });
    expect(h.calls).to.deep.equal([0, 1, 1]);
  });

  it('re-checks shared cooldowns after waking instead of calling a url refreshed meanwhile', async () => {
    const pendingSleeps: { ms: number; wake: () => void }[] = [];
    const sleepCounter = createCounter();
    const h = createHarness(
      [
        [
          { error: httpError(429, { 'retry-after': '10' }) },
          { result: 'ok' },
          { result: 'ok' },
        ],
      ],
      {
        sleep: (ms) =>
          new Promise<void>((resolve) => {
            pendingSleeps.push({ ms, wake: resolve });
            sleepCounter.increment();
          }),
      },
    );
    const settle = (sleepCount: number) => sleepCounter.reached(sleepCount);
    const wake = (index: number) => {
      const pending = pendingSleeps[index];
      assert(pending, `No pending sleep at ${index}`);
      pending.wake();
    };
    h.cooldowns.block(endpointKey(0), 5_000);

    const first = captureOutcome(h.transport<string>({ payload: PAYLOAD }));
    const second = captureOutcome(h.transport<string>({ payload: PAYLOAD }));
    await settle(2);

    // The first waker hits url0 and refreshes its cooldown to 15s.
    h.clock.ms = 5_000;
    wake(0);
    await settle(3);
    // The second waker re-reads the cooldown and sleeps again.
    wake(1);
    await settle(4);

    expect(h.calls).to.deep.equal([0]);
    expect(pendingSleeps.map(({ ms }) => ms)).to.deep.equal([
      5_000, 5_000, 10_000, 10_000,
    ]);

    h.clock.ms = 15_000;
    wake(2);
    wake(3);
    expect(await first).to.deep.equal({ value: 'ok' });
    expect(await second).to.deep.equal({ value: 'ok' });
    expect(h.calls).to.deep.equal([0, 0, 0]);
  });

  it('sleeps until the earliest url unblocks when every url is blocked', async () => {
    const h = createHarness([
      [{ error: httpError(429, { 'retry-after': '10' }) }, { result: 'ok' }],
      [{ error: httpError(429, { 'retry-after': '20' }), elapseMs: 1_000 }],
    ]);

    const result = await h.transport<string>({ payload: PAYLOAD });

    expect(result).to.equal('ok');
    expect(h.calls).to.deep.equal([0, 1, 0]);
    expect(h.sleeps).to.deep.equal([9_000]);
  });

  it('rethrows the last error once attempts are exhausted', async () => {
    const errors = [
      httpError(503),
      httpError(503),
      httpError(503),
      httpError(503),
    ];
    const [e0, e1, e2, e3] = errors;
    const h = createHarness([
      [{ error: e0 }, { error: e2 }],
      [{ error: e1 }, { error: e3 }],
    ]);

    await expectRejection(h.transport({ payload: PAYLOAD }), e3);

    expect(h.calls).to.deep.equal([0, 1, 0, 1]);
    expect(h.sleeps).to.deep.equal([15_000]);
    expect(h.warn.callCount).to.equal(4);
    expect(h.warn.lastCall.args[1]).to.equal(
      'RPC request failed; retry attempts exhausted',
    );
    expect(h.warn.lastCall.args[0]).to.include({
      urlIndex: 1,
      host: 'rpc-1.example',
      attempt: 4,
    });
  });

  interface NonRetryableCase {
    name: string;
    error: () => unknown;
  }

  const nonRetryableCases: NonRetryableCase[] = [
    { name: 'HTTP 400', error: () => httpError(400) },
    { name: 'HTTP 404', error: () => httpError(404) },
    { name: 'HTTP 500', error: () => httpError(500) },
    {
      name: 'JSON-RPC error',
      error: () =>
        new SolanaError(SOLANA_ERROR__JSON_RPC__INVALID_PARAMS, {
          __serverMessage: 'invalid params',
        }),
    },
    { name: 'SyntaxError', error: () => new SyntaxError('Unexpected token') },
    {
      name: 'invalid-URL TypeError',
      error: () => new TypeError('Failed to parse URL from not-a-url'),
    },
    {
      name: 'generic TypeError',
      error: () =>
        new TypeError("Cannot read properties of undefined (reading 'x')"),
    },
    { name: 'generic Error', error: () => new Error('boom') },
  ];

  for (const c of nonRetryableCases) {
    it(`does not retry ${c.name}`, async () => {
      const error = c.error();
      const h = createHarness([[{ error }], [{ result: 'unused' }]]);

      await expectRejection(h.transport({ payload: PAYLOAD }), error);

      expect(h.calls).to.deep.equal([0]);
      expect(h.sleeps).to.deep.equal([]);
      expect(h.warn.callCount).to.equal(0);
    });
  }

  it('rejects with the abort reason without calling any url when already aborted', async () => {
    const h = createHarness([[{ result: 'unused' }]]);
    const controller = new AbortController();
    const reason = new Error('caller aborted');
    controller.abort(reason);

    await expectRejection(
      h.transport({ payload: PAYLOAD, signal: controller.signal }),
      reason,
    );

    expect(h.calls).to.deep.equal([]);
  });

  it('rejects with the abort reason before checking cooldowns when already aborted', async () => {
    const h = createHarness([[{ result: 'unused' }], [{ result: 'unused' }]]);
    h.cooldowns.block(endpointKey(0), 120_000);
    h.cooldowns.block(endpointKey(1), 120_000);
    const controller = new AbortController();
    const reason = new Error('caller aborted');
    controller.abort(reason);

    await expectRejection(
      h.transport({ payload: PAYLOAD, signal: controller.signal }),
      reason,
    );

    expect(h.calls).to.deep.equal([]);
    expect(h.sleeps).to.deep.equal([]);
  });

  it('rejects with the abort reason when aborted while every url is blocked', async () => {
    const controller = new AbortController();
    const reason = new Error('caller aborted');
    const h = createHarness(
      [[{ error: httpError(429) }, { result: 'unused' }]],
      {
        sleep: (ms, signal) => {
          const pending = sleepWithSignal(ms, signal);
          controller.abort(reason);
          return pending;
        },
      },
    );

    await expectRejection(
      h.transport({ payload: PAYLOAD, signal: controller.signal }),
      reason,
    );

    expect(h.calls).to.deep.equal([0]);
  });

  it('rejects with the caller reason when the caller aborts as a retryable failure lands', async () => {
    const controller = new AbortController();
    const reason = new Error('caller aborted');
    const h = createHarness([
      [
        {
          error: httpError(429, { 'retry-after': '1' }),
          beforeThrow: () => controller.abort(reason),
        },
      ],
      [{ result: 'unused' }],
    ]);

    await expectRejection(
      h.transport({ payload: PAYLOAD, signal: controller.signal }),
      reason,
    );

    expect(h.calls).to.deep.equal([0]);
    expect(h.sleeps).to.deep.equal([]);
  });

  it('parses every HTTP-date Retry-After form without Date.parse', async () => {
    const wallStartMs = Date.UTC(1994, 10, 6, 8, 49, 27);
    // Date.parse reads asctime in local time and rolls invalid dates over; a
    // UTC host hides the first, so assert it is never consulted.
    const parse = sinon.spy(Date, 'parse');
    try {
      for (const retryAfter of [
        'Sun, 06 Nov 1994 08:49:37 GMT',
        'Sunday, 06-Nov-94 08:49:37 GMT',
        'Sun Nov  6 08:49:37 1994',
      ]) {
        const h = createHarness(
          [
            [
              { error: httpError(429, { 'retry-after': retryAfter }) },
              { result: 'ok' },
            ],
          ],
          { wallStartMs },
        );
        await h.transport<string>({ payload: PAYLOAD });
        expect(h.sleeps, retryAfter).to.deep.equal([10_000]);
      }
      expect(parse.called).to.equal(false);
    } finally {
      parse.restore();
    }
  });

  it('rejects with the caller reason when the caller aborts as a response lands', async () => {
    const controller = new AbortController();
    const reason = new Error('caller aborted');
    const h = createHarness([
      [{ result: 'ok', beforeResolve: () => controller.abort(reason) }],
    ]);

    await expectRejection(
      h.transport({ payload: PAYLOAD, signal: controller.signal }),
      reason,
    );

    expect(h.calls).to.deep.equal([0]);
    expect(h.disposals.count).to.equal(1);
  });

  it('rejects with the caller reason when the caller aborts as a cooldown sleep fulfils', async () => {
    const controller = new AbortController();
    const reason = new Error('caller aborted');
    let h: Harness | undefined;
    h = createHarness([[{ result: 'unused' }]], {
      // The sleep fulfils, and before the request resumes the caller aborts
      // and a concurrent failure extends the cooldown past the deadline.
      sleep: async (ms) => {
        assert(h, 'harness not ready');
        h.sleeps.push(ms);
        h.clock.ms += ms;
        h.cooldowns.block(endpointKey(0), 120_000);
        controller.abort(reason);
      },
    });
    h.cooldowns.block(endpointKey(0), 10_000);

    await expectRejection(
      h.transport({ payload: PAYLOAD, signal: controller.signal }),
      reason,
    );

    expect(h.calls).to.deep.equal([]);
    expect(h.sleeps).to.deep.equal([10_000]);
  });

  it('reselects without using an attempt when the chosen url is put on cooldown before dispatch', async () => {
    const h = createHarness([
      [{ result: 'unused' }],
      [{ error: httpError(429, { 'retry-after': '0' }) }, { result: 'b' }],
    ]);

    const pending = h.transport<string>({ payload: PAYLOAD });
    // url0 is already selected but not yet dispatched; a concurrent request's
    // failure lands now.
    h.cooldowns.block(endpointKey(0), 30_000);

    expect(await pending).to.equal('b');
    expect(h.calls).to.deep.equal([1, 1]);
    expect(h.warn.firstCall.args[0]).to.include({
      urlIndex: 1,
      host: 'rpc-1.example',
      attempt: 1,
    });
  });

  it('keeps deadlines and cooldowns on the monotonic clock when the wall clock jumps back', async () => {
    const h = createHarness(
      [[{ error: httpError(429, { 'retry-after': '45' }) }, { result: 'ok' }]],
      {
        wallStartMs: EPOCH_NOW_MS,
        sleep: async (ms) => {
          // A regression to wall-clock timing would retry forever here, as
          // each wake moves the wall clock back; fail on a second sleep
          // instead of spinning without yielding to Mocha's timeout.
          if (h.sleeps.length > 0) throw new Error('unexpected second sleep');
          h.sleeps.push(ms);
          h.clock.ms += ms;
          h.wallClock.ms -= 3_600_000;
        },
      },
    );

    expect(await h.transport<string>({ payload: PAYLOAD })).to.equal('ok');

    expect(h.sleeps).to.deep.equal([45_000]);
    expect(h.attemptTimeouts).to.deep.equal([20_000, 15_000]);
    expect(h.cooldowns.getBlockedUntil(endpointKey(0))).to.equal(45_000);
  });

  it('rethrows an error raised after abort unchanged, even if otherwise retryable', async () => {
    const controller = new AbortController();
    const reason = connectionError();
    const h = createHarness([
      [{ error: reason, beforeThrow: () => controller.abort(reason) }],
      [{ result: 'unused' }],
    ]);

    await expectRejection(
      h.transport({ payload: PAYLOAD, signal: controller.signal }),
      reason,
    );

    expect(h.calls).to.deep.equal([0]);
    expect(h.sleeps).to.deep.equal([]);
  });

  it('logs both hosts when a url put on cooldown before a retry dispatch leaves no time', async () => {
    const error = httpError(429, { 'retry-after': '59' });
    const h = createHarness([[{ error }], [{ result: 'unused' }]]);
    // Lands between selecting url1 and dispatching to it.
    h.warn.callsFake((_fields: unknown, message: unknown) => {
      if (message === 'RPC request failed; retrying') {
        h.cooldowns.block(endpointKey(1), 120_000);
      }
    });

    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    expect(h.calls).to.deep.equal([0]);
    expect(h.warn.lastCall.args).to.deep.equal([
      {
        method: 'getAccountInfo',
        urlIndex: 1,
        host: 'rpc-1.example',
        nextUrlIndex: 0,
        nextHost: 'rpc-0.example',
        attempt: 2,
        sleepMs: 59_000,
      },
      'RPC request failed; deadline exceeded',
    ]);
  });

  it('logs the host when too little of the deadline remains for a retry', async () => {
    const error = httpError(503);
    const h = createHarness([[{ error }], [{ result: 'unused' }]]);
    h.warn.callsFake((_fields: unknown, message: unknown) => {
      if (message === 'RPC request failed; retrying') h.clock.ms = 56_000;
    });

    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    expect(h.calls).to.deep.equal([0]);
    expect(h.warn.lastCall.args).to.deep.equal([
      {
        method: 'getAccountInfo',
        urlIndex: 1,
        host: 'rpc-1.example',
        attempt: 2,
        remainingMs: 4_000,
      },
      'RPC request failed; deadline exceeded',
    ]);
  });

  it('logs both hosts when no url is free in time after a credential failure', async () => {
    const error = httpError(401);
    const h = createHarness([[{ error }], [{ result: 'unused' }]]);
    h.cooldowns.block(endpointKey(1), 90_000);

    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    expect(h.calls).to.deep.equal([0]);
    expect(h.warn.lastCall.args).to.deep.equal([
      {
        method: 'getAccountInfo',
        urlIndex: 0,
        host: 'rpc-0.example',
        nextUrlIndex: 1,
        nextHost: 'rpc-1.example',
        attempt: 1,
        sleepMs: 90_000,
      },
      'RPC request failed; deadline exceeded',
    ]);
  });

  it('logs both hosts when the wait for the next url reaches the deadline', async () => {
    const error = httpError(429, { 'retry-after': '120' });
    const h = createHarness([[{ error }], [{ result: 'unused' }]]);
    h.cooldowns.block(endpointKey(1), 58_000);

    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    expect(h.calls).to.deep.equal([0]);
    expect(h.warn.lastCall.args).to.deep.equal([
      {
        method: 'getAccountInfo',
        urlIndex: 0,
        host: 'rpc-0.example',
        nextUrlIndex: 1,
        nextHost: 'rpc-1.example',
        attempt: 1,
        waitMs: 120_000,
        cooldownMs: 60_000,
        waitSource: 'retry-after',
        sleepMs: 58_000,
        failure: { statusCode: 429, rateLimit: {} },
      },
      'RPC request failed; deadline exceeded',
    ]);
  });

  it('logs both hosts when reselecting after a sleep reaches the deadline', async () => {
    const error = httpError(429, { 'retry-after': '10' });
    const h = createHarness([[{ error }], [{ result: 'unused' }]], {
      // A concurrent failure extends url0's cooldown while this request sleeps.
      sleep: async (ms) => {
        h.sleeps.push(ms);
        h.clock.ms += ms;
        h.cooldowns.block(endpointKey(0), 120_000);
      },
    });
    h.cooldowns.block(endpointKey(1), 58_000);

    await expectRejection(h.transport({ payload: PAYLOAD }), error);

    expect(h.calls).to.deep.equal([0]);
    expect(h.sleeps).to.deep.equal([10_000]);
    expect(h.warn.lastCall.args).to.deep.equal([
      {
        method: 'getAccountInfo',
        urlIndex: 0,
        host: 'rpc-0.example',
        nextUrlIndex: 1,
        nextHost: 'rpc-1.example',
        attempt: 1,
        sleepMs: 48_000,
      },
      'RPC request failed; deadline exceeded',
    ]);
  });

  it('logs failure details and wait source without endpoint urls', async () => {
    const h = createHarness([
      [
        { error: connectionError() },
        {
          error: httpError(429, {
            'retry-after': '1',
            'ratelimit-reset': '9',
            'x-ratelimit-remaining': '0',
          }),
        },
        { result: 'ok' },
      ],
    ]);

    await h.transport<string>({ payload: PAYLOAD });

    expect(JSON.stringify(h.warn.args)).to.not.include(SECRET_HOST);
    expect(h.warn.args.map((args) => args[0])).to.deep.equal([
      {
        method: 'getAccountInfo',
        urlIndex: 0,
        host: 'rpc-0.example',
        nextUrlIndex: 0,
        nextHost: 'rpc-0.example',
        attempt: 1,
        waitMs: 15_000,
        cooldownMs: 15_000,
        waitSource: 'default',
        sleepMs: 15_000,
        failure: { errorName: 'TypeError', errorCode: 'ECONNRESET' },
      },
      {
        method: 'getAccountInfo',
        urlIndex: 0,
        host: 'rpc-0.example',
        nextUrlIndex: 0,
        nextHost: 'rpc-0.example',
        attempt: 2,
        waitMs: 1_000,
        cooldownMs: 1_000,
        waitSource: 'retry-after',
        sleepMs: 1_000,
        failure: {
          statusCode: 429,
          rateLimit: {
            'ratelimit-reset': '9',
            'x-ratelimit-remaining': '0',
          },
        },
      },
    ]);
  });

  it('omits raw Retry-After and non-token rate-limit header values from logs', async () => {
    const h = createHarness([
      [
        {
          error: httpError(429, {
            'retry-after': '1',
            'x-ratelimit-remaining': '-8626',
            'x-ratelimit-limit': 'unlimited',
            'x-ratelimit-policy': `https://${SECRET_HOST}/policy`,
            'ratelimit-note': 'x'.repeat(33),
            'x-ratelimit-key': 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
          }),
        },
        { result: 'ok' },
      ],
    ]);

    await h.transport<string>({ payload: PAYLOAD });

    expect(h.warn.firstCall.args[0].failure).to.deep.equal({
      statusCode: 429,
      rateLimit: {
        'x-ratelimit-limit': 'unlimited',
        'x-ratelimit-remaining': '-8626',
      },
    });
    expect(JSON.stringify(h.warn.args)).to.not.include(SECRET_HOST);
  });

  it('logs only rate-limit headers with well-known short names', async () => {
    const h = createHarness([
      [
        {
          error: httpError(429, {
            'retry-after': '1',
            'ratelimit-reset': '1',
            'x-ratelimit-rps-remaining': '10',
            'x-ratelimit-method-limit': '100',
            'x-ratelimit-conn-limit': '50',
            'ratelimit-used': '7',
            'x-ratelimit-tenant-123': '5',
            'x-ratelimit-acmecorp-remaining': '5',
            'x-ratelimit-1234567890-remaining': '5',
            'x-ratelimit-key-abc-remaining': '5',
            'ratelimit-policy': '100',
          }),
        },
        { result: 'ok' },
      ],
    ]);

    await h.transport<string>({ payload: PAYLOAD });

    expect(h.warn.firstCall.args[0].failure).to.deep.equal({
      statusCode: 429,
      rateLimit: {
        'ratelimit-reset': '1',
        'ratelimit-used': '7',
        'x-ratelimit-conn-limit': '50',
        'x-ratelimit-method-limit': '100',
        'x-ratelimit-rps-remaining': '10',
      },
    });
  });
});

describe('selectNextUrlIndex', () => {
  interface Case {
    name: string;
    blockedUntil: readonly number[];
    failedIndex: number;
    nowMs: number;
    expected: number;
  }

  const cases: Case[] = [
    {
      name: 'picks the next unblocked url after the failed one',
      blockedUntil: [0, 500, 0],
      failedIndex: 1,
      nowMs: 100,
      expected: 2,
    },
    {
      name: 'wraps past a blocked url to an unblocked one',
      blockedUntil: [500, 0, 500],
      failedIndex: 2,
      nowMs: 100,
      expected: 1,
    },
    {
      name: 'treats a url blocked until exactly now as unblocked',
      blockedUntil: [500, 100],
      failedIndex: 1,
      nowMs: 100,
      expected: 1,
    },
    {
      name: 'picks the earliest unblock time when every url is blocked',
      blockedUntil: [900, 300, 600],
      failedIndex: 2,
      nowMs: 100,
      expected: 1,
    },
    {
      name: 'breaks a tie in rotation order from a non-zero failed index',
      blockedUntil: [400, 900, 400],
      failedIndex: 1,
      nowMs: 100,
      expected: 2,
    },
  ];

  for (const c of cases) {
    it(c.name, () => {
      expect(
        selectNextUrlIndex(c.blockedUntil, c.failedIndex, c.nowMs),
      ).to.equal(c.expected);
    });
  }
});

describe('createResilientRpc', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('rejects with the caller abort reason when aborted mid-attempt on the real transport', async () => {
    const fetchCalls = createCounter();
    const fetchStub = sinon
      .stub(globalThis, 'fetch')
      .callsFake(async (_input, init) => {
        fetchCalls.increment();
        const signal = init?.signal;
        assert(signal, 'Expected fetch to receive an abort signal');
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        // Real fetch rejects with the signal's reason once it aborts.
        signal.throwIfAborted();
        throw new Error('fetch signal did not abort');
      });
    const rpc = createResilientRpc(
      [`https://${SECRET_HOST}/a`, `https://${SECRET_HOST}/b`],
      new RpcEndpointCooldowns(),
      rootLogger.child({ module: 'resilient-rpc-test' }),
    );
    const controller = new AbortController();
    const reason = new Error('caller aborted');

    const outcome = captureOutcome(
      rpc
        .getBalance(address('4QwSwNriKPrz8DLW4ju5uxC2TN5cksJx6tPUPj7DGLAW'))
        .send({ abortSignal: controller.signal }),
    );
    await fetchCalls.reached(1);
    controller.abort(reason);

    const result = await outcome;
    assert('error' in result, 'Expected the request to reject');
    expect(result.error).to.equal(reason);
    expect(fetchStub.callCount).to.equal(1);
  });

  it('times out a hung attempt after 20s and fails over on the real transport', async () => {
    const urlA = 'https://rpc-a.example/hang';
    const urlB = 'https://rpc-b.example/ok';
    const clock = sinon.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'],
    });
    const fetchCalls = createCounter();
    const signals: AbortSignal[] = [];
    const fetchStub = sinon
      .stub(globalThis, 'fetch')
      .callsFake(async (input, init) => {
        fetchCalls.increment();
        const signal = init?.signal;
        assert(signal, 'Expected fetch to receive an abort signal');
        signals.push(signal);
        if (input === urlB) {
          return new Response(
            JSON.stringify({ jsonrpc: '2.0', id: '0', result: 42 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        // Real fetch rejects with the signal's reason once it aborts.
        signal.throwIfAborted();
        throw new Error('fetch signal did not abort');
      });
    const logger = rootLogger.child({ module: 'resilient-rpc-test' });
    const warn = sinon.stub(logger, 'warn');
    const rpc = createResilientRpc(
      [urlA, urlB],
      new RpcEndpointCooldowns(),
      logger,
    );

    const outcome = captureOutcome(rpc.getSlot().send());
    await fetchCalls.reached(1);
    const [firstSignal] = signals;
    assert(firstSignal, 'Expected the first fetch to receive a signal');
    await clock.tickAsync(19_999);
    expect(firstSignal.aborted).to.equal(false);
    await clock.tickAsync(1);
    expect(firstSignal.aborted).to.equal(true);

    expect(await outcome).to.deep.equal({ value: 42n });
    expect(fetchStub.args.map(([url]) => url)).to.deep.equal([urlA, urlB]);
    expect(warn.callCount).to.equal(1);
    // A timeout has no wait header: the default 15s wait, stored unchanged as
    // the cooldown; url B is free, so the retry goes out without sleeping.
    expect(warn.firstCall.args).to.deep.equal([
      {
        method: 'getSlot',
        urlIndex: 0,
        host: 'rpc-a.example',
        nextUrlIndex: 1,
        nextHost: 'rpc-b.example',
        attempt: 1,
        waitMs: 15_000,
        cooldownMs: 15_000,
        waitSource: 'default',
        sleepMs: 0,
        failure: { errorName: 'AttemptTimeout', timeoutMs: 20_000 },
      },
      'RPC request failed; retrying',
    ]);
  });

  it('fails over to the next url on an HTTP 429 from the real transport, logging only hosts', async () => {
    const urlA = 'https://rpc-a.example/v2/KEY_IN_PATH?api-key=KEY_IN_QUERY';
    const urlB = 'https://rpc-b.example:8443/KEY_B_IN_PATH';
    const logger = rootLogger.child({ module: 'resilient-rpc-test' });
    const warn = sinon.stub(logger, 'warn');
    const fetchStub = sinon.stub(globalThis, 'fetch');
    // Retry-After proves the real transport forwards the response headers.
    fetchStub
      .onFirstCall()
      .resolves(
        new Response('', { status: 429, headers: { 'retry-after': '1' } }),
      );
    fetchStub.onSecondCall().resolves(
      new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: '0',
          result: { context: { slot: 1 }, value: 5 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const rpc = createResilientRpc(
      [urlA, urlB],
      new RpcEndpointCooldowns(),
      logger,
    );
    const { value } = await rpc
      .getBalance(address('4QwSwNriKPrz8DLW4ju5uxC2TN5cksJx6tPUPj7DGLAW'))
      .send();

    expect(value).to.equal(5n);
    expect(fetchStub.args.map(([url]) => url)).to.deep.equal([urlA, urlB]);
    expect(warn.callCount).to.equal(1);
    expect(warn.firstCall.args[0]).to.include({
      urlIndex: 0,
      host: 'rpc-a.example',
      nextUrlIndex: 1,
      nextHost: 'rpc-b.example:8443',
      waitMs: 1_000,
      waitSource: 'retry-after',
    });
    const logged = JSON.stringify(warn.args);
    for (const secret of ['KEY_IN_PATH', 'KEY_IN_QUERY', 'KEY_B_IN_PATH']) {
      expect(logged).to.not.include(secret);
    }
  });
});
