import assert from 'node:assert/strict';
import * as nodeTest from 'node:test';

import {
  formatDustActionMessages,
  parseWarpDustFileConfig,
  resolveDefaultDusterCachePath,
  runDusterPollLoop,
} from './runner.js';

const describeFn: typeof nodeTest.describe =
  (globalThis as unknown as { describe?: typeof nodeTest.describe }).describe ??
  nodeTest.describe;
const itFn: typeof nodeTest.it =
  (globalThis as unknown as { it?: typeof nodeTest.it }).it ?? nodeTest.it;

describeFn('WarpRecipientDuster Runner, Config & Cache (#4595)', () => {
  itFn('derives deterministic route-scoped default cache filenames', () => {
    const routeA1 = resolveDefaultDusterCachePath(
      '/tmp/.hyperlane',
      {
        arbitrum: { routers: ['0xAAAA', '0xbbbb'] },
        base: { routers: ['0xCCCC'] },
      },
      'USDC/arb-base',
    );
    const routeA2 = resolveDefaultDusterCachePath(
      '/tmp/.hyperlane',
      {
        base: { routers: ['0xcccc'] },
        arbitrum: { routers: ['0xBBBB', '0xaaaa'] },
      },
      'USDC/arb-base',
    );
    const routeB = resolveDefaultDusterCachePath('/tmp/.hyperlane', {
      arbitrum: { routers: ['0xDDDD'] },
    });

    assert.equal(routeA1, routeA2);
    assert.notEqual(routeA1, routeB);
    assert.match(routeA1, /warp-duster-cache-USDC_arb-base-[0-9a-f]{12}\.json$/);
  });

  itFn('formats log amounts with chain native decimals and reports plannedDustWei on insufficient balance', () => {
    const logs = formatDustActionMessages(
      [
        {
          chain: 'sixdec',
          recipient: '0xalice',
          origin: 1,
          transferAmount: 100n,
          recipientBalanceWei: 250n,
          dustSentWei: 1_000n,
          plannedDustWei: 1_000n,
          reason: 'dry-run',
          sourceTxHash: '0xsrc1',
        },
        {
          chain: 'sixdec',
          recipient: '0xbob',
          origin: 1,
          transferAmount: 100n,
          recipientBalanceWei: 0n,
          dustSentWei: 0n,
          plannedDustWei: 1_500n,
          reason: 'insufficient-sender-balance',
          sourceTxHash: '0xsrc2',
        },
      ],
      { sixdec: 6 },
    );

    assert.equal(logs.length, 2);
    assert.match(logs[0]!.message, /Would dust 0xalice with 0\.001 native gas \(balance: 0\.00025,/);
    assert.match(logs[1]!.message, /Insufficient duster wallet balance to send 0\.0015 to 0xbob/);
  });

  itFn('validates parsed file config at runtime and rejects malformed fields', () => {
    const valid = parseWarpDustFileConfig({
      cooldownSec: 120,
      maxDustsPerRecipient: 0,
      includeNativeRoutes: true,
      chains: {
        arbitrum: {
          dustAmount: '0.002',
          allowedOrigins: [1, 42161],
          minTransferAmount: '100',
          maxBlockRange: 500,
          confirmations: 2,
          lookbackBlocks: 50,
        },
      },
    });
    assert.deepEqual(valid.chains?.arbitrum?.allowedOrigins, [1, 42161]);

    // String allowedOrigins ("42161") must be rejected instead of passing .includes(1)
    assert.throws(
      () =>
        parseWarpDustFileConfig({
          chains: { arbitrum: { allowedOrigins: '42161' } },
        }),
      /allowedOrigins must be an array of uint32 domain IDs/,
    );
    assert.throws(
      () =>
        parseWarpDustFileConfig({
          chains: { arbitrum: { allowedOrigins: ['42161'] } },
        }),
      /allowedOrigins must be an array of uint32 domain IDs/,
    );
    assert.throws(
      () => parseWarpDustFileConfig({ maxDustsPerRecipient: -1 }),
      /maxDustsPerRecipient must be a non-negative integer/,
    );
    assert.throws(
      () => parseWarpDustFileConfig({ unexpectedField: true }),
      /unknown top-level key/,
    );
  });

  itFn('skips checkpoint writes during dry runs and serializes slow polls with clean shutdown', async () => {
    let drySaveCount = 0;
    await runDusterPollLoop({
      intervalMs: 5,
      once: true,
      dryRun: true,
      pollTick: async () => {},
      saveCache: () => {
        drySaveCount += 1;
      },
      onError: () => {},
    });
    assert.equal(drySaveCount, 0);

    let inFlight = 0;
    let maxConcurrent = 0;
    let ticks = 0;
    let liveSaves = 0;
    let triggerStop: (() => void) | undefined;
    let activeTickFinishedBeforeResolve = false;

    const loopPromise = runDusterPollLoop({
      intervalMs: 5,
      once: false,
      dryRun: false,
      registerSignals: (onStop) => {
        triggerStop = onStop;
        return () => {};
      },
      pollTick: async () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        ticks += 1;
        if (ticks === 3) {
          // Trigger shutdown mid-flight while tick 3 is still executing
          setTimeout(() => triggerStop?.(), 5);
        }
        await new Promise((r) => setTimeout(r, 25));
        if (ticks === 3) activeTickFinishedBeforeResolve = true;
        inFlight -= 1;
      },
      saveCache: () => {
        liveSaves += 1;
      },
      onError: () => {},
    });

    await loopPromise;
    assert.equal(maxConcurrent, 1);
    assert.equal(ticks, 3);
    assert.equal(activeTickFinishedBeforeResolve, true);
    assert.ok(liveSaves >= 3);
  });
});
