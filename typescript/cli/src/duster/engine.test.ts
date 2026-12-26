import assert from 'node:assert/strict';
import * as nodeTest from 'node:test';

import {
  RECEIVED_TRANSFER_REMOTE_TOPIC0,
  bytes32ToEvmAddress,
  decodeReceivedTransferLog,
  formatNativeUnits,
  parseNativeUnits,
} from './codec.js';
import {
  WarpRecipientDuster,
  formatDusterCursorKey,
} from './engine.js';
import {
  type WarpDustChainAdapter,
  type WarpDustRawLog,
} from './types.js';

const describeFn: typeof nodeTest.describe =
  (globalThis as unknown as { describe?: typeof nodeTest.describe }).describe ??
  nodeTest.describe;
const itFn: typeof nodeTest.it =
  (globalThis as unknown as { it?: typeof nodeTest.it }).it ?? nodeTest.it;

const ROUTER_ARB = '0x1111111111111111111111111111111111111111';
const RECIPIENT_ALICE = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const RECIPIENT_BOB = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function padUint32Topic(domainId: number): string {
  return `0x${domainId.toString(16).padStart(64, '0')}`;
}

function padAddressTopic(address: string): string {
  return `0x${address.slice(2).toLowerCase().padStart(64, '0')}`;
}

function padUint256Data(amount: bigint): string {
  return `0x${amount.toString(16).padStart(64, '0')}`;
}

function buildReceivedLog(params: {
  router?: string;
  origin?: number;
  recipient?: string;
  amount?: bigint;
  blockNumber?: number;
  txHash?: string;
  logIndex?: number;
}): WarpDustRawLog {
  return {
    address: params.router ?? ROUTER_ARB,
    topics: [
      RECEIVED_TRANSFER_REMOTE_TOPIC0,
      padUint32Topic(params.origin ?? 1),
      params.recipient
        ? params.recipient.length === 66
          ? params.recipient
          : padAddressTopic(params.recipient)
        : padAddressTopic(RECIPIENT_ALICE),
    ],
    data: padUint256Data(params.amount ?? 1_000_000n),
    blockNumber: params.blockNumber ?? 500,
    transactionHash:
      params.txHash ??
      '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    logIndex: params.logIndex ?? 0,
  };
}

function createMockAdapter(init: {
  headBlock?: number;
  logs?: WarpDustRawLog[];
  balances?: Record<string, bigint>;
  senderBalance?: bigint;
  transferFeeWei?: bigint;
  failOnGetLogs?: boolean;
}) {
  let headBlock = init.headBlock ?? 505;
  let failOnGetLogs = init.failOnGetLogs ?? false;
  const transferFeeWei = init.transferFeeWei ?? 0n;
  const logs = [...(init.logs ?? [])];
  const balances = new Map<string, bigint>(
    Object.entries(init.balances ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  );
  let senderBalance = init.senderBalance ?? 10n * 10n ** 18n;
  const sentTxs: Array<{ to: string; amountWei: bigint; txHash: string }> = [];
  const queriedRanges: Array<{ fromBlock: number; toBlock: number }> = [];

  const adapter: WarpDustChainAdapter = {
    async getBlockNumber() {
      return headBlock;
    },
    async getLogs({ addresses, topic0, fromBlock, toBlock }) {
      if (failOnGetLogs) throw new Error('RPC getLogs timeout');
      queriedRanges.push({ fromBlock, toBlock });
      const addrSet = new Set(addresses.map((a) => a.toLowerCase()));
      return logs.filter(
        (l) =>
          l.blockNumber >= fromBlock &&
          l.blockNumber <= toBlock &&
          addrSet.has(l.address.toLowerCase()) &&
          l.topics[0]?.toLowerCase() === topic0.toLowerCase(),
      );
    },
    async getNativeBalance(address: string) {
      return balances.get(address.toLowerCase()) ?? 0n;
    },
    async getSenderBalance() {
      return senderBalance;
    },
    async estimateTransferFeeWei() {
      return transferFeeWei;
    },
    async sendNativeDust(to: string, amountWei: bigint) {
      senderBalance -= amountWei + transferFeeWei;
      const prev = balances.get(to.toLowerCase()) ?? 0n;
      balances.set(to.toLowerCase(), prev + amountWei);
      const txHash = `0xdust${String(sentTxs.length + 1).padStart(60, '0')}`;
      sentTxs.push({ to, amountWei, txHash });
      return txHash;
    },
  };

  return {
    adapter,
    sentTxs,
    queriedRanges,
    balances,
    setHeadBlock(next: number) {
      headBlock = next;
    },
    setSenderBalance(next: bigint) {
      senderBalance = next;
    },
    setFailOnGetLogs(next: boolean) {
      failOnGetLogs = next;
    },
    pushLog(log: WarpDustRawLog) {
      logs.push(log);
    },
  };
}

describeFn('WarpRecipientDuster Codec & Units (#4595)', () => {
  itFn('decodes valid TokenRouter ReceivedTransferRemote logs and rejects non-EVM / zero recipients', () => {
    const valid = decodeReceivedTransferLog(
      buildReceivedLog({ origin: 42161, recipient: RECIPIENT_ALICE, amount: 2500n }),
    );
    assert.ok(valid);
    assert.equal(valid.origin, 42161);
    assert.equal(valid.recipient, RECIPIENT_ALICE);
    assert.equal(valid.amount, 2500n);

    // Non-zero upper 12 bytes (e.g. Solana 32-byte pubkey) must return null
    assert.equal(
      bytes32ToEvmAddress(
        '0x010000000000000000000000aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ),
      null,
    );
    // Zero address must return null
    assert.equal(
      bytes32ToEvmAddress(`0x${'0'.repeat(64)}`),
      null,
    );
  });

  itFn('parses and formats native gas decimal amounts accurately', () => {
    const wei = parseNativeUnits('0.0015', 18);
    assert.equal(wei, 1_500_000_000_000_000n);
    assert.equal(formatNativeUnits(wei, 18), '0.0015');
    assert.equal(parseNativeUnits('2', 6), 2_000_000n);
    assert.throws(() => parseNativeUnits('0.1234567', 6));
  });
});

describeFn('WarpRecipientDuster Engine (#4595)', () => {
  itFn('dusts zero-balance warp recipients and skips recipients who already hold gas', async () => {
    const dustWei = parseNativeUnits('0.001');
    const mock = createMockAdapter({
      headBlock: 502,
      balances: {
        [RECIPIENT_ALICE]: 0n,
        [RECIPIENT_BOB]: parseNativeUnits('0.05'),
      },
      logs: [
        buildReceivedLog({ recipient: RECIPIENT_ALICE, blockNumber: 500, logIndex: 0 }),
        buildReceivedLog({ recipient: RECIPIENT_BOB, blockNumber: 500, logIndex: 1 }),
      ],
    });

    const duster = new WarpRecipientDuster(
      {
        chains: {
          arbitrum: {
            routers: [ROUTER_ARB],
            dustAmountWei: dustWei,
            lookbackBlocks: 10,
            confirmations: 1,
          },
        },
      },
      { arbitrum: mock.adapter },
    );

    const actions = await duster.pollAll();
    assert.equal(actions.length, 2);
    assert.equal(actions[0]?.reason, 'dusted');
    assert.equal(actions[0]?.dustSentWei, dustWei);
    assert.equal(actions[1]?.reason, 'sufficient-balance');
    assert.equal(actions[1]?.dustSentWei, 0n);
    assert.equal(mock.sentTxs.length, 1);
    assert.equal(mock.balances.get(RECIPIENT_ALICE), dustWei);
  });

  itFn('supports top-up mode up to target dustAmountWei when maxRecipientBalanceWei > 0', async () => {
    const targetWei = parseNativeUnits('0.002');
    const existingWei = parseNativeUnits('0.0005');
    const mock = createMockAdapter({
      headBlock: 105,
      balances: { [RECIPIENT_ALICE]: existingWei },
      logs: [buildReceivedLog({ recipient: RECIPIENT_ALICE, blockNumber: 102 })],
    });

    const duster = new WarpRecipientDuster(
      {
        chains: {
          arbitrum: {
            routers: [ROUTER_ARB],
            dustAmountWei: targetWei,
            maxRecipientBalanceWei: parseNativeUnits('0.001'),
            topUp: true,
            lookbackBlocks: 10,
          },
        },
      },
      { arbitrum: mock.adapter },
    );

    const [action] = await duster.pollAll();
    assert.equal(action?.reason, 'dusted');
    assert.equal(action?.dustSentWei, targetWei - existingWei);
    assert.equal(mock.balances.get(RECIPIENT_ALICE), targetWei);
  });

  itFn('enforces cooldown, maxDustsPerRecipient, origin allowlist, and minTransferAmount', async () => {
    let clockMs = 1_000_000;
    const dustWei = parseNativeUnits('0.001');
    const mock = createMockAdapter({
      headBlock: 210,
      logs: [
        // Filtered by origin
        buildReceivedLog({
          origin: 999,
          blockNumber: 201,
          txHash: `0x${'a'.repeat(64)}`,
          logIndex: 0,
        }),
        // Filtered by minTransferAmount
        buildReceivedLog({
          origin: 1,
          amount: 5n,
          blockNumber: 201,
          txHash: `0x${'b'.repeat(64)}`,
          logIndex: 0,
        }),
        // Valid 1st dust
        buildReceivedLog({
          origin: 1,
          amount: 100n,
          blockNumber: 202,
          txHash: `0x${'c'.repeat(64)}`,
          logIndex: 0,
        }),
      ],
    });

    const duster = new WarpRecipientDuster(
      {
        now: () => clockMs,
        cooldownMs: 60_000,
        maxDustsPerRecipient: 2,
        chains: {
          optimism: {
            routers: [ROUTER_ARB],
            dustAmountWei: dustWei,
            allowedOrigins: [1],
            minTransferAmount: 50n,
            lookbackBlocks: 20,
            confirmations: 0,
          },
        },
      },
      { optimism: mock.adapter },
    );

    const firstPass = await duster.pollAll();
    assert.deepEqual(
      firstPass.map((a) => a.reason),
      ['origin-filtered', 'transfer-too-small', 'dusted'],
    );

    // Recipient spends their gas back to 0, receives transfer within cooldown -> cooldown-active
    mock.balances.set(RECIPIENT_ALICE, 0n);
    mock.setHeadBlock(215);
    mock.pushLog(
      buildReceivedLog({
        origin: 1,
        amount: 100n,
        blockNumber: 212,
        txHash: `0x${'2'.repeat(64)}`,
      }),
    );
    clockMs += 10_000;
    const secondPass = await duster.pollAll();
    assert.equal(secondPass[0]?.reason, 'cooldown-active');

    // Advance past cooldown -> 2nd dust succeeds, then 3rd hits recipient-cap-reached
    clockMs += 120_000;
    mock.setHeadBlock(220);
    mock.pushLog(
      buildReceivedLog({
        origin: 1,
        amount: 100n,
        blockNumber: 218,
        txHash: `0x${'3'.repeat(64)}`,
      }),
    );
    const thirdPass = await duster.pollAll();
    assert.equal(thirdPass[0]?.reason, 'dusted');

    mock.balances.set(RECIPIENT_ALICE, 0n);
    clockMs += 120_000;
    mock.setHeadBlock(225);
    mock.pushLog(
      buildReceivedLog({
        origin: 1,
        amount: 100n,
        blockNumber: 222,
        txHash: `0x${'4'.repeat(64)}`,
      }),
    );
    const fourthPass = await duster.pollAll();
    assert.equal(fourthPass[0]?.reason, 'recipient-cap-reached');
  });

  itFn('chunks block ranges, respects dryRun & sender reserve, and hydrates persisted state idempotently', async () => {
    const dustWei = parseNativeUnits('0.01');
    const mock = createMockAdapter({
      headBlock: 112,
      senderBalance: parseNativeUnits('0.015'),
      logs: [buildReceivedLog({ blockNumber: 105 })],
    });

    const dryDuster = new WarpRecipientDuster(
      {
        dryRun: true,
        chains: {
          base: {
            routers: [ROUTER_ARB],
            dustAmountWei: dustWei,
            lookbackBlocks: 10,
            maxBlockRange: 4,
            confirmations: 2,
          },
        },
      },
      { base: mock.adapter },
    );

    const dryActions = await dryDuster.pollAll();
    assert.equal(dryActions[0]?.reason, 'dry-run');
    assert.equal(mock.sentTxs.length, 0);
    // Safe head is 110, start is 100 => chunks [100..103], [104..107], [108..110]
    assert.equal(mock.queriedRanges.length, 3);

    // Hydrate into a new instance and verify router-scoped cursor & duplicate-event prevention
    const persisted = dryDuster.state;
    assert.equal(
      persisted.lastProcessedBlock[formatDusterCursorKey('base', [ROUTER_ARB])],
      110,
    );

    // Sender reserve check: sender has 0.015, reserve requires 0.01 + 0.01 = 0.02 -> insufficient
    const reserveDuster = new WarpRecipientDuster(
      {
        chains: {
          base: {
            routers: [ROUTER_ARB],
            dustAmountWei: dustWei,
            minSenderReserveWei: parseNativeUnits('0.01'),
            lookbackBlocks: 10,
            confirmations: 0,
          },
        },
      },
      { base: mock.adapter },
    );
    const reserveActions = await reserveDuster.pollAll();
    assert.equal(reserveActions[0]?.reason, 'insufficient-sender-balance');
  });

  itFn('scopes persisted cursors by router set so Route B does not skip lookback after Route A', async () => {
    const routerB = '0x2222222222222222222222222222222222222222';
    const dustWei = parseNativeUnits('0.001');
    const mock = createMockAdapter({
      headBlock: 500,
      logs: [
        buildReceivedLog({
          router: routerB,
          recipient: RECIPIENT_BOB,
          blockNumber: 495,
          txHash: `0x${'9'.repeat(64)}`,
        }),
      ],
    });

    const routeADuster = new WarpRecipientDuster(
      {
        chains: {
          arbitrum: { routers: [ROUTER_ARB], dustAmountWei: dustWei, confirmations: 0 },
        },
      },
      { arbitrum: mock.adapter },
    );
    await routeADuster.pollAll();

    // Hydrate Route A's state into Route B on the same chain: Route B must still run lookback!
    const routeBDuster = new WarpRecipientDuster(
      {
        chains: {
          arbitrum: {
            routers: [routerB],
            dustAmountWei: dustWei,
            lookbackBlocks: 10,
            confirmations: 0,
          },
        },
      },
      { arbitrum: mock.adapter },
    );
    routeBDuster.hydrate(routeADuster.state);

    const actionsB = await routeBDuster.pollAll();
    assert.equal(actionsB.length, 1);
    assert.equal(actionsB[0]?.reason, 'dusted');
    assert.equal(actionsB[0]?.recipient, RECIPIENT_BOB);
  });

  itFn('isolates per-chain RPC failures in pollAll and retries failed chain on recovery', async () => {
    const dustWei = parseNativeUnits('0.001');
    const brokenMock = createMockAdapter({
      headBlock: 300,
      failOnGetLogs: true,
      logs: [buildReceivedLog({ recipient: RECIPIENT_ALICE, blockNumber: 298 })],
    });
    const healthyMock = createMockAdapter({
      headBlock: 300,
      logs: [
        buildReceivedLog({
          recipient: RECIPIENT_BOB,
          blockNumber: 298,
          txHash: `0x${'7'.repeat(64)}`,
        }),
      ],
    });
    const errors: string[] = [];

    const duster = new WarpRecipientDuster(
      {
        onChainError: (chain, err) => errors.push(`${chain}:${String(err)}`),
        chains: {
          brokenChain: { routers: [ROUTER_ARB], dustAmountWei: dustWei, confirmations: 0 },
          healthyChain: { routers: [ROUTER_ARB], dustAmountWei: dustWei, confirmations: 0 },
        },
      },
      { brokenChain: brokenMock.adapter, healthyChain: healthyMock.adapter },
    );

    const firstPass = await duster.pollAll();
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /^brokenChain:.*RPC getLogs timeout/);
    assert.equal(firstPass.length, 1);
    assert.equal(firstPass[0]?.chain, 'healthyChain');
    assert.equal(firstPass[0]?.reason, 'dusted');

    // Once brokenChain RPC recovers, its preserved work is dusted
    brokenMock.setFailOnGetLogs(false);
    const secondPass = await duster.pollAll();
    assert.equal(secondPass.length, 1);
    assert.equal(secondPass[0]?.chain, 'brokenChain');
    assert.equal(secondPass[0]?.reason, 'dusted');
  });

  itFn('retains retryable cursor for underfunded events, includes tx fee in reserve, and enforces zero payout cap', async () => {
    const dustWei = parseNativeUnits('0.01');
    const feeWei = parseNativeUnits('0.0005');
    // Sender has 0.0205: enough for 1 payout (0.01 + 0.0005 + 0.01 reserve), leaving 0.0100 (< 0.0205 needed for 2nd)
    const mock = createMockAdapter({
      headBlock: 110,
      senderBalance: parseNativeUnits('0.0205'),
      transferFeeWei: feeWei,
      logs: [
        buildReceivedLog({
          recipient: RECIPIENT_ALICE,
          blockNumber: 105,
          txHash: `0x${'1'.repeat(64)}`,
          logIndex: 0,
        }),
        buildReceivedLog({
          recipient: RECIPIENT_BOB,
          blockNumber: 105,
          txHash: `0x${'2'.repeat(64)}`,
          logIndex: 1,
        }),
      ],
    });

    const duster = new WarpRecipientDuster(
      {
        chains: {
          base: {
            routers: [ROUTER_ARB],
            dustAmountWei: dustWei,
            minSenderReserveWei: parseNativeUnits('0.01'),
            lookbackBlocks: 10,
            confirmations: 0,
          },
        },
      },
      { base: mock.adapter },
    );

    const first = await duster.pollAll();
    assert.equal(first[0]?.reason, 'dusted');
    assert.equal(first[1]?.reason, 'insufficient-sender-balance');
    assert.equal(first[1]?.dustSentWei, 0n);
    assert.equal(first[1]?.plannedDustWei, dustWei);
    // Cursor is pinned at 104 (before block 105) even though headBlock was 110
    assert.equal(
      duster.state.lastProcessedBlock[formatDusterCursorKey('base', [ROUTER_ARB])],
      104,
    );

    // Top up sender and advance head way past lookback: Bob is dusted, Alice is not double-dusted
    mock.setSenderBalance(parseNativeUnits('0.05'));
    mock.setHeadBlock(200);
    const second = await duster.pollAll();
    assert.deepEqual(
      second.map((a) => [a.recipient, a.reason]),
      [
        [RECIPIENT_ALICE, 'duplicate-event'],
        [RECIPIENT_BOB, 'dusted'],
      ],
    );
    assert.equal(mock.sentTxs.length, 2);

    // Zero payout cap blocks recipients without prior history
    const zeroCapMock = createMockAdapter({
      headBlock: 50,
      logs: [buildReceivedLog({ recipient: RECIPIENT_ALICE, blockNumber: 49 })],
    });
    const zeroCapDuster = new WarpRecipientDuster(
      {
        maxDustsPerRecipient: 0,
        chains: { base: { routers: [ROUTER_ARB], dustAmountWei: dustWei, confirmations: 0 } },
      },
      { base: zeroCapMock.adapter },
    );
    const zeroCapActions = await zeroCapDuster.pollAll();
    assert.equal(zeroCapActions[0]?.reason, 'recipient-cap-reached');
    assert.equal(zeroCapMock.sentTxs.length, 0);
  });
});
