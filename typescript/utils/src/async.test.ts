import { expect } from 'chai';
import sinon from 'sinon';

import {
  concurrentMap,
  fetchWithTimeout,
  mapAllSettled,
  pollAsync,
  raceWithContext,
  retryAsync,
  runWithTimeout,
  sleep,
  sleepWithSignal,
  timeout,
} from './async.js';

describe('Async Utilities', () => {
  describe('sleep', () => {
    it('should resolve after sleep duration', async () => {
      const start = Date.now();
      await sleep(100);
      const duration = Date.now() - start;
      expect(duration).to.be.at.least(95);
      expect(duration).to.be.lessThan(200);
    });

    it('can be passed point-free to map', async () => {
      // map passes the index as a second argument, which sleep must ignore.
      await Promise.all([1, 1].map(sleep));
    });
  });

  describe('sleepWithSignal', () => {
    let clock: sinon.SinonFakeTimers;

    beforeEach(() => {
      clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    afterEach(() => {
      clock.restore();
    });

    async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
      try {
        await promise;
      } catch (error) {
        return error;
      }
      return expect.fail('Expected sleepWithSignal to reject');
    }

    function captureOf(
      options:
        | boolean
        | AddEventListenerOptions
        | EventListenerOptions
        | undefined,
    ): boolean {
      return typeof options === 'boolean' ? options : !!options?.capture;
    }

    it('resolves after the delay and detaches its abort listener', async () => {
      const controller = new AbortController();
      const addListener = sinon.spy(controller.signal, 'addEventListener');
      const removeListener = sinon.spy(
        controller.signal,
        'removeEventListener',
      );
      // Both handlers are attached up front, so a rejection during the ticks
      // fails the assertions below instead of going unhandled.
      let outcome: { resolved: true } | { error: unknown } | undefined;
      const pending = sleepWithSignal(1_000, controller.signal).then(
        () => {
          outcome = { resolved: true };
        },
        (error: unknown) => {
          outcome = { error };
        },
      );

      await clock.tickAsync(999);
      expect(outcome).to.equal(undefined);
      await clock.tickAsync(1);
      await pending;

      expect(outcome).to.deep.equal({ resolved: true });
      expect(addListener.calledOnceWith('abort')).to.equal(true);
      expect(removeListener.calledOnceWith('abort')).to.equal(true);
      // A listener is only detached by the same callback and capture flag.
      const [, addedCallback, addOptions] = addListener.firstCall.args;
      const [, removedCallback, removeOptions] = removeListener.firstCall.args;
      expect(addedCallback).to.be.a('function');
      expect(removedCallback).to.equal(addedCallback);
      expect(captureOf(removeOptions)).to.equal(captureOf(addOptions));
      expect(clock.countTimers()).to.equal(0);
    });

    const reasons: { name: string; reason: () => unknown }[] = [
      { name: 'an Error reason', reason: () => new Error('aborted') },
      { name: 'a non-Error reason', reason: () => 'aborted' },
    ];

    for (const { name, reason: createReason } of reasons) {
      it(`rejects with ${name} unchanged when already aborted`, async () => {
        const reason = createReason();
        const controller = new AbortController();
        controller.abort(reason);

        expect(
          await rejectionOf(sleepWithSignal(1_000, controller.signal)),
        ).to.equal(reason);
        expect(clock.countTimers()).to.equal(0);
      });

      it(`rejects with ${name} unchanged and clears its timer when aborted mid-wait`, async () => {
        const reason = createReason();
        const controller = new AbortController();
        const pending = sleepWithSignal(10_000, controller.signal);
        expect(clock.countTimers()).to.equal(1);

        controller.abort(reason);

        expect(await rejectionOf(pending)).to.equal(reason);
        expect(clock.countTimers()).to.equal(0);
      });
    }
  });

  describe('timeout', () => {
    it('should timeout a promise', async () => {
      const promise = new Promise((resolve) => setTimeout(resolve, 200));
      try {
        await timeout(promise, 100);
        throw new Error('Expected timeout error');
      } catch (error: any) {
        expect(error.message).to.equal('Timeout reached');
      }
    });

    it('should clear timer when promise resolves', async () => {
      const origSetTimeout = global.setTimeout;
      const origClearTimeout = global.clearTimeout;
      let timerCleared = false;
      // Intercept setTimeout/clearTimeout to track cleanup
      global.setTimeout = ((fn: (...args: any[]) => void, ms: number) => {
        const id = origSetTimeout(fn, ms);
        global.clearTimeout = ((clearId: ReturnType<typeof origSetTimeout>) => {
          if (clearId === id) timerCleared = true;
          origClearTimeout(clearId);
        }) as typeof global.clearTimeout;
        return id;
      }) as typeof global.setTimeout;

      await timeout(Promise.resolve('ok'), 60_000);
      global.setTimeout = origSetTimeout;
      global.clearTimeout = origClearTimeout;
      expect(timerCleared).to.equal(true);
    });

    it('should clear timer when promise rejects', async () => {
      const origSetTimeout = global.setTimeout;
      const origClearTimeout = global.clearTimeout;
      let timerCleared = false;
      global.setTimeout = ((fn: (...args: any[]) => void, ms: number) => {
        const id = origSetTimeout(fn, ms);
        global.clearTimeout = ((clearId: ReturnType<typeof origSetTimeout>) => {
          if (clearId === id) timerCleared = true;
          origClearTimeout(clearId);
        }) as typeof global.clearTimeout;
        return id;
      }) as typeof global.setTimeout;

      try {
        await timeout(Promise.reject(new Error('fail')), 60_000);
      } catch {
        // expected
      }
      global.setTimeout = origSetTimeout;
      global.clearTimeout = origClearTimeout;
      expect(timerCleared).to.equal(true);
    });
  });

  describe('runWithTimeout', () => {
    it('should run a callback with a timeout', async () => {
      const result = await runWithTimeout(100, async () => {
        await sleep(50);
        return 'success';
      });
      expect(result).to.equal('success');
    });
  });

  describe('fetchWithTimeout', () => {
    it('should fetch with timeout', async () => {
      // Mock fetch for testing
      global.fetch = async () => {
        await sleep(50);
        return new Response('ok');
      };

      const response = await fetchWithTimeout('https://example.com', {}, 100);
      expect(await response.text()).to.equal('ok');
    });
  });

  describe('retryAsync', () => {
    it('should retry until success', async () => {
      let attempt = 0;
      const runner = async () => {
        attempt++;
        if (attempt < 3) throw new Error('fail');
        return 'success';
      };

      const result = await retryAsync(runner, 5, 10);
      expect(result).to.equal('success');
    });

    it('should retry `attempts` times at most', async () => {
      let attempt = 0;
      const runner = async () => {
        attempt++;
        throw new Error('fail');
      };

      try {
        await retryAsync(runner, 5, 10);
        throw new Error('Expected error to be thrown');
      } catch (error: any) {
        expect(error.message).to.equal('fail');
        expect(attempt).to.equal(5);
      }
    });

    it('should immediately throw error if isRecoverable is false', async () => {
      let attempts = 0;
      const runner = async () => {
        attempts++;
        const error = new Error('non-recoverable error') as Error & {
          isRecoverable?: boolean;
        };
        error.isRecoverable = false;
        throw error;
      };

      try {
        await retryAsync(runner, 5, 10);
        throw new Error('Expected error to be thrown');
      } catch (error: any) {
        expect(error.message).to.equal('non-recoverable error');
        expect(error.isRecoverable).to.equal(false);
        expect(attempts).to.equal(1);
      }
    });

    it('should continue retrying if isRecoverable is not set', async () => {
      let attempt = 0;
      const runner = async () => {
        attempt++;
        if (attempt < 3) throw new Error('recoverable error');
        return 'success';
      };

      const result = await retryAsync(runner, 5, 10);
      expect(result).to.equal('success');
      expect(attempt).to.equal(3);
    });

    it('should continue retrying if isRecoverable is true', async () => {
      let attempt = 0;
      const runner = async () => {
        attempt++;
        if (attempt < 3) {
          const error = new Error('recoverable error') as Error & {
            isRecoverable?: boolean;
          };
          error.isRecoverable = true;
          throw error;
        }
        return 'success';
      };

      const result = await retryAsync(runner, 5, 10);
      expect(result).to.equal('success');
      expect(attempt).to.equal(3);
    });

    it('should execute at least once even with 0 attempts', async () => {
      let attempts = 0;
      const runner = async () => {
        attempts++;
        return 'success';
      };

      const result = await retryAsync(runner, 0, 10);
      expect(result).to.equal('success');
      expect(attempts).to.equal(1);
    });

    it('should execute at least once even with negative attempts', async () => {
      let attempts = 0;
      const runner = async () => {
        attempts++;
        return 'success';
      };

      const result = await retryAsync(runner, -5, 10);
      expect(result).to.equal('success');
      expect(attempts).to.equal(1);
    });
  });

  describe('pollAsync', () => {
    it('should poll async function until success', async () => {
      let attempt = 0;
      const runner = async () => {
        attempt++;
        if (attempt < 3) throw new Error('fail');
        return 'success';
      };

      const result = await pollAsync(runner, 10, 5);
      expect(result).to.equal('success');
    });

    it('should fail after reaching max retries', async () => {
      let attempt = 0;
      const runner = async () => {
        attempt++;
        throw new Error('fail');
      };

      try {
        await pollAsync(runner, 10, 3); // Set maxAttempts to 3
        throw new Error('Expected pollAsync to throw an error');
      } catch (error: any) {
        expect(attempt).to.equal(3); // Ensure it attempted 3 times
        expect(error.message).to.equal('fail');
      }
    });
  });

  describe('raceWithContext', () => {
    it('should race with context', async () => {
      const promises = [
        sleep(50).then(() => 'first'),
        sleep(100).then(() => 'second'),
      ];

      const result = await raceWithContext(promises);
      expect(result.resolved).to.equal('first');
      expect(result.index).to.equal(0);
    });
  });

  describe('concurrentMap', () => {
    it('should map concurrently with correct results', async () => {
      const xs = [1, 2, 3, 4, 5, 6];
      const mapFn = async (val: number) => {
        await new Promise((resolve) => setTimeout(resolve, 50)); // Simulate async work
        return val * 2;
      };
      const result = await concurrentMap(2, xs, mapFn);
      expect(result).to.deep.equal([2, 4, 6, 8, 10, 12]);
    });

    it('fills available slots without waiting for a slower earlier item', async () => {
      const gates = [0, 1, 2, 3].map(() => sinon.promise<number>());
      const started: number[] = [];
      const result = concurrentMap(2, gates, async (gate, index) => {
        started.push(index);
        return gate;
      });

      expect(started).to.deep.equal([0, 1]);
      void gates[1].resolve(20);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(started).to.deep.equal([0, 1, 2]);
      void gates[2].resolve(30);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(started).to.deep.equal([0, 1, 2, 3]);
      void gates[3].resolve(40);
      void gates[0].resolve(10);
      expect(await result).to.deep.equal([10, 20, 30, 40]);
    });

    it('stops admission on failure and drains active work before rejecting', async () => {
      const gates = [0, 1, 2, 3].map(() => sinon.promise<number>());
      const started: number[] = [];
      const error = new Error('failed item');
      let settled = false;
      let rejection: unknown;
      const result = concurrentMap(2, gates, async (gate, index) => {
        started.push(index);
        return gate;
      }).catch((error: unknown) => {
        settled = true;
        rejection = error;
      });

      void gates[0].reject(error);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).to.equal(false);
      expect(started).to.deep.equal([0, 1]);
      void gates[1].resolve(2);
      await result;
      expect(settled).to.equal(true);
      expect(rejection).to.equal(error);
      expect(started).to.deep.equal([0, 1]);
    });

    it('preserves synchronous mapper failures and does not start later items', async () => {
      const error = new Error('synchronous failure');
      const started: number[] = [];
      try {
        await concurrentMap(2, [0, 1, 2], (value) => {
          started.push(value);
          throw error;
        });
        expect.fail('Expected mapper failure');
      } catch (actual: unknown) {
        expect(actual).to.equal(error);
      }
      expect(started).to.deep.equal([0]);
    });

    it('handles empty input and a concurrency larger than the input', async () => {
      const mapper = sinon
        .stub<[number, number], Promise<number>>()
        .callsFake(async (value, index) => value + index);
      expect(await concurrentMap(8, [], mapper)).to.deep.equal([]);
      expect(mapper.called).to.equal(false);
      expect(await concurrentMap(8, [10, 20], mapper)).to.deep.equal([10, 21]);
    });

    it('should respect concurrency limit', async () => {
      const xs = [1, 2, 3, 4, 5, 6];
      const concurrency = 2;
      let activeTasks = 0;
      let maxActiveTasks = 0;

      const mapFn = async (val: number) => {
        activeTasks++;
        maxActiveTasks = Math.max(maxActiveTasks, activeTasks);
        await new Promise((resolve) => setTimeout(resolve, 50)); // Simulate async work
        activeTasks--;
        return val * 2;
      };

      await concurrentMap(concurrency, xs, mapFn);
      expect(maxActiveTasks).to.equal(concurrency);
    });
  });
});

describe('mapAllSettled', () => {
  it('should return all fulfilled results when all promises succeed', async () => {
    const items = ['a', 'b', 'c'];
    const { fulfilled, rejected } = await mapAllSettled(
      items,
      async (item) => item.toUpperCase(),
      (item) => item,
    );

    expect(fulfilled.size).to.equal(3);
    expect(fulfilled.get('a')).to.equal('A');
    expect(fulfilled.get('b')).to.equal('B');
    expect(fulfilled.get('c')).to.equal('C');
    expect(rejected.size).to.equal(0);
  });

  it('should return all rejected results when all promises fail', async () => {
    const items = ['a', 'b', 'c'];
    const { fulfilled, rejected } = await mapAllSettled(
      items,
      async (item) => {
        throw new Error(`Failed: ${item}`);
      },
      (item) => item,
    );

    expect(fulfilled.size).to.equal(0);
    expect(rejected.size).to.equal(3);
    expect(rejected.get('a')?.message).to.equal('Failed: a');
    expect(rejected.get('b')?.message).to.equal('Failed: b');
    expect(rejected.get('c')?.message).to.equal('Failed: c');
  });

  it('should handle mixed success and failure', async () => {
    const items = [1, 2, 3, 4, 5];
    const { fulfilled, rejected } = await mapAllSettled(
      items,
      async (item) => {
        if (item % 2 === 0) {
          throw new Error(`Even number: ${item}`);
        }
        return item * 10;
      },
      (item) => item,
    );

    expect(fulfilled.size).to.equal(3);
    expect(fulfilled.get(1)).to.equal(10);
    expect(fulfilled.get(3)).to.equal(30);
    expect(fulfilled.get(5)).to.equal(50);

    expect(rejected.size).to.equal(2);
    expect(rejected.get(2)?.message).to.equal('Even number: 2');
    expect(rejected.get(4)?.message).to.equal('Even number: 4');
  });

  it('should use index as key when keyFn is not provided', async () => {
    const items = ['a', 'b', 'c'];
    const { fulfilled, rejected } = await mapAllSettled(items, async (item) =>
      item.toUpperCase(),
    );

    expect(fulfilled.size).to.equal(3);
    expect(fulfilled.get(0)).to.equal('A');
    expect(fulfilled.get(1)).to.equal('B');
    expect(fulfilled.get(2)).to.equal('C');
    expect(rejected.size).to.equal(0);
  });

  it('should convert non-Error rejection reasons to Error objects', async () => {
    const items = ['a'];
    const { rejected } = await mapAllSettled(
      items,
      async () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw 'string error';
      },
      (item) => item,
    );

    expect(rejected.size).to.equal(1);
    expect(rejected.get('a')).to.be.instanceOf(Error);
    expect(rejected.get('a')?.message).to.equal('string error');
  });

  it('should handle empty array', async () => {
    const items: string[] = [];
    const { fulfilled, rejected } = await mapAllSettled(
      items,
      async (item) => item.toUpperCase(),
      (item) => item,
    );

    expect(fulfilled.size).to.equal(0);
    expect(rejected.size).to.equal(0);
  });

  it('should pass index to mapFn', async () => {
    const items = ['a', 'b', 'c'];
    const { fulfilled } = await mapAllSettled(
      items,
      async (item, index) => `${item}-${index}`,
      (item) => item,
    );

    expect(fulfilled.get('a')).to.equal('a-0');
    expect(fulfilled.get('b')).to.equal('b-1');
    expect(fulfilled.get('c')).to.equal('c-2');
  });

  it('should pass index to keyFn', async () => {
    const items = ['a', 'b', 'c'];
    const { fulfilled } = await mapAllSettled(
      items,
      async (item) => item.toUpperCase(),
      (_item, index) => `key-${index}`,
    );

    expect(fulfilled.get('key-0')).to.equal('A');
    expect(fulfilled.get('key-1')).to.equal('B');
    expect(fulfilled.get('key-2')).to.equal('C');
  });

  it('should process items in parallel', async () => {
    const items = [1, 2, 3];
    const startTime = Date.now();

    await mapAllSettled(
      items,
      async () => {
        await sleep(50);
        return 'done';
      },
      (item) => item,
    );

    const duration = Date.now() - startTime;
    // If run in parallel, should take ~50ms, not ~150ms
    // Using 150ms threshold to avoid CI flakiness from timing jitter
    expect(duration).to.be.lessThan(150);
  });
});
