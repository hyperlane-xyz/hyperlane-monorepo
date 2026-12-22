import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, it, type TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { WebSocket } from 'ws';
import type { QueryResultRow } from 'pg';

import { DiagnosticsService } from '../diagnostics/service.js';
import {
  metricsRegistry,
  websocketGauges,
  websocketNotificationQueueOverflows,
  websocketSendFailures,
} from '../metrics.js';
import type { EventDatabase, EventWebSocketServer } from './event-websocket.js';
import { EVENT_TYPES, type EventType } from './protocol.js';
import { rawData } from './websocket-data.js';
import { BroadcastQueue } from './broadcast-queue.js';
import { EventSource } from './event-source.js';

const hookA = '\\xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const hookB = '\\xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const gasPaymaster = '\\x1111111111111111111111111111111111111111';
const msgId = `\\x${'01'.repeat(32)}`;
const msgBody = 'é🚀'.repeat(50);
const rows = new Map([
  ['1', row(hookB)],
  ['2', row(hookA)],
]);
const deliveryRows = new Map<string, Record<string, unknown>>();
const dispatchRows = new Map<string, Record<string, unknown>>();
const gasPaymentRows = new Map<string, Record<string, unknown>>();
let notify: (channel: string, payload?: string) => void;
const explorerBatchSizes: number[] = [];
let explorerQuery = '';
let explorerQueryCount = 0;
let explorerQueryError: Error | undefined;
let explorerQueryGate: Promise<void> | undefined;
let notificationQueryError: Error | undefined;
let headQueryError: Error | undefined;
let headQueryErrorDomain: number | undefined;
let headQueryErrorEventType: EventType | undefined;
let omitExplorerRows = false;
const notifiedIds = new Set<string>();
let validatorQueryCount = 0;

const db: EventDatabase = {
  async listen(_channels, handler) {
    notify = handler;
    return async () => undefined;
  },
  async queryLive<T>(sql, values = []) {
    if (sql.startsWith('SELECT id FROM domain'))
      return queryRows<T>(values[0] === 1 ? [{ id: 1 }] : []);
    if (sql.includes('"message_view"')) {
      explorerQuery = sql;
      explorerQueryCount++;
      await explorerQueryGate;
      if (explorerQueryError) throw explorerQueryError;
      const messageIds = stringArray(values[0]);
      explorerBatchSizes.push(messageIds.length);
      if (omitExplorerRows) return [];
      return queryRows<T>(
        messageIds.map((messageId) => ({
          id: '42',
          is_delivered: false,
          msg_body: msgBody,
          msg_id: messageId,
          origin_domain_id: 1,
        })),
      );
    }
    if (sql.includes('/* head_events */')) {
      const eventType: EventType = sql.includes(
        '"confirmed_merkle_tree_insertion"',
      )
        ? 'merkle_tree_insertion'
        : sql.includes('"confirmed_delivered_message"')
          ? 'delivery'
          : sql.includes('"confirmed_gas_payment"')
            ? 'gas_payment'
            : 'dispatch';
      if (
        headQueryError &&
        (headQueryErrorDomain === undefined ||
          headQueryErrorDomain === values[0]) &&
        (headQueryErrorEventType === undefined ||
          headQueryErrorEventType === eventType)
      )
        throw headQueryError;
      const source =
        eventType === 'merkle_tree_insertion'
          ? rows
          : eventType === 'delivery'
            ? deliveryRows
            : eventType === 'gas_payment'
              ? gasPaymentRows
              : dispatchRows;
      const cursorHeight = BigInt(String(values[1]));
      const cursorId = BigInt(String(values[2]));
      const through = BigInt(String(values[3]));
      // Confirmed head pages bind the range floor as $6.
      const floor =
        values[5] === undefined ? undefined : BigInt(String(values[5]));
      return queryRows<T>(
        [...source.entries()]
          .filter(([id, event]) => {
            const height = event.block_number ?? event.origin_block_height;
            if (
              typeof height !== 'bigint' &&
              typeof height !== 'number' &&
              typeof height !== 'string'
            )
              return false;
            const parsedHeight = BigInt(height);
            return (
              (event.domain ?? event.origin_domain) === values[0] &&
              parsedHeight <= through &&
              (floor === undefined || parsedHeight > floor) &&
              (parsedHeight > cursorHeight ||
                (parsedHeight === cursorHeight && BigInt(id) > cursorId))
            );
          })
          .sort(([leftId, left], [rightId, right]) => {
            const leftHeight = BigInt(
              String(left.block_number ?? left.origin_block_height),
            );
            const rightHeight = BigInt(
              String(right.block_number ?? right.origin_block_height),
            );
            if (leftHeight !== rightHeight)
              return leftHeight < rightHeight ? -1 : 1;
            return BigInt(leftId) < BigInt(rightId) ? -1 : 1;
          })
          .slice(0, Number(values[4]))
          .map(([id, event]) => {
            const projected = {
              ...event,
              frontier_height: event.block_number ?? event.origin_block_height,
              frontier_id: id,
            };
            if (source === deliveryRows) {
              delete projected.block_number;
              delete projected.id;
            } else if (source === rows) {
              delete projected.id;
            } else if (source === gasPaymentRows) {
              delete projected.block_number;
            }
            return projected;
          }),
      );
    }
    if (!sql.includes('notification_id')) return [];
    if (notificationQueryError) throw notificationQueryError;
    const ids = stringArray(values[0]);
    ids.forEach((id) => notifiedIds.add(id));
    return queryRows<T>(
      ids.flatMap((id) => {
        const event = sql.includes('"confirmed_raw_message_dispatch"')
          ? dispatchRows.get(id)
          : sql.includes('"confirmed_delivered_message"')
            ? deliveryRows.get(id)
            : sql.includes('"confirmed_gas_payment"')
              ? gasPaymentRows.get(id)
              : rows.get(id);
        return event
          ? [
              {
                notification_id: id,
                ...event,
              },
            ]
          : [];
      }),
    );
  },
  async queryValidator<T>(sql, values = []) {
    validatorQueryCount++;
    return db.queryLive<T>(sql, values);
  },
};

// The unmocked fake, for mocks that fall through to it.
const fake = { queryLive: db.queryLive, queryValidator: db.queryValidator };

const http = createServer();
let events: EventWebSocketServer;
let url: string;
let messagesUrl: string;
let validatorsUrl: string;
// Test-owned resources, released after every test even when it fails.
const releases: Array<() => void> = [];
const sockets: WebSocket[] = [];
const servers: Array<() => Promise<void>> = [];

beforeEach(async () => {
  process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost/unused';
  const { EventWebSocketServer } = await import('./event-websocket.js');
  events = new EventWebSocketServer(db, {
    maxAgentClients: 2,
    maxValidatorClients: 6,

    maxValidatorClientsPerIp: 5,
    maxExplorerClients: 8,
    maxTotalBufferedBytes: 1_024,
  });
  const base = await listen(http);
  url = `${base}/agents`;
  messagesUrl = `${base}/messages`;
  validatorsUrl = `${base}/validators`;
  await events.start(http);
});

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  // Tests that terminate a socket leave its server-side cleanup to stop().
  const open = sockets
    .splice(0)
    .filter((socket) => socket.readyState <= WebSocket.OPEN);
  try {
    for (const socket of open) {
      socket.on('error', () => {});
      socket.close();
    }
    await waitUntil(() => open.every(isClosed), 500);
  } finally {
    for (const stop of servers.splice(0)) await stop();
    resetFixtures();
    await events.stop();
    await closeHttp(http);
  }
});

void it('rejects agent backfills without reads and starts live on every connection', async (context) => {
  const queries: string[] = [];
  mockQuery(context, (sql, values) => {
    queries.push(sql);
    return fake.queryLive(sql, values);
  });
  gasPaymentRows.set('200', gasPaymentRow('200', '1'));
  for (const id of ['201', '202']) {
    const [socket, messages] = open(url);
    const ready = await waitFor(messages, 'ready');
    assert.equal(ready.historicalStreaming, false);
    assert.equal(ready.streamCursorVersions, undefined);
    const before = queries.length;
    subscribe(
      socket,
      [
        {
          eventType: 'gas_payment',
          domains: [1],
          streamCursorVersion: 3,
          cursors: [
            { address: gasPaymaster, domain: 1, afterStreamCursor: '0' },
          ],
        },
      ],
      id === '202' ? { confirmationsByDomain: { 1: 0 } } : {},
    );
    assert.match(String((await waitFor(messages, 'error')).error), /live-only/);
    assert.equal(queries.length, before);
    assert(!has(messages, 'subscribed'));
    subscribe(socket, [{ eventType: 'gas_payment', domains: [1] }]);
    assert.deepEqual((await waitFor(messages, 'subscribed')).streams, [
      { domains: [1], eventType: 'gas_payment' },
    ]);
    await waitFor(messages, 'live_start_unavailable');
    await ping(socket, messages);
    assert.equal(queries.length, before + 1);
    assert.match(queries[before], /JOIN scraper_checkpoint/);
    assert(!has(messages, 'event') && !has(messages, 'caught_up'));
    gasPaymentRows.set(id, gasPaymentRow(id, '1'));
    publish(id, 1, 'gas_payment');
    const event = await waitFor(messages, 'event');
    assert.equal(event.rowId, id);
    assert.equal(event.streamCursor, undefined);
    assert.equal(event.legacyMaxStreamCursor, undefined);
    assert.equal(
      record(event.data).origin_tx_hash,
      gasPaymentRows.get(id)?.origin_tx_hash,
    );
    assert(
      queries
        .slice(before)
        .every((sql) => !sql.includes('gas_payment_stream_')),
    );
    await closeAll(socket);
  }
});

const liveStartRow = {
  domain: 1,
  height: '100',
  hash: 'ab'.repeat(32),
  mailbox: '11'.repeat(20),
  merkle_tree_hook: '22'.repeat(32),
  interchain_gas_paymaster: '33'.repeat(32),
};

void it('negotiates by URL and streams only canonical Merkle insertions for one validator domain', async (context) => {
  const validatorQueriesBefore = validatorQueryCount;
  mockQuery(context, (sql, values) =>
    sql.includes('JOIN scraper_checkpoint')
      ? [liveStartRow]
      : fake.queryLive(sql, values),
  );
  const [socket, messages] = open(`${validatorsUrl}?domain=1`);
  rows.set('99', { ...row(hookA), domain: 2 });
  const ready = await waitFor(messages, 'ready');
  assert.deepEqual(ready, {
    type: 'ready',
    domain: 1,
    eventTypes: ['merkle_tree_insertion'],
    historicalStreaming: false,
    liveStartVersion: 1,
  });
  const start = await waitFor(messages, 'live_start');
  assert.deepEqual(types(messages.slice(0, 2)), ['ready', 'live_start']);
  assert.equal(start.height, '100');
  assert.deepEqual(start.streams, [
    {
      eventType: 'merkle_tree_insertion',
      address: `0x${liveStartRow.merkle_tree_hook}`,
    },
  ]);
  publish('99', 2);
  publish('99', 1, 'dispatch');
  publish('1');
  const event = await waitFor(messages, 'event');
  assert.equal(event.eventType, 'merkle_tree_insertion');
  assert.equal(event.domain, 1);
  assert.equal(event.confirmations, undefined);
  await ping(socket, messages);
  assert.equal(count(messages, 'event'), 1);
  assert.equal(await connected('agent'), 0);
  assert.equal(await connected('validators'), 1);
  assert.deepEqual(await gaugeSeries(events, 'validatorSubscriptions'), [
    { labels: { domain: '1', policy: 'canonical' }, value: 1 },
    { labels: { domain: '1', policy: 'custom' }, value: 0 },
  ]);
  assert.equal(
    await gauge(events, 'subscriptions', {
      event_type: 'merkle_tree_insertion',
    }),
    0,
  );
  assert.equal(await gauge(events, 'validatorClientIps'), 1);
  assert.equal(await gauge(events, 'validatorMaxConnectionsPerIp'), 1);
  assert(validatorQueryCount > validatorQueriesBefore);
  await closeAll(socket);
  assert.deepEqual(await gaugeSeries(events, 'validatorSubscriptions'), []);
});

void it('rejects invalid URLs before DB reads and unknown domains before readers', async (context) => {
  const queries: string[] = [];
  mockQuery(context, (sql) => {
    queries.push(sql);
    return [];
  });
  const initialize = context.mock.method(EventSource.prototype, 'subscribe');
  for (const query of [
    '',
    '?domain=1,2',
    '?domain=1&domain=2',
    '?domain=1&blocks=true',
    `?domain=1&${'x'.repeat(1024)}`,
  ]) {
    await upgradeRejected(`${validatorsUrl}${query}`, 400);
    assert.equal(queries.length, 0);
  }
  const [socket, messages] = open(
    `${validatorsUrl}?domain=999&confirmations=0`,
  );
  const closing = closed(socket);
  assert.match(
    String((await waitFor(messages, 'error')).error),
    /Unknown domain 999/,
  );
  assert.equal((await closing).code, 1008);
  assert.equal(queries.length, 1);
  assert.equal(initialize.mock.callCount(), 0);
});

for (const failure of ['unavailable', 'database']) {
  void it(`rejects ${failure} validator confirmation setup without a ready frame`, async (context) => {
    mockQuery(context, (sql) => {
      if (sql.startsWith('SELECT id FROM domain')) return [{ id: 1 }];
      if (failure === 'database') throw new Error('snapshot failed');
      return [];
    });
    const [socket, messages] = open(
      `${validatorsUrl}?domain=1&confirmations=0`,
    );
    const { code } = await closed(socket);
    // Database failure terminates the socket; unavailable policies close with 1008.
    assert.equal(code, failure === 'database' ? 1013 : 1008);
    assert.equal(has(messages, 'error'), failure !== 'database');
    assert(!has(messages, 'ready'));
    assert.equal(await gauge(events, 'validatorPendingSetups'), 0);
    assert.equal(await connected('validators'), 0);
  });
}

void it('rejects validator subscription changes, binary frames, large frames and excessive messages', async () => {
  for (const kind of ['subscribe', 'binary', 'oversized', 'rate']) {
    const [socket, messages] = open(`${validatorsUrl}?domain=1`);
    const closing = closed(socket);
    await waitFor(messages, 'ready');
    if (kind === 'subscribe')
      subscribe(socket, [{ eventType: 'dispatch', domains: [2] }]);
    if (kind === 'binary') socket.send(Buffer.from('{"type":"ping"}'));
    if (kind === 'oversized') socket.send('x'.repeat(1025));
    if (kind === 'rate')
      for (let i = 0; i < 31; i++) socket.send('{"type":"ping"}');
    assert.equal((await closing).code, kind === 'oversized' ? 1009 : 1008);
    assert.equal(count(messages, 'subscribed'), 0);
  }
  await waitUntil(async () => (await connected('validators')) === 0);
});

void it('limits validator IPs and total capacity independently from agents and messages', async () => {
  const endpoint = `${validatorsUrl}?domain=1`;
  const connect = async (ip: string) => {
    const [socket, messages] = open(endpoint, ip);
    await waitFor(messages, 'ready');
    return socket;
  };
  const first = await connect('203.0.113.11');
  for (let i = 1; i < 5; i++) await connect('203.0.113.11');
  await upgradeRejected(endpoint, 429, '203.0.113.11');
  await connect('203.0.113.12');
  await upgradeRejected(endpoint, 503, '203.0.113.13');
  const explorers = Array.from(
    { length: 8 },
    (_, index) => open(messagesUrl, `203.0.113.${index + 10}`)[1],
  );
  await Promise.all(explorers.map((items) => waitFor(items, 'ready')));
  const [, agentMessages] = open(url);
  await waitFor(agentMessages, 'ready');
  // Agents are admitted with the Explorer route at its limit.
  assert.deepEqual(await connections(events), {
    agent: 1,
    messages: 8,
    validators: 6,
  });
  assert.equal(await gauge(events, 'messageClientIps'), 8);
  assert.equal(await gauge(events, 'connectionLimit', { route: 'agent' }), 2);
  assert.equal(
    await gauge(events, 'connectionLimit', { route: 'messages' }),
    8,
  );
  first.close();
  await waitUntil(async () => (await connected('validators')) === 5);
  await connect('203.0.113.11');
  assert.equal(await connected('validators'), 6);
});

void it('bounds setup work after disconnects and recovers capacity without creating readers', async (context) => {
  const [gate, release] = hold();
  const initialize = context.mock.method(EventSource.prototype, 'subscribe');
  const { server, base } = await startServer({
    listen: async () => async () => {},
    queryLive: db.queryLive,
    async queryValidator<T>(sql: string) {
      if (sql.startsWith('SELECT id FROM domain')) {
        await gate;
        return queryRows<T>([{ id: 1 }]);
      }
      return queryRows<T>([]);
    },
  });
  const reserved = () => gauge(server, 'validatorReservedConnections');
  const endpoint = `${base}/validators?domain=1`;
  const pending: WebSocket[] = [];
  for (let i = 0; i < 32; i++) {
    if (i === 8) {
      await closeAll(...pending);
      await upgradeRejected(endpoint, 429, '203.0.113.90');
    }
    const [socket] = open(
      endpoint,
      i < 8 ? '203.0.113.90' : `203.0.113.${100 + i}`,
    );
    pending.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
  }
  assert.equal(await gauge(server, 'validatorPendingSetups'), 32);
  await upgradeRejected(endpoint, 503, '203.0.113.200');
  await closeAll(...pending);
  assert.equal(await reserved(), 32);
  release();
  await waitUntil(async () => (await reserved()) === 0);
  assert.equal(initialize.mock.callCount(), 0);
  const [replacement, frames] = open(endpoint);
  await waitFor(frames, 'ready');
  await closeAll(replacement);
  await waitUntil(async () => (await reserved()) === 0);
});

void it('retains admission capacity until a rejected socket actually closes', async (context) => {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with the socket receiver via .call below.
  const original = WebSocket.prototype.close;
  const delayed: WebSocket[] = [];
  context.mock.method(
    WebSocket.prototype,
    'close',
    function (this: WebSocket, code?: number, reason?: string) {
      if (!this.url && code === 1008) delayed.push(this);
      else original.call(this, code, reason);
    },
  );
  releases.push(() =>
    delayed.splice(0).forEach((socket) => original.call(socket, 1008)),
  );
  const validators: WebSocket[] = [];
  for (let i = 0; i < 6; i++) {
    const [socket, messages] = open(
      `${validatorsUrl}?domain=1`,
      `203.0.113.${80 + i}`,
    );
    validators.push(socket);
    await waitFor(messages, 'ready');
  }
  validators[0].send('{"type":"subscribe"}');
  await waitUntil(() => delayed.length === 1);
  assert.equal(await connected('validators'), 5);
  assert.equal(await gauge(events, 'validatorReservedConnections'), 6);
  await upgradeRejected(`${validatorsUrl}?domain=1`, 503);
});

void it('uses the validator pool for both canonical publication paths', async (context) => {
  const queries: string[] = [];
  mockQuery(
    context,
    (sql, values) => {
      queries.push(sql);
      return sql.includes('JOIN scraper_checkpoint')
        ? [liveStartRow]
        : fake.queryLive(sql, values);
    },
    'queryValidator',
  );
  mockQuery(context, () => {
    throw new Error('Validator-only traffic leaked into live pool');
  });
  const [, messages] = open(`${validatorsUrl}?domain=1`);
  await waitFor(messages, 'ready');
  await waitFor(messages, 'live_start');
  publish('1');
  // The batch timer can't fire before these reads: both settle in microtasks.
  assert.equal(await notificationQueue('validators'), 1);
  assert.equal(await notificationQueue('agent'), 0);
  assert.equal(await notificationQueue('messages'), 0);
  await waitFor(messages, 'event');
  assert.equal(await notificationQueue('validators'), 0);
  messages.length = 0;
  rows.set('987001', { ...row(hookA), block_number: '101' });
  confirm(1, 101);
  await waitFor(messages, 'event');
  assert(queries.some((sql) => sql.includes('notification_id')));
  assert(queries.some((sql) => sql.includes('head_events')));
});

for (const channel of ['scraper_event', 'scraper_head']) {
  void it(`keeps agent publication independent from blocked validator ${channel} reads`, async (context) => {
    const [gate, release] = hold();
    let blocked = false;
    let finished = false;
    mockQuery(
      context,
      async (sql, values) => {
        if (sql.includes('notification_id') || sql.includes('head_events')) {
          blocked = true;
          await gate;
          try {
            return await fake.queryValidator(sql, values);
          } finally {
            finished = true;
          }
        }
        return fake.queryValidator(sql, values);
      },
      'queryValidator',
    );
    const [, validatorMessages] = open(`${validatorsUrl}?domain=1`);
    const [agent, agentMessages] = open(url);
    rows.set('987002', { ...row(hookA), domain: 2, block_number: '101' });
    await waitFor(validatorMessages, 'ready');
    await waitFor(agentMessages, 'ready');
    subscribe(agent, [{ eventType: 'merkle_tree_insertion', domains: [2] }]);
    await waitFor(agentMessages, 'subscribed');
    const send = (domain: number, id: string) =>
      channel === 'scraper_event' ? publish(id, domain) : confirm(domain, 101);
    send(1, '1');
    await waitUntil(() => blocked);
    send(2, '987002');
    const event = await waitFor(agentMessages, 'event');
    assert.equal(event.domain, 2);
    assert.equal(finished, false);
    assert.equal(agent.readyState, WebSocket.OPEN);
    release();
    await waitUntil(() => finished);
  });
}

for (const failure of ['head', 'queue']) {
  void it(`keeps custom validator readers connected after a canonical ${failure} failure`, async (context) => {
    const [gate] = hold();
    let blocked = false;
    let customReads = 0;
    mockQuery(
      context,
      async (sql, values) => {
        if (sql.includes('LEFT JOIN LATERAL')) return [snapshotRow()];
        if (sql.includes('confirmation_events')) {
          customReads++;
          return [];
        }
        if (sql.includes('notification_id') || sql.includes('head_events')) {
          blocked = true;
          if (failure === 'queue') await gate;
          throw new Error('canonical read failed');
        }
        return fake.queryValidator(sql, values);
      },
      'queryValidator',
    );
    const [canonical, canonicalMessages] = open(`${validatorsUrl}?domain=1`);
    const [custom, customMessages] = open(
      `${validatorsUrl}?domain=1&confirmations=0`,
    );
    await Promise.all([
      waitFor(canonicalMessages, 'ready'),
      waitFor(customMessages, 'live_start'),
    ]);
    if (failure === 'head') {
      confirm(1, 11);
    } else {
      publish('1');
      await waitUntil(() => blocked);
      for (let batch = 0; batch < 11; batch++) {
        for (let index = 0; index < 1_000; index++)
          publish(String(500_000 + batch * 1_000 + index));
        await waitUntil(async () => (await notificationQueue('agent')) === 0);
      }
    }
    await waitUntil(() => isClosed(canonical));
    assert.equal(custom.readyState, WebSocket.OPEN);
    advance(1, 11, 10);
    await waitUntil(() => customReads > 0);
    await ping(custom, customMessages);
  });
}

void it('samples a current boundary when joining an advanced shared validator reader', async (context) => {
  let height = '10';
  let reads = 0;
  mockQuery(context, (sql, values) => {
    if (sql.includes('LEFT JOIN LATERAL'))
      return [
        snapshotRow({ height, head_height: height, indexed_height: height }),
      ];
    if (sql.includes('confirmation_events')) {
      reads++;
      return [];
    }
    return fake.queryLive(sql, values);
  });
  const endpoint = `${validatorsUrl}?domain=1&confirmations=0`;
  assert.equal((await waitFor(open(endpoint)[1], 'live_start')).height, '10');
  height = '11';
  advance(1, 11, 10);
  await waitUntil(() => reads === 1);
  const [, messages] = open(endpoint);
  const boundary = await waitFor(messages, 'live_start');
  assert.equal(boundary.height, '11');
  assert.deepEqual(types(messages.slice(0, 2)), ['ready', 'live_start']);
  assert.equal(await gauge(events, 'validatorSourceRanges'), 1);
});

void it('keeps deep public confirmations out of agent windows and read capacity', async (context) => {
  const [blocked] = hold();
  const privateRanges: unknown[][] = [];
  let publicReads = 0;
  const query = (sql: string, values: unknown[]): QueryResultRow[] => {
    if (sql.startsWith('SELECT id FROM domain')) return [{ id: values[0] }];
    if (sql.includes('LEFT JOIN LATERAL'))
      return recordArray(values[0]).map((domain, i) =>
        snapshotRow({
          domain,
          confirmations: recordArray(values[1])[i],
          height: String(1000 - Number(recordArray(values[1])[i])),
          head_height: '1000',
          indexed_height: '1000',
          confirmed_height: '900',
        }),
      );
    if (sql.includes('confirmation_events'))
      return [
        {
          ...row(hookA),
          domain: values[0],
          block_number: values[3],
          frontier_height: values[3],
          frontier_id: values[3],
          block_hash: `\\x${'ab'.repeat(32)}`,
        },
      ];
    return [];
  };
  mockQuery(context, (sql, values) => {
    if (sql.includes('confirmation_events')) privateRanges.push(values);
    return query(sql, values);
  });
  mockQuery(
    context,
    async (sql, values) => {
      if (sql.includes('confirmation_events')) {
        publicReads++;
        await blocked;
      }
      return query(sql, values);
    },
    'queryValidator',
  );
  const [agent, frames] = open(url);
  await waitFor(frames, 'ready');
  subscribe(agent, [
    {
      eventType: 'merkle_tree_insertion',
      domains: [1, 2, 3, 4],
      confirmations: 0,
    },
  ]);
  await waitUntil(() => count(frames, 'live_start') === 4);
  for (const domain of [1, 2, 3, 4])
    await waitFor(
      open(`${validatorsUrl}?domain=${domain}&confirmations=1000`)[1],
      'live_start',
    );
  for (const height of [1001, 1002]) {
    for (const domain of [1, 2, 3, 4])
      advance(domain, height, height - 1, {
        confirmedHeight: '900',
        previousConfirmedHeight: '900',
      });
    await waitUntil(() => count(frames, 'event') === (height - 1000) * 4);
  }
  assert.equal(publicReads, 2, 'only the two public slots are blocked');
  assert.equal(privateRanges.length, 8);
  assert(
    privateRanges.every((values) => Number(values[1]) >= 1000),
    'no public prefix reached the live pool',
  );
  assert.equal(await gauge(events, 'eventSourceRanges'), 4);
  assert.equal(await gauge(events, 'validatorSourceRanges'), 4);
  assert.equal(agent.readyState, WebSocket.OPEN);
});

for (const kind of ['canonical validator', 'public blocks']) {
  void it(`paces ${kind} frames without exhausting agent outbound capacity`, async (context) => {
    const [socket, frames] = open(
      kind === 'canonical validator'
        ? `${validatorsUrl}?domain=1`
        : `${messagesUrl}?blocks=true`,
    );
    const [agent, agentFrames] = open(url);
    await Promise.all([
      waitFor(frames, 'ready'),
      waitFor(agentFrames, 'ready'),
    ]);
    let holdPong = false;
    const completions = delayServerSendCompletions(
      context,
      (frame) =>
        frame.type === 'event' ||
        frame.type === 'block' ||
        (holdPong && frame.type === 'pong'),
    );
    const route = kind === 'canonical validator' ? 'validators' : 'messages';
    for (let i = 0; i < 5; i++) {
      if (kind === 'canonical validator') publish('1');
      else
        head(1, {
          headHeight: String(i + 1),
          indexedHeight: String(i + 1),
          indexedHash: 'ab'.repeat(32),
          confirmedHeight: '0',
          previousConfirmedHeight: '0',
        });
      await waitUntil(async () =>
        i === 0
          ? completions.length === 1
          : (await gauge(events, 'queuedMessages', { route })) === i,
      );
    }
    assert.equal(completions.length, 1, 'one in-flight data frame per socket');
    assert.equal(await gauge(events, 'queuedMessages', { route }), 4);
    await ping(agent, agentFrames);
    assert.equal(agent.readyState, WebSocket.OPEN);
    assert.equal(socket.readyState, WebSocket.OPEN);
    const beforeClose = await gauge(events, 'outboundPendingBytes');
    assert(beforeClose > 0);
    socket.close();
    await waitUntil(
      async () =>
        isClosed(socket) &&
        (await gauge(events, 'queuedMessages', { route })) === 0,
    );
    assert.equal(
      await gauge(events, 'outboundPendingBytes'),
      0,
      'disconnect immediately releases the stalled reservation',
    );
    const lateCallback = completions.shift();
    assert(lateCallback);
    holdPong = true;
    agent.send(JSON.stringify({ type: 'ping' }));
    await waitUntil(() => completions.length === 1);
    const agentReservation = await gauge(events, 'outboundPendingBytes');
    assert(agentReservation > 0);
    lateCallback();
    assert.equal(
      await gauge(events, 'outboundPendingBytes'),
      agentReservation,
      'late callbacks cannot subtract another reservation',
    );
  });
}

void it('shares one custom reader and keeps reading while send completions are stalled', async (context) => {
  let snapshots = 0;
  let reads = 0;
  mockQuery(context, (sql, values) => {
    if (sql.includes('LEFT JOIN LATERAL')) {
      snapshots++;
      return [snapshotRow()];
    }
    if (sql.includes('confirmation_events')) {
      reads++;
      const height = String(values[3]);
      if (height === '12') return [];
      return [
        {
          ...row(hookA),
          block_number: height,
          frontier_height: height,
          frontier_id: String(reads),
          block_hash: `\\x${'ab'.repeat(32)}`,
        },
      ];
    }
    return fake.queryLive(sql, values);
  });
  const endpoint = `${validatorsUrl}?domain=1&confirmations=0`;
  const clients = [open(endpoint), open(endpoint)];
  const messages = clients.map(([, frames]) => frames);
  const completions = delayServerSendCompletions(context);
  await Promise.all(
    messages.map(async (frames) => {
      await waitFor(frames, 'ready');
      await waitFor(frames, 'live_start');
    }),
  );
  assert.equal(snapshots, 2);
  assert.equal(await gauge(events, 'validatorSourceRanges'), 1);
  for (const height of [11, 12]) {
    advance(1, height, height - 1);
    await waitUntil(() => reads === height - 10);
    if (height === 11)
      await Promise.all(messages.map((frames) => waitFor(frames, 'event')));
  }
  assert.equal(reads, 2);
  assert.equal(completions.length, 2);
  completions.splice(0).forEach((complete) => complete());
  await closeAll(...clients.map(([socket]) => socket));
  assert.equal(await gauge(events, 'validatorSourceRanges'), 0);
});

for (const eventType of ['dispatch', 'blocks']) {
  void it(`keeps legacy ${eventType} subscriptions available when a domain is missing`, async (context) => {
    mockQuery(context, (sql, values) =>
      sql.includes('JOIN scraper_checkpoint')
        ? [liveStartRow]
        : fake.queryLive(sql, values),
    );
    const [socket, messages] = open(url);
    await waitFor(messages, 'ready');
    subscribe(socket, [
      { eventType, domains: [1, 999] },
      ...(eventType === 'blocks'
        ? [{ eventType: 'dispatch', domains: [1, 999] }]
        : []),
    ]);
    await waitFor(messages, 'subscribed');
    const unavailable = await waitFor(messages, 'live_start_unavailable');
    assert.equal(unavailable.domain, 999);
    assert(
      messages.some(
        ({ type, domain }) => type === 'live_start' && domain === 1,
      ),
    );
    await ping(socket, messages);
    assert(!has(messages, 'error'));
  });
}

void it('provides quiet-chain live starts and isolates malformed checkpoints without scanning events', async (context) => {
  let queries = 0;
  mockQuery(context, (sql, values) => {
    queries++;
    assert.match(sql, /JOIN scraper_checkpoint/);
    assert.deepEqual(values, [[1, -2, 2]]);
    return [
      liveStartRow,
      { ...liveStartRow, domain: -2, height: '0' },
      { ...liveStartRow, domain: 2, hash: 'ab' },
    ];
  });
  const [socket, messages] = open(url);
  const ready = await waitFor(messages, 'ready');
  assert.equal(ready.liveStartVersion, 1);
  const eventTypes = ['dispatch', 'gas_payment', 'merkle_tree_insertion'];
  subscribe(
    socket,
    eventTypes.map((eventType) => ({ eventType, domains: [1, 4294967294, 2] })),
  );
  await waitFor(messages, 'live_start_unavailable');
  const starts = ofType(messages, 'live_start');
  assert.deepEqual(
    starts,
    [
      { domain: 1, height: '100' },
      { domain: 4294967294, height: '0' },
    ].map((boundary) => ({
      type: 'live_start',
      ...boundary,
      hash: `0x${liveStartRow.hash}`,
      streams: [
        { eventType: 'dispatch', address: `0x${liveStartRow.mailbox}` },
        {
          eventType: 'gas_payment',
          address: `0x${liveStartRow.interchain_gas_paymaster}`,
        },
        {
          eventType: 'merkle_tree_insertion',
          address: `0x${liveStartRow.merkle_tree_hook}`,
        },
      ],
    })),
  );
  assert.deepEqual(messages.at(-1), {
    type: 'live_start_unavailable',
    domain: 2,
    eventTypes,
    reason: 'No healthy live-start scraper checkpoint',
  });
  assert(
    messages.indexOf(await waitFor(messages, 'subscribed')) <
      messages.indexOf(starts[0]),
  );
  assert.equal(queries, 1);
  assert(!has(messages, 'event') && !has(messages, 'caught_up'));
});

void it('applies domain overrides across event types with legacy and canonical fallbacks', async (context) => {
  const snapshots: unknown[][] = [];
  mockQuery(context, (sql, values) => {
    if (sql.includes('LEFT JOIN LATERAL')) {
      snapshots.push(values);
      const domains = values[0];
      assert(Array.isArray(domains));
      return domains.map((domain, index) => ({
        ...liveStartRow,
        domain: Number(domain),
        head_height: '10',
        indexed_height: '10',
        confirmed_height: '5',
        confirmations: Number(recordArray(values[1])[index]),
        height: String(10 - Number(recordArray(values[1])[index])),
      }));
    }
    if (sql.includes('JOIN scraper_checkpoint'))
      return [{ ...liveStartRow, domain: 3, height: '5' }];
    if (sql.includes("encode(indexed_hash, 'hex')"))
      return [
        {
          domain: 1,
          indexed_height: '10',
          head_height: '10',
          confirmed_height: '5',
          hash: liveStartRow.hash,
        },
      ];
    if (sql.includes('confirmation_events')) return [];
    return fake.queryLive(sql, values);
  });
  rows.set('994001', { ...row(hookA, 0), domain: 1 });
  rows.set('994003', { ...row(hookA, 0), domain: 3 });
  const [socket, messages] = open(url);
  const confirmationsByDomain = { 1: 0, 2: 3 };
  const ready = await waitFor(messages, 'ready');
  assert.equal(record(ready.confirmations).byDomain, true);
  subscribe(
    socket,
    [
      ...EVENT_TYPES.map((eventType) => ({
        eventType,
        // Keep canonical filtering regardless of the domain/group order.
        domains: eventType === 'merkle_tree_insertion' ? [3, 2, 1] : [1, 2, 3],
        ...(['dispatch', 'delivery'].includes(eventType)
          ? { confirmations: 2 }
          : {}),
      })),
      { eventType: 'blocks', domains: [1, 2, 3] },
    ],
    { confirmationsByDomain },
  );
  const ack = await waitFor(messages, 'subscribed');
  assert.deepEqual(ack.confirmationsByDomain, confirmationsByDomain);
  await waitUntil(() => count(messages, 'live_start') === 11);
  const starts = ofType(messages, 'live_start');
  assert.equal(
    snapshots.length,
    1,
    'all domain/policy pairs share one snapshot across event types',
  );
  assert.deepEqual(
    snapshots.map((values) => [values[0], values[1]]),
    [
      [
        [1, 2, 3],
        [0, 3, 2],
      ],
    ],
  );
  for (const eventType of EVENT_TYPES) {
    for (const [domain, confirmations] of [
      [1, 0],
      [2, 3],
    ]) {
      assert.equal(
        starts.filter(
          (frame) =>
            frame.domain === domain &&
            frame.confirmations === confirmations &&
            Array.isArray(frame.streams) &&
            frame.streams.some(
              (stream) => record(stream).eventType === eventType,
            ),
        ).length,
        1,
      );
    }
  }
  assert.equal(
    starts.filter((frame) => frame.domain === 3 && frame.confirmations === 2)
      .length,
    2,
  );
  const canonical = starts.filter(
    (frame) => frame.domain === 3 && frame.confirmations === undefined,
  );
  assert.equal(canonical.length, 1);
  assert.deepEqual(canonical[0]?.streams, [
    {
      eventType: 'gas_payment',
      address: `0x${liveStartRow.interchain_gas_paymaster}`,
    },
    {
      eventType: 'merkle_tree_insertion',
      address: `0x${liveStartRow.merkle_tree_hook}`,
    },
  ]);
  const block = await waitFor(messages, 'block');
  assert.equal(block.height, '10');
  assert.equal(block.confirmations, undefined);
  publish('994001', 1);
  publish('994003', 3);
  const event = await waitFor(messages, 'event');
  assert.equal(event.domain, 3);
  assert.equal(event.confirmations, undefined);
  assert(
    !notifiedIds.has('994001'),
    'overridden domains do not also receive canonical publication',
  );
  assert.equal(count(messages, 'event'), 1);
});

void it('batches distinct policies and shares ranges across advisory and custom cursors', async (context) => {
  const snapshots: unknown[][] = [];
  mockQuery(context, (sql, values) => {
    assert.match(sql, /LEFT JOIN LATERAL/);
    snapshots.push(values);
    return recordArray(values[0]).map((domain, index) => ({
      ...liveStartRow,
      domain,
      confirmations: recordArray(values[1])[index],
      head_height: '100',
      indexed_height: '90',
      confirmed_height: '80',
      height: '90',
    }));
  });
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(
    socket,
    EVENT_TYPES.map((eventType) => ({
      eventType,
      domains: [1, 2, 3],
      includeZeroConfirmations: true,
    })),
    { confirmationsByDomain: { 1: 0, 2: 2, 3: 3 } },
  );
  await waitUntil(() => count(messages, 'live_start') === 20);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(snapshots[0], [
    [1, 2, 3, 2, 3],
    [0, 0, 0, 2, 3],
  ]);
  const starts = messages.filter(
    ({ type, confirmations }) => type === 'live_start' && confirmations === 0,
  );
  assert.equal(
    starts.length,
    12,
    'exactly one zero-confirmation boundary per domain/event type',
  );
  for (const eventType of EVENT_TYPES)
    for (const domain of [1, 2, 3])
      assert.equal(
        starts.filter(
          (frame) =>
            frame.domain === domain &&
            record(recordArray(frame.streams)[0]).eventType === eventType,
        ).length,
        1,
      );
});

void it('automatically distinguishes canonical, custom and advisory zero-confirmation boundaries', async (context) => {
  const confirmations: unknown[] = [];
  const ranges: unknown[][] = [];
  mockQuery(context, (sql, values) => {
    if (sql.includes('LEFT JOIN LATERAL')) {
      confirmations.push(...recordArray(values[1]));
      return recordArray(values[1]).map((count) => ({
        ...liveStartRow,
        confirmations: count,
        head_height: '112',
        indexed_height: '110',
        confirmed_height: '100',
        height: count === 2 ? '108' : '110',
        hash: (count === 2 ? 'cd' : 'ef').repeat(32),
      }));
    }
    if (sql.includes('JOIN scraper_checkpoint')) return [liveStartRow];
    if (sql.includes('confirmation_events')) {
      ranges.push(values);
      return [];
    }
    throw new Error(`Unexpected boundary query: ${sql}`);
  });
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(socket, [
    {
      eventType: 'merkle_tree_insertion',
      domains: [1],
      confirmations: 2,
      includeZeroConfirmations: true,
    },
    { eventType: 'dispatch', domains: [1] },
  ]);
  await waitUntil(() => count(messages, 'live_start') === 3);
  const starts = ofType(messages, 'live_start');
  assert.deepEqual(
    starts.map(({ confirmations, height, hash, streams }) => ({
      confirmations,
      height,
      hash,
      streams,
    })),
    [
      {
        confirmations: 2,
        height: '108',
        hash: `0x${'cd'.repeat(32)}`,
        streams: [
          {
            eventType: 'merkle_tree_insertion',
            address: `0x${liveStartRow.merkle_tree_hook}`,
          },
        ],
      },
      {
        confirmations: 0,
        height: '110',
        hash: `0x${'ef'.repeat(32)}`,
        streams: [
          {
            eventType: 'merkle_tree_insertion',
            address: `0x${liveStartRow.merkle_tree_hook}`,
          },
        ],
      },
      {
        confirmations: undefined,
        height: '100',
        hash: `0x${liveStartRow.hash}`,
        streams: [
          { eventType: 'dispatch', address: `0x${liveStartRow.mailbox}` },
        ],
      },
    ],
  );
  assert.deepEqual(confirmations, [2, 0]);
  assert.deepEqual(
    ranges.map((values) => [values[1], values[3]]),
    [['108', '110']],
  );
  assert(
    messages.indexOf(await waitFor(messages, 'subscribed')) <
      messages.indexOf(starts[0]),
  );
});

for (const rollback of [false, true]) {
  void it(`shares a custom snapshot across all event types${rollback ? ' and refreshes it after a setup rollback' : ''}`, async (context) => {
    const [held, release] = hold();
    let queries = 0;
    mockQuery(context, async (sql) => {
      assert.match(sql, /LEFT JOIN LATERAL/);
      const first = ++queries === 1;
      if (first) await held;
      return [
        {
          ...liveStartRow,
          confirmations: 2,
          height: rollback && !first ? '99' : '100',
          head_height: rollback && !first ? '101' : '102',
          indexed_height: rollback && !first ? '99' : '100',
          confirmed_height: '90',
          hash: (rollback && !first ? 'cd' : 'ab').repeat(32),
        },
      ];
    });
    const [socket, messages] = open(url);
    await waitFor(messages, 'ready');
    subscribe(
      socket,
      ['dispatch', 'delivery', 'gas_payment', 'merkle_tree_insertion'].map(
        (eventType) => ({ eventType, domains: [1], confirmations: 2 }),
      ),
    );
    await waitUntil(() => queries === 1);
    if (rollback)
      advance(1, 99, 100, {
        headHeight: '101',
        confirmedHeight: '90',
        previousConfirmedHeight: '90',
      });
    await nextTurn();
    release();
    await waitUntil(() => count(messages, 'live_start') === 4);
    assert.equal(queries, rollback ? 2 : 1);
    assert(
      ofType(messages, 'live_start').every(
        ({ height, hash, confirmations }) =>
          height === (rollback ? '99' : '100') &&
          hash === `0x${(rollback ? 'cd' : 'ab').repeat(32)}` &&
          confirmations === 2,
      ),
    );
    assert.equal(socket.readyState, WebSocket.OPEN);
  });
}

void it('keeps custom streams without retained checkpoints unavailable, never canonical', async (context) => {
  mockQuery(context, (sql) => {
    assert.match(sql, /LEFT JOIN LATERAL/);
    return [
      {
        domain: 1,
        head_height: '120',
        indexed_height: '110',
        confirmed_height: '100',
        confirmations: 30,
        height: null,
      },
    ];
  });
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(socket, [
    { eventType: 'merkle_tree_insertion', domains: [1], confirmations: 30 },
  ]);
  const unavailable = await waitFor(messages, 'live_start_unavailable');
  assert.equal(unavailable.confirmations, 30);
  assert.equal(unavailable.domain, 1);
  assert(!has(messages, 'live_start'));
  assert.equal(socket.readyState, WebSocket.OPEN);
});

void it('registers live delivery before reading the boundary and resamples on reconnect', async (context) => {
  const [held, release] = hold();
  let queries = 0;
  mockQuery(context, async (sql, values) => {
    if (!sql.includes('JOIN scraper_checkpoint'))
      return fake.queryLive(sql, values);
    const height = ++queries === 1 ? '100' : '101';
    await held;
    return [{ ...liveStartRow, height }];
  });
  rows.set('9021', { ...row(hookA, 1), block_number: '101' });
  for (const height of ['100', '101']) {
    const [socket, messages] = open(url);
    await waitFor(messages, 'ready');
    subscribe(socket, [{ eventType: 'merkle_tree_insertion', domains: [1] }]);
    await waitFor(messages, 'subscribed');
    if (height === '100') {
      await waitUntil(() => queries === 1);
      publish('9021');
      await waitFor(messages, 'event');
      assert(!has(messages, 'live_start'));
      release();
    }
    const start = await waitFor(messages, 'live_start');
    assert.equal(start.height, height);
    if (height === '100') {
      assert(
        messages.indexOf(await waitFor(messages, 'event')) <
          messages.indexOf(start),
      );
    }
    await closeAll(socket);
  }
  assert.equal(queries, 2);
});

void it('closes a failed boundary snapshot without claiming a live start', async (context) => {
  mockQuery(context, () => {
    throw new Error('snapshot failed');
  });
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(socket, [{ eventType: 'dispatch', domains: [1] }]);
  await waitUntil(() => isClosed(socket));
  assert(!has(messages, 'live_start'));
  assert(has(messages, 'subscribed'));
});

for (const route of ['agents', 'messages']) {
  void it(`${route} cancels confirmation setup when disconnected during the block snapshot`, async (context) => {
    const [held, release] = hold();
    let snapshotStarted = false;
    mockQuery(context, async (sql) => {
      assert(sql.includes("encode(indexed_hash, 'hex')"));
      snapshotStarted = true;
      await held;
      return [];
    });
    const initialize = context.mock.method(EventSource.prototype, 'subscribe');
    const [socket, messages] = open(
      route === 'agents'
        ? url
        : `${messagesUrl}?blocks=true&confirmations=0&domains=1`,
    );
    if (route === 'agents') {
      await waitFor(messages, 'ready');
      subscribe(socket, [
        { eventType: 'blocks', domains: [1] },
        { eventType: 'dispatch', domains: [1], confirmations: 0 },
      ]);
    }
    await waitUntil(
      () => snapshotStarted && socket.readyState === WebSocket.OPEN,
    );
    if (route === 'messages')
      assert.equal(await gauge(events, 'messagePendingSetups'), 1);
    await closeAll(socket);
    await waitUntil(
      async () =>
        (await connected('agent')) === 0 && (await connected('messages')) === 0,
    );
    if (route === 'messages')
      assert.equal(await gauge(events, 'messagePendingSetups'), 1);
    release();
    // Let all async setup continuations finish after the held query resolves.
    await nextTurn();
    if (route === 'messages')
      assert.equal(await gauge(events, 'messagePendingSetups'), 0);
    assert.equal(initialize.mock.callCount(), 0);
    assert(!has(messages, 'subscribed'));
  });

  void it(`${route} streams opt-in block snapshots, progress and replacement heads`, async (context) => {
    const [held, release] = hold();
    let snapshotStarted = false;
    mockQuery(context, async (sql, values) => {
      if (!sql.includes("encode(indexed_hash, 'hex')"))
        return fake.queryLive(sql, values);
      snapshotStarted = true;
      if (route === 'agents') assert.deepEqual(values, [[1]]);
      await held;
      return [
        {
          domain: 1,
          indexed_height: '100',
          head_height: '101',
          hash: 'ab'.repeat(32),
          confirmed_height: '90',
        },
        {
          domain: 3,
          confirmed_height: '90',
          indexed_height: '100',
          head_height: '101',
          hash: 'ab',
        },
      ];
    });
    const [socket, messages] = open(
      route === 'agents' ? url : `${messagesUrl}?blocks=true`,
    );
    const block = (
      domain: number,
      height: string,
      hash = 'cd'.repeat(32),
      headHeight = height,
    ): void =>
      head(domain, {
        indexedHeight: height,
        indexedHash: hash,
        headHeight,
        confirmedHeight: '90',
      });
    if (route === 'agents') {
      await waitFor(messages, 'ready');
      subscribe(socket, [
        { eventType: 'blocks', domains: [1] },
        { eventType: 'delivery' },
      ]);
    }
    await waitUntil(() => snapshotStarted);
    // A rollback arriving during snapshot loading must win over that snapshot.
    block(1, '99');
    assert.equal(has(messages, 'block'), false);
    release();
    const first = await waitFor(messages, 'block');
    assert.deepEqual(first, {
      type: 'block',
      domain: 1,
      height: '99',
      hash: `0x${'cd'.repeat(32)}`,
      headHeight: '99',
    });
    assert(
      messages.findIndex(
        ({ type }) => type === (route === 'agents' ? 'subscribed' : 'ready'),
      ) < messages.indexOf(first),
    );
    block(1, '99'); // Duplicate status notification, not a new head.
    block(1, '99', 'ef'.repeat(32)); // Same-height replacement.
    await waitUntil(() => count(messages, 'block') === 2);
    block(1, '100', 'ab'.repeat(32), '103');
    await waitUntil(() => count(messages, 'block') === 3);
    block(1, '98');
    await waitUntil(() => count(messages, 'block') === 4);
    assert.equal(messages.at(-1)?.height, '98');
    block(2, '100');
    if (route === 'agents') {
      await ping(socket, messages);
      assert.equal(
        messages.some(
          (message) => message.type === 'block' && message.domain === 2,
        ),
        false,
      );
      subscribe(socket, [{ eventType: 'blocks' }]);
      assert.match(
        String((await waitFor(messages, 'error')).error),
        /Already subscribed/,
      );
    } else {
      await waitUntil(() =>
        messages.some(
          (message) => message.type === 'block' && message.domain === 2,
        ),
      );
    }
  });
}

void it('bounds unfinished message setups per IP after disconnects', async (context) => {
  const [held, release] = hold();
  mockQuery(context, async () => {
    await held;
    return [];
  });
  const pending = () => gauge(events, 'messagePendingSetups');
  const ip = '203.0.113.90';
  const endpoint = `${messagesUrl}?blocks=true`;
  const setups = [open(endpoint, ip)[0], open(endpoint, ip)[0]];
  await waitUntil(async () => (await pending()) === 2);
  const { code, reason } = await closed(open(endpoint, ip)[0]);
  assert.equal(code, 1008);
  assert.match(reason, /Maximum setups per client reached/);

  await closeAll(...setups);
  assert.equal(await pending(), 2);
  release();
  await waitUntil(async () => (await pending()) === 0);
});

void it('does not send block heads or query snapshots without opting in', async (context) => {
  mockQuery(context, () => {
    throw new Error('Unexpected snapshot query');
  });
  const [, messages] = open(messagesUrl);
  const ready = await waitFor(messages, 'ready');
  assert.deepEqual(ready.eventTypes, ['message_upsert']);
  head(1, {
    confirmedHeight: '90',
    indexedHeight: '100',
    indexedHash: 'ab'.repeat(32),
    headHeight: '101',
  });
  await sleep(20);
  assert.equal(has(messages, 'block'), false);
});

for (const { kind, error, subscription } of [
  { kind: 'query', error: /Expected confirmations/, subscription: undefined },
  {
    kind: 'unavailable',
    error: /Custom confirmations unavailable/,
    subscription: {
      streams: [{ eventType: 'dispatch', confirmations: 0, domains: [1] }],
      fields: {},
    },
  },
  {
    kind: 'domain override',
    error: /Custom confirmations unavailable for domain 999/,
    subscription: {
      streams: [{ eventType: 'dispatch', domains: [999] }],
      fields: { confirmationsByDomain: { 999: 0 } },
    },
  },
]) {
  void it(`reports ${kind} confirmation negotiation errors before closing with 1008`, async (context) => {
    if (subscription) mockQuery(context, () => []);
    const [socket, messages] = open(
      subscription ? url : `${messagesUrl}?confirmations=-1&domains=1`,
    );
    const closing = closed(socket);
    if (subscription) {
      await waitFor(messages, 'ready');
      subscribe(socket, subscription.streams, subscription.fields);
    }
    assert.match(String((await waitFor(messages, 'error')).error), error);
    assert.equal((await closing).code, 1008);
    assert.equal(has(messages, 'subscribed'), false);
  });
}

for (const available of [false, true]) {
  void it(`preserves canonical live events with ${available ? 'partial' : 'no'} advisory near-head coverage`, async (context) => {
    const reads: unknown[][] = [];
    mockQuery(context, (sql, values) => {
      if (isHeadSnapshot(sql))
        return available
          ? [
              {
                domain: 1,
                confirmations: 0,
                head_height: '10',
                indexed_height: '10',
                confirmed_height: '5',
              },
            ]
          : [];
      if (sql.includes('confirmation_events')) {
        reads.push(values);
        return [
          {
            ...row(hookA, 1),
            block_number: '11',
            frontier_id: '2',
            frontier_height: '11',
          },
        ];
      }
      return fake.queryLive(sql, values);
    });
    const [socket, messages] = open(url);
    await waitFor(messages, 'ready');
    subscribe(socket, [
      {
        eventType: 'merkle_tree_insertion',
        includeZeroConfirmations: true,
        domains: [1, 2],
      },
    ]);
    const ack = await waitFor(messages, 'subscribed');
    assert(Array.isArray(ack.streams));
    assert.equal(record(ack.streams[0]).includeZeroConfirmations, true);
    publish('2');
    const canonical = await waitFor(messages, 'event');
    assert.equal(canonical.confirmations, undefined);
    assert.equal(canonical.domain, 1);
    for (const domain of [1, 2]) advance(domain, 11, 10);
    if (available) {
      await waitUntil(() =>
        messages.some(
          ({ type, confirmations }) => type === 'event' && confirmations === 0,
        ),
      );
      assert.deepEqual(
        reads.map((values) => values[0]),
        [1],
      );
    } else {
      await sleep(150);
      assert.deepEqual(reads, []);
    }
    assert.equal(has(messages, 'error'), false);
    assert.equal(socket.readyState, WebSocket.OPEN);
  });
}

void it('acknowledges all subscriptions before canonical events or custom rollbacks', async (context) => {
  const [held, release] = hold();
  let snapshots = 0;
  mockQuery(context, async (sql, values) => {
    if (isHeadSnapshot(sql)) {
      snapshots++;
      if (snapshots === 1) await held;
      return recordArray(values[1]).map((confirmations) => ({
        domain: 1,
        confirmations,
        head_height: '10',
        indexed_height: '10',
        confirmed_height: '5',
      }));
    }
    if (sql.includes('confirmation_events')) return [];
    return fake.queryLive(sql, values);
  });
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(socket, [
    { eventType: 'merkle_tree_insertion' },
    {
      eventType: 'dispatch',
      confirmations: 0,
      domains: [1],
      includeZeroConfirmations: true,
    },
    { eventType: 'gas_payment', confirmations: 1, domains: [1] },
  ]);
  await waitUntil(() => snapshots === 1);
  advance(1, 9, 10, { previousConfirmedHeight: '5' });
  publish('1');
  await sleep(150);
  assert.deepEqual(types(messages), ['ready']);
  release();
  await waitFor(messages, 'subscribed');
  assert.equal(snapshots, 2); // One batch plus the rollback snapshot retry.
  publish('1');
  await waitFor(messages, 'event');
  assert.deepEqual(types(messages.slice(0, 2)), ['ready', 'subscribed']);
});

void it('publishes other domains during a stalled shared scan and starts new browsers at the current head', async (t) => {
  const [gate, release] = hold();
  let snapshots = 0;
  const scans: number[] = [];
  const id = (d: number) => '\\x' + String(d).repeat(64);
  mockQuery(t, async (sql, values) => {
    if (
      sql.includes('FROM scraper_head') &&
      !sql.includes('live_message_facts')
    ) {
      snapshots++;
      return [1, 2].map((domain) => ({
        domain,
        head_height: '10',
        indexed_height: '10',
        confirmed_height: '5',
      }));
    }
    if (sql.includes('confirmation_messages')) {
      const domain = Number(values[0]);
      scans.push(domain);
      if (domain === 1) await gate;
      return [{ id: '1', height: '11', source: 0, msg_id: id(domain) }];
    }
    if (sql.includes('live_message_facts'))
      return stringArray(values[0]).map((msg_id) => ({
        msg_id,
        origin_domain_id: msg_id === id(1) ? 1 : 2,
        destination_domain_id: 3,
        origin_block_height: '11',
        payment_buckets: null,
      }));
    assert.fail(sql);
  });
  const endpoint = messagesUrl + '?confirmations=0&domains=1,2';
  const [first, frames] = open(endpoint);
  await waitFor(frames, 'ready');
  advance(1, 11, 10);
  await waitUntil(() => scans.includes(1));
  const [second, joined] = open(endpoint);
  await waitFor(joined, 'ready');
  advance(2, 11, 10);
  for (const items of [frames, joined])
    assert.equal((await waitFor(items, 'message_upsert')).domain, 2);
  release();
  await waitUntil(() =>
    frames.some((f) => f.type === 'message_upsert' && f.domain === 1),
  );
  assert.deepEqual(scans, [1, 2]);
  assert.equal(snapshots, 1);
  assert.equal(count(joined, 'message_upsert'), 1);
  first.terminate();
  second.terminate();
});

void it('shares equivalent Explorer enrichment and invalidates it after rollback', async (context) => {
  let queries = 0;
  mockQuery(context, (sql) => {
    if (isHeadSnapshot(sql))
      return [
        {
          domain: 1,
          head_height: '9',
          indexed_height: '9',
          confirmed_height: '5',
        },
      ];
    if (sql.includes('confirmation_messages')) return [];
    if (sql.includes('live_message_facts')) {
      queries++;
      return [
        {
          msg_id: msgId,
          origin_domain_id: 1,
          destination_domain_id: 2,
          origin_block_height: '6',
          // The domain 1 payment at 9 is the fact the rollback removes.
          payment_buckets: [
            { domain: 1, height: '9', count: '1', payment: '0', gas: '0' },
            { domain: 3, height: null, count: '1', payment: '0', gas: '0' },
          ],
        },
      ];
    }
    throw new Error(`Unexpected shared enrichment query: ${sql}`);
  });
  const messages = ['1,2', '2,1'].map(
    (domains) =>
      open(
        `${messagesUrl}?confirmations=0&domains=${domains}&messageIds=0x${msgId.slice(2)}`,
      )[1],
  );
  await Promise.all(messages.map((frames) => waitFor(frames, 'ready')));
  explore();
  await Promise.all(
    messages.map((frames) => waitFor(frames, 'message_upsert')),
  );
  assert.equal(queries, 1);
  assert(
    messages.every(
      (frames) => !('payment_domain_ids' in record(frames.at(-1)?.data)),
    ),
  );
  advance(1, 8, 9, { previousConfirmedHeight: '5' });
  await waitUntil(() =>
    messages.every((frames) => count(frames, 'message_upsert') === 2),
  );
  assert.equal(queries, 2);
  messages.forEach((frames) =>
    assert.deepEqual(types(frames), [
      'ready',
      'message_upsert',
      'rollback',
      'message_upsert',
    ]),
  );
});

void it('keeps a socket open when a shallow rollback follows 2,000+ provisional rows', async (context) => {
  // 1,050 rows at each of heights 11 and 12 fit the queue per head; 10 rows at
  // 13 are the only ones a rollback to 12 can change.
  const changes = [11n, 12n, 13n].flatMap((height) =>
    Array.from({ length: height === 13n ? 10 : 1_050 }, (_, i) => ({
      height,
      id: BigInt(Number(height) * 10_000 + i),
    })),
  );
  const msg = (id: bigint) => `\\x${id.toString(16).padStart(64, '0')}`;
  let indexed = 10n;
  let factIds = 0;
  mockQuery(context, (sql, values) => {
    if (isHeadSnapshot(sql))
      return [
        {
          domain: 1,
          head_height: '10',
          indexed_height: '10',
          confirmed_height: '5',
        },
      ];
    if (sql.includes('confirmation_messages')) {
      const [height, id, through, limit] = [1, 3, 4, 5].map((i) =>
        BigInt(String(values[i])),
      );
      return changes
        .filter(
          (c) =>
            c.height <= through &&
            c.height <= indexed &&
            (c.height > height || (c.height === height && c.id > id)),
        )
        .slice(0, Number(limit))
        .map((c) => ({
          height: String(c.height),
          source: 0,
          id: String(c.id),
          msg_id: msg(c.id),
        }));
    }
    if (sql.includes('live_message_facts')) {
      const ids = recordArray(values[0]).map(String);
      factIds += ids.length;
      return changes
        .filter((c) => c.height <= indexed && ids.includes(msg(c.id)))
        .map((c) => ({
          msg_id: msg(c.id),
          origin_domain_id: 1,
          destination_domain_id: 2,
          origin_block_height: String(c.height),
          origin_tx_id: '1',
          payment_buckets: null,
        }));
    }
    throw new Error(`Unexpected rollback burst query: ${sql}`);
  });
  const [socket, messages] = open(`${messagesUrl}?confirmations=0&domains=1`);
  const move = (height: bigint, previous: bigint) => {
    indexed = height;
    advance(1, Number(height), Number(previous), {
      previousConfirmedHeight: '5',
    });
  };
  await waitFor(messages, 'ready');
  for (const [height, total] of [
    [11n, 1_050],
    [12n, 2_100],
    [13n, 2_110],
  ] as const) {
    move(height, height - 1n);
    await waitUntil(() => count(messages, 'message_upsert') === total, 500);
  }
  factIds = 0;
  move(12n, 13n);
  await waitFor(messages, 'rollback');
  await waitUntil(() => factIds === 10, 500);
  await sleep(50);
  assert.equal(count(messages, 'message_upsert'), 2_110);
  assert.equal(socket.readyState, WebSocket.OPEN);
});

for (const { eventType, byDomain } of [
  ...EVENT_TYPES,
  'messages',
  'validators',
].flatMap((eventType) =>
  (eventType === 'messages' || eventType === 'validators'
    ? [false]
    : [false, true]
  ).map((byDomain) => ({
    eventType,
    byDomain,
  })),
)) {
  void it(`streams custom ${eventType} with ${byDomain ? 'domain overrides' : 'confirmations'}, rollback, and replacements`, async (context) => {
    const hasAdvisory = eventType !== 'messages' && eventType !== 'validators';
    const completions = delayServerSendCompletions(context);
    let replacement = false;
    const targets: bigint[] = [];
    mockQuery(context, (sql, values) => {
      if (sql.startsWith('SELECT id FROM domain')) return [{ id: 1 }];
      if (isHeadSnapshot(sql))
        return (
          sql.includes('LEFT JOIN LATERAL')
            ? recordArray(values[1])
            : [undefined]
        ).map((confirmations) => ({
          domain: 1,
          confirmations,
          head_height: '11',
          indexed_height: '9',
          confirmed_height: '5',
        }));
      const messageId = `\\x${(replacement ? '02' : '01').repeat(32)}`;
      const data = {
        id: '1',
        domain: 1,
        origin: 1,
        destination: 2,
        destination_domain: 2,
        origin_domain: 1,
        origin_mailbox: hookA,
        nonce: 0,
        msg_id: messageId,
      };
      if (
        sql.includes('confirmation_events') ||
        sql.includes('confirmation_messages')
      ) {
        const explorer = sql.includes('confirmation_messages');
        const after = BigInt(String(values[1]));
        const id = BigInt(String(values[explorer ? 3 : 2]));
        const through = BigInt(String(values[explorer ? 4 : 3]));
        targets.push(through);
        if (through < 10n || after > 10n || (after === 10n && id >= 1n))
          return [];
        if (explorer)
          return [{ height: '10', source: 0, id: '1', msg_id: messageId }];
        if (eventType === 'merkle_tree_insertion' || eventType === 'validators')
          return [
            {
              domain: 1,
              merkle_tree_hook: hookA,
              leaf_index: 0,
              message_id: messageId,
              block_number: '10',
              block_hash: `\\x${(replacement ? '09' : '08').repeat(32)}`,
              frontier_id: '1',
              frontier_height: '10',
            },
          ];
        const projected: Record<string, unknown> = {
          ...data,
          frontier_id: '1',
          frontier_height: '10',
        };
        if (eventType === 'delivery' || eventType === 'gas_payment')
          delete projected.block_number;
        return [projected];
      }
      if (sql.includes('live_message_facts'))
        return [
          {
            msg_id: messageId,
            origin_block_height: '10',
            payment_buckets: null,
            origin_domain_id: 1,
            destination_domain_id: 2,
          },
        ];
      throw new Error(`Unexpected custom stream query: ${sql}`);
    });
    const [socket, messages] = open(
      eventType === 'messages'
        ? `${messagesUrl}?confirmations=2&domains=1,2`
        : eventType === 'validators'
          ? `${validatorsUrl}?domain=1&confirmations=2`
          : url,
    );
    const move = (headHeight: number, indexed: number, previous: number) =>
      advance(1, indexed, previous, {
        headHeight: String(headHeight),
        previousConfirmedHeight: '5',
      });
    const replaced = (message: Record<string, unknown>) =>
      message.data &&
      (record(message.data).msg_id ?? record(message.data).message_id) ===
        `\\x${'02'.repeat(32)}`;
    const ready = await waitFor(messages, 'ready');
    if (eventType === 'messages') {
      assert.deepEqual(ready.customDomains, [1]);
      assert.deepEqual(ready.canonicalDomains, [2]);
    }
    if (hasAdvisory) {
      subscribe(
        socket,
        [
          {
            eventType,
            confirmations: byDomain ? 100 : 2,
            domains: [1],
            includeZeroConfirmations: true,
          },
        ],
        byDomain ? { confirmationsByDomain: { 1: 2 } } : {},
      );
      const ack = await waitFor(messages, 'subscribed');
      assert(Array.isArray(ack.streams));
      assert.equal(record(ack.streams[0]).includeZeroConfirmations, true);
    }
    move(11, 10, 9);
    if (hasAdvisory) {
      const zero = await waitFor(messages, 'event');
      assert.equal(zero.confirmations, 0);
      assert.equal(zero.height, '10');
      await waitUntil(() => completions.length === 1);
      completions.shift()?.();
      messages.length = 0;
      targets.length = 0;
    } else {
      await nextTurn();
      assert.equal(completions.length, 0, 'height 10 needs head 12');
    }
    move(12, 10, 10);
    move(13, 10, 10);
    assert.deepEqual(targets, []); // Forward heads wait for the shared batch.
    const frame = await waitFor(
      messages,
      eventType === 'messages' ? 'message_upsert' : 'event',
    );
    assert.deepEqual(targets, hasAdvisory ? [] : [10n]);
    assert.equal(frame.height, '10');
    assert.equal(frame.confirmations, 2);
    assert.equal(record(frame.data).frontier_height, undefined);
    if (eventType === 'merkle_tree_insertion' || eventType === 'validators') {
      assert.equal(frame.blockHash, `\\x${'08'.repeat(32)}`);
      assert.equal(record(frame.data).block_hash, undefined);
    }
    await waitUntil(() => completions.length === 1);
    move(11, 9, 10);
    // Every shared feed preserves event/rollback order in a per-socket FIFO.
    completions.shift()?.();
    const rollback = await waitFor(messages, 'rollback');
    assert.equal(rollback.fromHeight, '10');
    assert.equal(rollback.toHeight, '9');
    if (hasAdvisory) {
      await waitUntil(() => count(messages, 'rollback') === 2);
      assert.deepEqual(
        ofType(messages, 'rollback')
          .map(({ confirmations }) => confirmations)
          .sort(),
        [0, 2],
      );
    }
    replacement = true;
    move(12, 10, 9);
    completions.shift()?.();
    await waitUntil(() => messages.some(replaced));
    if (hasAdvisory) {
      await waitUntil(() => completions.length > 0);
      completions.shift()?.();
      await waitUntil(() => messages.filter(replaced).length === 2);
    }
    if (eventType === 'merkle_tree_insertion' || eventType === 'validators')
      assert.equal(messages.at(-1)?.blockHash, `\\x${'09'.repeat(32)}`);
    assert.equal(socket.readyState, WebSocket.OPEN);
  });
}

for (const supported of [true, false]) {
  void it(`keeps canonical Explorer updates in a ${supported ? 'mixed' : 'canonical-only'} confirmation subscription`, async (context) => {
    const queries: unknown[][] = [];
    mockQuery(context, (sql, values) => {
      if (isHeadSnapshot(sql))
        return supported
          ? [
              {
                domain: 1,
                head_height: '11',
                indexed_height: '9',
                confirmed_height: '5',
              },
            ]
          : [];
      if (sql.includes('live_message_facts')) {
        queries.push(values);
        return [
          {
            msg_id: msgId,
            origin_domain_id: 2,
            destination_domain_id: 3,
            origin_block_height: '1',
            delivery_domain: 3,
            delivery_height: null,
            payment_buckets: null,
          },
          {
            origin_block_height: '1',
            payment_buckets: null,
            msg_id: 'unrelated',
            origin_domain_id: 3,
            destination_domain_id: 4,
          },
        ];
      }
      throw new Error(`Unexpected mixed subscription query: ${sql}`);
    });
    const [socket, messages] = open(
      `${messagesUrl}?confirmations=2&domains=1,2`,
    );
    const ready = await waitFor(messages, 'ready');
    assert.deepEqual(ready.customDomains, supported ? [1] : []);
    assert.deepEqual(ready.canonicalDomains, supported ? [2] : [1, 2]);
    explore();
    const upsert = await waitFor(messages, 'message_upsert');
    assert.equal(record(upsert.data).msg_id, msgId);
    assert.equal(record(upsert.data).is_delivered, true);
    assert.deepEqual(queries, [[[msgId]]]);
    assert.equal(count(messages, 'message_upsert'), 1);
    assert.equal(socket.readyState, WebSocket.OPEN);
  });
}

void it('normalizes signed domains and excludes events outside subscribed domains', async () => {
  const signedDomain = -846_819_108;
  const unsignedDomain = 3_448_148_188;
  const ids = {
    delivery: '9002',
    dispatch: '9001',
    gas_payment: '9003',
    merkle_tree_insertion: '9004',
  } as const;
  const [socket, messages] = open(url);
  const [excluded, excludedMessages] = open(url);

  await waitFor(excludedMessages, 'ready');
  subscribe(
    excluded,
    Object.keys(ids).map((eventType) => ({ eventType, domains: [1] })),
  );
  await waitFor(excludedMessages, 'subscribed');
  await waitFor(messages, 'ready');
  subscribe(
    socket,
    Object.keys(ids).map((eventType) => ({
      domains: [unsignedDomain],
      eventType,
    })),
  );
  await waitFor(messages, 'subscribed');

  dispatchRows.set(ids.dispatch, {
    destination_domain: signedDomain,
    id: ids.dispatch,
    msg_body: '\\x',
    msg_id: msgId,
    nonce: 1,
    origin_block_hash: `\\x${'02'.repeat(32)}`,
    origin_block_height: '1',
    origin_domain: signedDomain,
    origin_mailbox: hookA,
    origin_tx_hash: `\\x${'03'.repeat(64)}`,
    recipient: hookB,
    sender: hookA,
    time_created: new Date(0).toISOString(),
  });
  deliveryRows.set(ids.delivery, {
    destination_mailbox: hookB,
    destination_tx_id: `\\x${'04'.repeat(32)}`,
    domain: signedDomain,
    msg_id: msgId,
    sequence: '1',
    time_created: new Date(0).toISOString(),
  });
  gasPaymentRows.set(ids.gas_payment, {
    ...gasPaymentRow(ids.gas_payment, '1'),
    destination: signedDomain,
    domain: signedDomain,
    origin: signedDomain,
  });
  rows.set(ids.merkle_tree_insertion, {
    ...row(hookA),
    domain: signedDomain,
  });

  for (const [index, [eventType, id]] of Object.entries(ids).entries()) {
    publish(id, signedDomain, eventType);
    await waitUntil(() => count(messages, 'event') === index + 1);
  }

  const event = (eventType: string) => {
    const message = messages.find(
      (item) => item.type === 'event' && item.eventType === eventType,
    );
    assert(message);
    assert.equal(message.domain, unsignedDomain);
    return record(message.data);
  };
  assert.deepEqual(
    {
      destination_domain: event('dispatch').destination_domain,
      origin_domain: event('dispatch').origin_domain,
    },
    { destination_domain: unsignedDomain, origin_domain: unsignedDomain },
  );
  assert.equal(event('delivery').domain, unsignedDomain);
  assert.deepEqual(
    {
      destination: event('gas_payment').destination,
      domain: event('gas_payment').domain,
      origin: event('gas_payment').origin,
    },
    {
      destination: unsignedDomain,
      domain: unsignedDomain,
      origin: unsignedDomain,
    },
  );
  assert.equal(event('merkle_tree_insertion').domain, unsignedDomain);
  await ping(excluded, excludedMessages);
  assert(!has(excludedMessages, 'event'));
});

void it('accepts fleet-sized agent subscriptions without raising the Explorer payload limit', async () => {
  const { base } = await startServer(
    {
      ...db,
      async listen() {
        return async () => undefined;
      },
    },
    {
      maxAgentClients: 1,
      maxBufferedBytes: 65_536,
      maxExplorerClients: 1,
      maxTotalBufferedBytes: 65_536,
    },
  );
  const [agent, agentMessages] = open(`${base}/agents`);
  const [explorer, explorerMessages] = open(
    `${base}/messages`,
    '203.0.113.100',
  );

  await Promise.all([
    waitFor(agentMessages, 'ready'),
    waitFor(explorerMessages, 'ready'),
  ]);
  const subscription = JSON.stringify({
    streams: [
      {
        domains: Array.from({ length: 1_000 }, (_, domain) => domain + 1_000),
        eventType: 'dispatch',
      },
    ],
    type: 'subscribe',
  });
  assert(Buffer.byteLength(subscription) > 4_096);
  agent.send(subscription);
  await waitFor(agentMessages, 'subscribed');
  assert.equal(agent.readyState, WebSocket.OPEN);

  explorer.send('x'.repeat(4_097));
  assert.equal((await closed(explorer)).code, 1009);

  const agentClosed = closed(agent);
  agent.send('x'.repeat(65_537));
  assert.equal((await agentClosed).code, 1009);
});

void it('requires the Cloudflare client IP in production', async () => {
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await upgradeRejected(`${validatorsUrl}?domain=1`, 403);
    const { code, reason } = await closed(open(messagesUrl)[0]);
    assert.equal(code, 1008);
    assert.match(reason, /Missing or invalid client IP/);
  } finally {
    if (nodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = nodeEnv;
  }
});

void it('limits Explorer connections to five per IP and safely handles errors while rejecting', async (t) => {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Called below with the original socket as this.
  const close = WebSocket.prototype.close;
  let injected = false;
  t.mock.method(
    WebSocket.prototype,
    'close',
    function (this: WebSocket, code?: number, reason?: string | Buffer) {
      if (code === 1008 && !injected) {
        injected = true;
        this.emit(
          'error',
          new Error('Malformed frame during rejected connection close'),
        );
      }
      return close.call(this, code, reason);
    },
  );
  const ip = '203.0.113.1';
  const clients = Array.from({ length: 5 }, () => open(messagesUrl, ip));
  await Promise.all(clients.map(([, items]) => waitFor(items, 'ready')));

  const { code, reason } = await closed(open(messagesUrl, ip)[0]);
  assert.equal(code, 1008);
  assert.equal(injected, true);
  assert.match(reason, /Maximum connections per client reached/);

  const [first] = clients[0];
  const firstClosed = closed(first);
  first.close();
  await firstClosed;

  await waitFor(open(messagesUrl, ip)[1], 'ready');
  await waitFor(open(messagesUrl, '203.0.113.2')[1], 'ready');
});

void it('rejects application messages on the server-only Explorer stream', async () => {
  const [socket, messages] = open(messagesUrl, '203.0.113.91');
  await waitFor(messages, 'ready');
  const closing = closed(socket);
  socket.send('{"unexpected":true}');
  assert.equal((await closing).code, 1008);
  assert.match(String((await waitFor(messages, 'error')).error), /unsupported/);
});

void it('streams all four Solana event projections when the finalized frontier advances', async () => {
  const domain = 1399811149;
  const mailbox = `\\x${'aa'.repeat(32)}`;
  const signature = `\\x${'03'.repeat(64)}`;
  const fixtures = [
    {
      event: {
        destination_domain: 2,
        id: '50',
        msg_body: '\\x',
        msg_id: msgId,
        nonce: 0,
        origin_block_hash: `\\x${'02'.repeat(32)}`,
        origin_block_height: '10',
        origin_domain: domain,
        origin_mailbox: mailbox,
        origin_tx_hash: signature,
        recipient: hookB,
        sender: hookA,
        time_created: new Date(0).toISOString(),
      },
      eventType: 'dispatch',
      id: '50',
      source: dispatchRows,
    },
    {
      event: {
        block_number: '10',
        destination_mailbox: mailbox,
        destination_tx_id: null,
        domain,
        msg_id: msgId,
        sequence: '0',
        time_created: new Date(0).toISOString(),
      },
      eventType: 'delivery',
      id: '51',
      source: deliveryRows,
    },
    {
      event: {
        ...gasPaymentRow('52', null),
        domain,
        origin: domain,
        block_number: '10',
      },
      eventType: 'gas_payment',
      id: '52',
      source: gasPaymentRows,
    },
    {
      event: { ...row(mailbox, 0), domain, block_number: '10' },
      eventType: 'merkle_tree_insertion',
      id: '53',
      source: rows,
    },
  ] as const;
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(
    socket,
    fixtures.map(({ eventType }) => ({ domains: [domain], eventType })),
  );
  await waitFor(messages, 'subscribed');
  for (const fixture of fixtures) fixture.source.set(fixture.id, fixture.event);
  confirm(domain, 10);
  await waitUntil(() => count(messages, 'event') >= fixtures.length);
  assert.deepEqual(
    ofType(messages, 'event')
      .map((message) => message.eventType)
      .sort(),
    fixtures.map(({ eventType }) => eventType).sort(),
  );
  for (const message of ofType(messages, 'event')) {
    assert.equal(message.domain, domain);
    assert(!('frontier_id' in record(message.data)));
    assert(!('frontier_height' in record(message.data)));
  }
  assert.equal(socket.readyState, WebSocket.OPEN);
});

void it('retries a frontier until its rows can be loaded', async () => {
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(socket, [{ domains: [1], eventType: 'merkle_tree_insertion' }]);
  await waitFor(messages, 'subscribed');
  rows.set('51', { ...row(hookA, 51), block_number: '11' });
  headQueryError = new Error('temporary frontier read failure');
  confirm(1, 11);
  await sleep(150);
  assert(!eventSequences(messages).includes('51'));
  headQueryError = undefined;
  // The retry fires LISTENER_RETRY_MS after the failure; leave slack for slow runners.
  await waitUntil(() => eventSequences(messages).includes('51'), 500);
});

// The scraper can rewind confirmation across an empty suffix, write a missing
// row, and confirm forward again while the proxy still reads the old range.
for (const { route, after, recovered } of [
  { route: 'agents', after: 19, recovered: 17 },
  { route: 'agents', after: 19, recovered: 20 },
  { route: 'agents', after: 10, recovered: 17 },
  { route: 'validators', after: 19, recovered: 17 },
] as const) {
  void it(`${route} read a replay at ${recovered} confirmed during range (${after}, 20]`, async (context) => {
    const [read, releaseRead] = hold();
    let heads = 0;
    // Hold the first range after its snapshot, as if publication were slow.
    mockQuery(context, async (sql, values) => {
      const result = await fake.queryLive(sql, values);
      if (sql.includes('/* head_events */') && ++heads === 1) await read;
      return result;
    });
    let socket: WebSocket;
    let messages: Record<string, unknown>[];
    if (route === 'agents') {
      [socket, messages] = open(url);
      await waitFor(messages, 'ready');
      subscribe(socket, [{ domains: [1], eventType: 'merkle_tree_insertion' }]);
      await waitFor(messages, 'subscribed');
    } else {
      [socket, messages] = open(`${validatorsUrl}?domain=1`);
      await waitFor(messages, 'live_start_unavailable');
    }
    head(1, {
      previousConfirmedHeight: String(after),
      confirmedHeight: '20',
    });
    await waitUntil(() => heads === 1);
    head(1, { previousConfirmedHeight: '20', confirmedHeight: '15' });
    rows.set('60', { ...row(hookA, 60), block_number: String(recovered) });
    head(1, { previousConfirmedHeight: '15', confirmedHeight: '20' });
    // Validators receive the replay through the next agent head batch.
    await sleep(150);
    releaseRead();
    await waitUntil(() => eventSequences(messages).includes('60'), 50);
    assert.equal(socket.readyState, WebSocket.OPEN);
  });
}

void it('publishes each row once when a range extends while in flight', async (context) => {
  const [read, releaseRead] = hold();
  let heads = 0;
  mockQuery(context, async (sql, values) => {
    const result = await fake.queryLive(sql, values);
    if (sql.includes('/* head_events */') && ++heads === 1) await read;
    return result;
  });
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(socket, [{ domains: [1], eventType: 'merkle_tree_insertion' }]);
  await waitFor(messages, 'subscribed');
  rows.set('61', { ...row(hookA, 61), block_number: '20' });
  confirm(1, 20);
  await waitUntil(() => heads === 1);
  rows.set('62', { ...row(hookA, 62), block_number: '21' });
  confirm(1, 21);
  releaseRead();
  await waitUntil(() => eventSequences(messages).includes('62'));
  await sleep(150);
  const sequences = eventSequences(messages);
  assert.deepEqual(
    sequences.filter((sequence) => sequence === '61' || sequence === '62'),
    ['61', '62'],
  );
});

void it('keeps one failing frontier from blocking another domain', async () => {
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(socket, [{ domains: [1, 2], eventType: 'merkle_tree_insertion' }]);
  await waitFor(messages, 'subscribed');
  rows.set('52', { ...row(hookA, 52), block_number: '12', domain: 2 });
  headQueryError = new Error('domain 1 unavailable');
  headQueryErrorDomain = 1;
  for (const domain of [1, 2]) confirm(domain, 12);
  await waitUntil(() => eventSequences(messages).includes('52'));
});

void it('drains a validator domain queued mid-drain before a stalled one', async (context) => {
  const [read, releaseRead] = hold();
  const [stalled, releaseStalled] = hold();
  let domainOneReads = 0;
  mockQuery(context, async (sql, values) => {
    if (sql.startsWith('SELECT id FROM domain'))
      return values[0] === 1 || values[0] === 2 ? [{ id: values[0] }] : [];
    if (sql.includes('/* head_events */') && values[0] === 1) {
      // The first read times out late; any later read stalls until cleanup.
      await (++domainOneReads === 1 ? read : stalled);
      throw new Error('Query read timeout');
    }
    return fake.queryLive(sql, values);
  });
  try {
    const [, firstMessages] = open(`${validatorsUrl}?domain=1`);
    await waitFor(firstMessages, 'live_start_unavailable');
    const [, secondMessages] = open(`${validatorsUrl}?domain=2`);
    await waitFor(secondMessages, 'live_start_unavailable');
    rows.set('52', { ...row(hookA, 52), block_number: '12', domain: 2 });
    confirm(1, 12);
    await waitUntil(() => domainOneReads === 1);
    // Mid-read, domain 1 queues again and domain 2 queues its first range.
    confirm(1, 13);
    confirm(2, 12);
    await sleep(150);
    releaseRead();
    await waitUntil(() => eventSequences(secondMessages).includes('52'), 50);
  } finally {
    releaseRead();
    releaseStalled();
  }
});

void it('drains a domain queued mid-drain before retrying another', async (context) => {
  const [read, releaseRead] = hold();
  let held = false;
  mockQuery(context, async (sql, values) => {
    if (sql.includes('/* head_events */') && values[0] === 1 && !held) {
      held = true;
      await read;
    }
    return fake.queryLive(sql, values);
  });
  const [socket, messages] = open(url);
  await waitFor(messages, 'ready');
  subscribe(socket, [{ domains: [1, 2], eventType: 'merkle_tree_insertion' }]);
  await waitFor(messages, 'subscribed');
  rows.set('52', { ...row(hookA, 52), block_number: '12', domain: 2 });
  headQueryError = new Error('domain 1 unavailable');
  headQueryErrorDomain = 1;
  confirm(1, 12);
  await waitUntil(() => held);
  // Mid-read, domain 1 queues again and domain 2 queues its first range.
  confirm(1, 13);
  confirm(2, 12);
  await sleep(150);
  releaseRead();
  // Domain 1 retries after LISTENER_RETRY_MS; domain 2 must not wait for it.
  await waitUntil(() => eventSequences(messages).includes('52'), 50);
});

void it('disconnects only subscribers of a persistently failing domain', async () => {
  const clients = [1, 2].map((domain) =>
    liveAgent([{ domains: [domain], eventType: 'merkle_tree_insertion' }]),
  );
  await Promise.all(
    clients.map(([, messages]) => waitFor(messages, 'subscribed')),
  );
  headQueryError = new Error('domain 1 unavailable');
  headQueryErrorDomain = 1;
  const closing = closed(clients[0][0]);
  confirm(1, 12);
  assert.equal((await within(closing, 5_000)).code, 1013);
  assert.equal(clients[1][0].readyState, WebSocket.OPEN);
  await closeAll(...clients.map(([socket]) => socket));
  await waitUntil(async () => (await connected('agent')) === 0);
});

void it('drains Explorer ids from a frontier range larger than the queue cap', async () => {
  const [explorer, explorerMessages] = open(messagesUrl);
  const total = 12_000;
  const ids = Array.from({ length: total }, (_, index) =>
    String(100_000 + index),
  );
  const batchesBefore = explorerBatchSizes.length;
  const enriched = () =>
    explorerBatchSizes
      .slice(batchesBefore)
      .reduce((total, size) => total + size, 0);
  const overflows = async () =>
    (await websocketNotificationQueueOverflows.get()).values
      .filter(({ labels }) => labels.route === 'messages')
      .reduce((total, { value }) => total + value, 0);
  const overflowsBefore = await overflows();
  // Isolate the notification queue from per-socket outbound limits.
  omitExplorerRows = true;
  await waitFor(explorerMessages, 'ready');
  ids.forEach((id, index) =>
    deliveryRows.set(id, {
      block_number: '31',
      destination_mailbox: hookB,
      destination_tx_id: null,
      domain: 1,
      msg_id: `\\x${index.toString(16).padStart(64, '0')}`,
      sequence: null,
      time_created: new Date(0).toISOString(),
    }),
  );
  confirm(1, 31);
  await waitUntil(
    () => enriched() >= total || explorer.readyState !== WebSocket.OPEN,
    3_000,
  );
  assert.equal(explorer.readyState, WebSocket.OPEN);
  assert.equal(enriched(), total);
  assert.equal(await overflows(), overflowsBefore);
});

for (const { victim, failure, fail, trigger, code } of [
  {
    victim: 'agent',
    failure: 'an agent-only frontier',
    fail: () => {
      headQueryError = new Error('Merkle frontier unavailable');
      headQueryErrorDomain = 1;
      headQueryErrorEventType = 'merkle_tree_insertion';
    },
    trigger: () => confirm(1, 12),
    code: 1013,
  },
  {
    victim: 'agent',
    failure: 'an agent query',
    fail: () => {
      notificationQueryError = new Error('Agent query failed');
      rows.set('7', row(hookA, 7));
    },
    trigger: () => publish('7'),
  },
  {
    victim: 'explorer',
    failure: 'an Explorer query',
    fail: () => {
      explorerQueryError = new Error('Explorer query failed');
    },
    trigger: () => explore(),
  },
]) {
  void it(`closes only the ${victim} when ${failure} fails`, async () => {
    const [explorer, explorerMessages] = open(messagesUrl);
    const [agent, agentMessages] = liveAgent();
    await Promise.all([
      waitFor(explorerMessages, 'ready'),
      waitFor(agentMessages, 'subscribed'),
    ]);
    fail();
    const closing = closed(victim === 'agent' ? agent : explorer);
    trigger();
    const closeCode = (await closing).code;
    if (code !== undefined) assert.equal(closeCode, code);
    // Clear the injected failure before checking the other route.
    resetFixtures();
    if (victim === 'agent') {
      assert.equal(explorer.readyState, WebSocket.OPEN);
      explore();
      await waitFor(explorerMessages, 'message_upsert');
      assert.equal(explorer.readyState, WebSocket.OPEN);
    } else {
      rows.set('6', row(hookA, 6));
      publish('6');
      const event = await waitFor(agentMessages, 'event');
      assert.equal(record(event.data).leaf_index, 6);
      assert.equal(agent.readyState, WebSocket.OPEN);
    }
  });
}

void it('filters Explorer message IDs before enrichment and keeps empty filters quiet', async () => {
  const [, frames] = open(`${messagesUrl}?messageIds=0x${msgId.slice(2)}`);
  const [, emptyFrames] = open(`${messagesUrl}?messageIds=`);
  const ready = await waitFor(frames, 'ready');
  await waitFor(emptyFrames, 'ready');
  assert.deepEqual(ready.messageIds, [msgId]);
  const reads = explorerQueryCount;
  explore('ff'.repeat(32));
  // A wanted notification flushes the worker, proving the unrelated ID was not enriched.
  const beforeBatches = explorerBatchSizes.length;
  explore();
  await waitFor(frames, 'message_upsert');
  assert.equal(explorerQueryCount, reads + 1);
  assert.deepEqual(explorerBatchSizes.slice(beforeBatches), [1]);
  assert.equal(has(emptyFrames, 'message_upsert'), false);
  assert.equal(record(frames.at(-1)?.data).msg_id, msgId);
});

void it('keeps agent delivery independent from a blocked Explorer query', async () => {
  const [gate, releaseExplorerQuery] = hold();
  explorerQueryGate = gate;
  const [, explorerMessages] = open(messagesUrl);
  const [, agentMessages] = liveAgent();
  await Promise.all([
    waitFor(explorerMessages, 'ready'),
    waitFor(agentMessages, 'subscribed'),
  ]);
  const queriesBefore = explorerQueryCount;
  explore();
  await waitUntil(() => explorerQueryCount > queriesBefore);

  deliveryRows.set('9005', {
    block_number: '5',
    destination_mailbox: hookB,
    destination_tx_id: null,
    domain: 1,
    msg_id: msgId,
    sequence: '0',
    time_created: new Date(0).toISOString(),
  });
  rows.set('5', { ...row(hookA, 5), block_number: '5' });
  confirm(1, 5);
  const event = await waitFor(agentMessages, 'event');
  assert.equal(record(event.data).leaf_index, 5);
  assert.equal(has(explorerMessages, 'message_upsert'), false);

  releaseExplorerQuery();
  await waitFor(explorerMessages, 'message_upsert');
});

void it('keeps unrelated message domains and block-only browsers connected after a domain failure', async () => {
  const sockets = [
    'confirmations=0&domains=1',
    'confirmations=0&domains=2',
    'blocks=true&messageIds=',
  ].map((query) => open(`${messagesUrl}?${query}`));
  await Promise.all(sockets.map(([, frames]) => waitFor(frames, 'ready')));
  headQueryError = new Error('domain unavailable');
  headQueryErrorDomain = 1;
  headQueryErrorEventType = 'delivery';
  confirm(1, 11);
  await waitUntil(() => isClosed(sockets[0][0]), 5000);
  assert.equal(sockets[1][0].readyState, WebSocket.OPEN);
  assert.equal(sockets[2][0].readyState, WebSocket.OPEN);
  sockets.forEach(([socket]) => socket.terminate());
});

for (const victim of ['explorer', 'agent']) {
  void it(`bounds ${victim} notifications without closing the other route`, async () => {
    const failures = async () =>
      (await websocketSendFailures.get()).values.find(
        ({ labels }) => labels.reason === 'notification_queue_limit',
      )?.value ?? 0;
    const failuresBefore = await failures();
    const [explorer, explorerMessages] = open(messagesUrl);
    const [agent, agentMessages] = liveAgent();
    await Promise.all([
      waitFor(explorerMessages, 'ready'),
      waitFor(agentMessages, 'subscribed'),
    ]);
    for (let index = 0; index <= 10_000; index++)
      if (victim === 'explorer') explore(index.toString(16).padStart(64, '0'));
      else publish((index + 20_000).toString());
    const [shed, kept] =
      victim === 'explorer' ? [explorer, agent] : [agent, explorer];
    await waitUntil(() => isClosed(shed));
    assert.equal(kept.readyState, WebSocket.OPEN);
    assert.equal(
      await notificationQueue(victim === 'explorer' ? 'messages' : 'agent'),
      0,
    );
    if (victim === 'explorer')
      assert.equal(await failures(), failuresBefore + 1);
    else
      assert.match(
        await metricsRegistry.metrics(),
        /websocket_notification_queue_overflows_total\{route="agent"\} 1/,
      );
  });
}

void it('keeps fast Explorer clients independent from a stalled client', async (context) => {
  const completions = delayFirstExplorerSocket(context);
  const messages = [open(messagesUrl)[1], open(messagesUrl)[1]];
  const upserts = () => messages.map((items) => count(items, 'message_upsert'));
  await Promise.all(messages.map((items) => waitFor(items, 'ready')));
  for (const byte of ['02', '03']) {
    explore(byte.repeat(32));
    if (byte === '02') {
      await waitUntil(
        () =>
          upserts().every((upserted) => upserted === 1) &&
          completions.length === 1,
      );
    }
  }
  await waitUntil(() => upserts().includes(2));
  assert.deepEqual(upserts().sort(), [1, 2]);

  completions.shift()?.();
  await waitUntil(() => upserts().every((upserted) => upserted === 2));
  const [first, second] = messages.map((items) =>
    ofType(items, 'message_upsert').map(({ data }) => record(data).msg_id),
  );
  assert.deepEqual(first, second);
});

void it('paces a full Explorer notification batch one send at a time', async (context) => {
  const completions = delayServerSendCompletions(context);
  const [socket, messages] = open(messagesUrl);
  await waitFor(messages, 'ready');
  const batchesBefore = explorerBatchSizes.length;
  const messageIds = Array.from(
    { length: 1_000 },
    (_, index) => `\\x${index.toString(16).padStart(64, '0')}`,
  );
  for (const messageId of messageIds) explore(messageId.slice(2));
  await waitUntil(() => completions.length === 1);
  await waitUntil(() => has(messages, 'message_upsert'));
  await sleep(25);
  assert.equal(count(messages, 'message_upsert'), 1);
  for (let sent = 1; sent <= messageIds.length; sent++) {
    assert.equal(completions.length, 1);
    completions.shift()?.();
    if (sent < messageIds.length) {
      await waitUntilImmediate(() => completions.length === 1);
    }
  }
  await waitUntil(
    async () =>
      count(messages, 'message_upsert') === messageIds.length &&
      (await gauge(events, 'queuedMessages', { route: 'messages' })) === 0,
  );
  assert.deepEqual(
    ofType(messages, 'message_upsert').map(({ data }) => record(data).msg_id),
    messageIds,
  );
  assert.equal(await gauge(events, 'queuedBytes', { route: 'messages' }), 0);
  assert.equal(await gauge(events, 'outboundPendingBytes'), 0);
  assert.equal(socket.readyState, WebSocket.OPEN);
  const batchSizes = explorerBatchSizes.slice(batchesBefore);
  assert.equal(
    batchSizes.reduce((total, size) => total + size, 0),
    1_000,
  );
  assert(batchSizes.every((size) => size <= 100));
});

void it('sheds only an Explorer client that exceeds its queue limit', async (context) => {
  const [slow, slowMessages] = open(messagesUrl);
  await waitFor(slowMessages, 'ready');
  const [fast, fastMessages] = open(messagesUrl);
  await waitFor(fastMessages, 'ready');
  delayFirstExplorerSocket(context);

  for (let batch = 0; batch < 21; batch++) {
    for (let index = 0; index < 100; index++)
      explore((batch * 100 + index + 10_000).toString(16).padStart(64, '0'));
    const expected = Math.min((batch + 1) * 100, 2_000);
    await waitUntil(() => count(fastMessages, 'message_upsert') >= expected);
  }

  await waitUntil(() => isClosed(slow));
  assert.equal(fast.readyState, WebSocket.OPEN);
  assert.equal(await connected('messages'), 1);
  assert.equal(await gauge(events, 'queuedMessages', { route: 'messages' }), 0);
  assert.equal(await gauge(events, 'queuedBytes', { route: 'messages' }), 0);
  assert.match(
    await metricsRegistry.metrics(),
    /websocket_send_failures_total\{reason="queue_limit"\} 1/,
  );
});

void it('releases a peer-closed Explorer queue immediately', async (context) => {
  const [socket, messages] = open(messagesUrl);
  await waitFor(messages, 'ready');
  const completions = delayServerSendCompletions(context);
  for (const byte of ['04', '05']) explore(byte.repeat(32));
  await waitUntil(
    async () =>
      completions.length === 1 &&
      (await gauge(events, 'queuedMessages', { route: 'messages' })) === 1,
  );
  socket.close();
  await waitUntil(
    async () => isClosed(socket) && (await connected('messages')) === 0,
  );
  assert.equal(await gauge(events, 'queuedMessages', { route: 'messages' }), 0);
  assert.equal(await gauge(events, 'queuedBytes', { route: 'messages' }), 0);
});

void it('sheds a large stalled queue before a healthy browser at the global byte limit', async (context) => {
  // A small global budget reaches the shedding path with a dozen frames.
  const totalPendingBytes = 1.5 * 1024 * 1024;
  const { server, base } = await startServer(db, {
    maxExplorerTotalPendingBytes: totalPendingBytes,
  });
  const endpoint = `${base}/messages`;
  // Shared frames count once globally, so each stalled browser follows its own
  // message to hold distinct bytes. The last browser follows everything.
  const ids = ['0a', '0b', '0c'].map((byte) => byte.repeat(32));
  const probe = '0d'.repeat(32);
  const clients = [
    ...ids.map((id) => open(`${endpoint}?messageIds=0x${id}`)),
    open(endpoint),
  ];
  await Promise.all(clients.map(([, frames]) => waitFor(frames, 'ready')));
  const body = 'x'.repeat(300_000);
  mockQuery(context, (_sql, values) =>
    stringArray(values[0]).map((id) => ({ msg_id: id, msg_body: body })),
  );
  stallAllButProbe(context, probe);
  const upserts = () => count(clients[3][1], 'message_upsert');
  explore(probe);
  await waitUntil(() => upserts() === 1);
  // Each stalled browser keeps its first frame in flight and queues the
  // rest; nine queued 300 KB frames exceed the 1.5 MiB budget.
  for (let sent = 0; sent < 12; sent++) {
    explore(ids[sent % 3]);
    await waitUntil(() => upserts() === sent + 2);
  }
  assert.equal(clients[3][0].readyState, WebSocket.OPEN);
  await waitUntil(() => clients.slice(0, 3).some(([s]) => isClosed(s)));
  assert(
    (await gauge(server, 'queuedBytes', { route: 'messages' })) <=
      totalPendingBytes,
  );
});

void it('evicts the browser holding the most unshared bytes at the global byte limit', async (context) => {
  const { base } = await startServer(db, {
    maxExplorerTotalPendingBytes: 3.5 * 1024 * 1024,
  });
  const endpoint = `${base}/messages`;
  const [shared, own, probe, extra] = ['0a', '0b', '0d', '0e'].map((byte) =>
    byte.repeat(32),
  );
  // Two stalled browsers share one message's frames; a third holds its own.
  const clients = [
    open(`${endpoint}?messageIds=0x${shared}`),
    open(`${endpoint}?messageIds=0x${shared}`),
    open(`${endpoint}?messageIds=0x${own}`),
    open(endpoint),
  ];
  const sockets = clients.map(([socket]) => socket);
  await Promise.all(clients.map(([, frames]) => waitFor(frames, 'ready')));
  mockQuery(context, (_sql, values) =>
    stringArray(values[0]).map((id) => ({
      msg_id: id,
      msg_body: 'x'.repeat(335_000),
    })),
  );
  stallAllButProbe(context, probe);
  const upserts = () => count(clients[3][1], 'message_upsert');
  explore(probe);
  await waitUntil(() => upserts() === 1);
  // Each stalled browser keeps its first frame in flight. Five queued
  // 335 KB frames shared by the pair and five held by the third total about
  // 3.36 MB, just under the 3.5 MiB (3.67 MB) global budget.
  for (let sent = 0; sent < 12; sent++) {
    explore(sent % 2 ? own : shared);
    await waitUntil(() => upserts() === sent + 2);
  }
  assert(sockets.every((s) => s.readyState === WebSocket.OPEN));
  explore(extra);
  // One more frame for the healthy browser crosses the global budget.
  await waitUntil(() => upserts() === 14);
  await waitUntil(() => isClosed(sockets[2]));
  assert.equal(sockets[0].readyState, WebSocket.OPEN);
  assert.equal(sockets[1].readyState, WebSocket.OPEN);
  assert.equal(sockets[3].readyState, WebSocket.OPEN);
});

void it('broadcasts UTF-8 text with byte-accurate queue accounting', async (context) => {
  const sockets = [0, 1].map(() => track(new WebSocket(messagesUrl)));
  const received = sockets.map((socket) => {
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data, isBinary) => {
      assert.equal(isBinary, false);
      messages.push(parseRecord(rawData(data)));
    });
    return messages;
  });
  await Promise.all(received.map((messages) => waitFor(messages, 'ready')));
  const enqueue = context.mock.method(BroadcastQueue.prototype, 'enqueue');
  const completions = delayServerSendCompletions(context);
  const messageIds = ['06', '07'].map((byte) => `\\x${byte.repeat(32)}`);
  const expected = messageIds.map((messageId) => ({
    data: {
      id: '42',
      is_delivered: false,
      msg_body: msgBody,
      msg_id: messageId,
      origin_domain_id: 1,
    },
    type: 'message_upsert',
  }));
  const firstText = JSON.stringify(expected[0]);
  const firstBytes = Buffer.byteLength(firstText);
  assert(firstBytes > firstText.length);

  for (const messageId of messageIds) explore(messageId.slice(2));
  await waitUntil(() => completions.length === 2);
  const [first, second] = enqueue.mock.calls;
  assert.equal(first.arguments[1], second.arguments[1]);
  assert.equal(await gauge(events, 'outboundPendingBytes'), 2 * firstBytes);
  assert.equal(await gauge(events, 'queuedMessages', { route: 'messages' }), 2);
  // Both clients queue the same shared buffer; the global budget counts it once.
  assert.equal(
    await gauge(events, 'queuedBytes', { route: 'messages' }),
    Buffer.byteLength(JSON.stringify(expected[1])),
  );
  for (const complete of completions.splice(0)) complete();
  await waitUntil(() => completions.length === 2);
  for (const messages of received) {
    await waitUntil(() => count(messages, 'message_upsert') === 2);
    assert.deepEqual(ofType(messages, 'message_upsert'), expected);
  }
  assert.match(explorerQuery, /"send_occurred_at" IS NOT NULL/);
  assert.equal(explorerQuery.includes('is_provisional'), false);
  for (const complete of completions.splice(0)) complete();
  assert.equal(await gauge(events, 'outboundPendingBytes'), 0);
  assert.equal(await gauge(events, 'queuedBytes', { route: 'messages' }), 0);
  await closeAll(...sockets);
  await waitUntil(async () => (await connected('messages')) === 0);
});

void it('reports an active send failure once', async (context) => {
  const [socket, messages] = open(messagesUrl);
  await waitFor(messages, 'ready');
  const completions = delayServerSendCompletions(context);
  const failuresBefore = await sendFailureCount();

  explore();
  await waitUntil(() => completions.length === 1);
  completions.shift()?.(new Error('write failed'));
  await waitUntil(() => isClosed(socket));

  assert.equal(await sendFailureCount(), failuresBefore + 1);
});

void it('abandons an in-flight head range while listener shutdown is pending', async () => {
  const [read, releaseRead] = hold();
  const [listener, releaseListener] = hold();
  let headNotify: (channel: string, payload?: string) => void = () =>
    assert.fail('listener not connected');
  let reads = 0;
  const stoppingDb: EventDatabase = {
    async listen(_channels, handler) {
      headNotify = handler;
      return () => listener;
    },
    async queryLive<T extends QueryResultRow>() {
      if (++reads > 1) return [];
      await read;
      return queryRows<T>([
        { frontier_id: '1', frontier_height: '10', msg_id: msgId },
      ]);
    },
    async queryValidator() {
      return [];
    },
  };
  const stoppingHttp = createServer();
  const { EventWebSocketServer } = await import('./event-websocket.js');
  const stoppingEvents = new EventWebSocketServer(stoppingDb);
  const base = await listen(stoppingHttp);
  await stoppingEvents.start(stoppingHttp);
  const [socket, messages] = open(`${base}/messages`);
  let stopped: Promise<void> | undefined;
  try {
    await waitFor(messages, 'ready');
    headNotify(
      'scraper_head',
      JSON.stringify({
        domain: 1,
        previousConfirmedHeight: '9',
        confirmedHeight: '10',
      }),
    );
    await waitUntil(() => reads === 1);
    stopped = stoppingEvents.stop();
    releaseRead();
    await nextTurn();
    assert.equal(
      await gauge(stoppingEvents, 'notificationQueue', { route: 'messages' }),
      0,
    );
    assert.equal(reads, 1, 'shutdown must not read the rest of the range');
    releaseListener();
    await stopped;
    assert.equal(count(messages, 'message_upsert'), 0);
  } finally {
    releaseRead();
    releaseListener();
    socket.terminate();
    await (stopped ?? stoppingEvents.stop());
    await closeHttp(stoppingHttp);
  }
});

void it('does not requeue a head range read across a listener reset', async () => {
  const [read, releaseRead] = hold();
  let heads = 0;
  let disconnect: (error?: Error) => void = () =>
    assert.fail('listener not connected');
  const resettingDb: EventDatabase = {
    async listen(_channels, handler, onDisconnect) {
      notify = handler;
      disconnect = onDisconnect;
      return async () => undefined;
    },
    async queryLive<T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> {
      if (sql.includes('/* head_events */') && ++heads <= 2) {
        if (heads === 1) await read;
        throw new Error('connection terminated');
      }
      return fake.queryLive<T>(sql, values);
    },
    queryValidator: fake.queryValidator,
  };
  const { base } = await startServer(resettingDb);
  const [first, firstMessages] = open(`${base}/agents`);
  await waitFor(firstMessages, 'ready');
  subscribe(first, [{ domains: [1], eventType: 'merkle_tree_insertion' }]);
  await waitFor(firstMessages, 'subscribed');
  rows.set('61', { ...row(hookA, 61), block_number: '20' });
  confirm(1, 20);
  await waitUntil(() => heads === 1);
  disconnect(new Error('listener connection lost'));
  await waitUntil(() => isClosed(first), 500);
  // Subscribe after the listener reconnects but before the stale read fails:
  // a requeued range would retry and publish row 61 to this subscriber.
  await sleep(1_200);
  const [second, secondMessages] = open(`${base}/agents`);
  await waitFor(secondMessages, 'ready');
  subscribe(second, [{ domains: [1], eventType: 'merkle_tree_insertion' }]);
  await waitFor(secondMessages, 'subscribed');
  releaseRead();
  await sleep(2_500);
  assert.equal(heads, 1);
  assert.ok(!eventSequences(secondMessages).includes('61'));
});

void it('closes a listener that connects after shutdown began', async () => {
  const [listening, releaseListen] = hold();
  let disconnect: (error?: Error) => void = () =>
    assert.fail('listener not connected');
  let attempts = 0;
  let closedListeners = 0;
  const reconnectingDb: EventDatabase = {
    async listen(_channels, _handler, onDisconnect) {
      if (++attempts > 1) await listening;
      disconnect = onDisconnect;
      return async () => {
        closedListeners++;
      };
    },
    async queryLive() {
      return [];
    },
    async queryValidator() {
      return [];
    },
  };
  const reconnectingHttp = createServer();
  const { EventWebSocketServer } = await import('./event-websocket.js');
  const reconnecting = new EventWebSocketServer(reconnectingDb);
  await listen(reconnectingHttp);
  await reconnecting.start(reconnectingHttp);
  try {
    disconnect(new Error('listener connection lost'));
    // The reconnect waits LISTENER_RETRY_MS, then blocks in listen().
    await waitUntil(() => attempts === 2, 200);
    await reconnecting.stop();
    releaseListen();
    await waitUntil(() => closedListeners === 1, 20);
  } finally {
    releaseListen();
    await closeHttp(reconnectingHttp);
  }
});

void it('does not report heartbeat cleanup as a send failure', async (context) => {
  let heartbeatNotify: (channel: string, payload?: string) => void = () =>
    assert.fail('listener not connected');
  const { server, base } = await startServer(
    {
      listen: async (_channels, handler) => {
        heartbeatNotify = handler;
        return async () => undefined;
      },
      queryLive: db.queryLive,
      queryValidator: db.queryValidator,
    },
    { heartbeatMs: 250, maxExplorerClients: 1 },
  );
  const completions = delayServerSendCompletions(context);
  const socket = track(new WebSocket(`${base}/messages`, { autoPong: false }));
  const messages = captureMessages(socket);
  const failuresBefore = await sendFailureCount();

  await waitFor(messages, 'ready');
  heartbeatNotify(
    'scraper_explorer_event',
    JSON.stringify({ messageId: msgId.slice(2) }),
  );
  await waitUntil(() => completions.length === 1);
  await waitUntil(() => isClosed(socket));
  completions.shift()?.(new Error('write ECANCELED'));
  await waitUntil(
    async () => (await gauge(server, 'outboundPendingBytes')) === 0,
  );

  assert.equal(await sendFailureCount(), failuresBefore);
  assert.equal(await connected('messages', server), 0);
});

void it('bounds failed validator negotiations even when the error frame exceeds the buffer limit', async () => {
  const { server, base } = await startServer(
    { ...db, listen: async () => async () => {} },
    { maxBufferedBytes: 1 },
  );
  const socket = track(new WebSocket(`${base}/validators?domain=1`));
  socket.on('error', () => {});
  await waitUntil(() => isClosed(socket));
  assert.equal(await gauge(server, 'validatorReservedConnections'), 0);
});

void it('bounds aggregate Explorer outbound buffering when sends stall', async (t) => {
  const closeCodes: number[] = [];
  const messages = Array.from({ length: 4 }, () => {
    const [socket, frames] = open(messagesUrl);
    socket.on('close', (code) => closeCodes.push(code));
    return frames;
  });
  delayServerSendCompletions(t, ({ type }) => type === 'message_upsert');
  await Promise.all(messages.map((items) => waitFor(items, 'ready')));
  explore();
  await waitUntil(
    () =>
      messages.some((items) => has(items, 'message_upsert')) &&
      closeCodes.includes(1006),
  );
  assert((await gauge(events, 'outboundPendingBytes')) <= 1_024);
});

void it('skips oversized diagnostics and retries fanout without interrupting normal updates', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const completions = delayServerSendCompletions(t);
  let payloadSize = 5_000;
  let reads = 0;
  let notifyLocal: Parameters<EventDatabase['listen']>[1] = () => {};
  const { base } = await startServer(
    {
      listen: async (_channels, handler) => {
        notifyLocal = handler;
        return async () => undefined;
      },
      queryLive: db.queryLive,
      queryValidator: db.queryValidator,
    },
    { maxBufferedBytes: 4_096, maxTotalBufferedBytes: 16_384 },
    new DiagnosticsService({
      query: async () => {
        reads++;
        return [
          {
            id: '1',
            message_id: `0x${msgId.slice(2)}`,
            relayer: 'relayer',
            origin: 1,
            destination: 2,
            observed_at: '2026-11-05',
            received_at: '2026-11-05',
            version: 1,
            activity: { type: 'future_event', detail: 'x'.repeat(payloadSize) },
          },
        ];
      },
    }),
  );
  const exploreLocal = () =>
    notifyLocal(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
  const diagnostics = () =>
    messages.flat().filter(({ type }) => type === 'diagnostics').length;
  // Two subscribers prove deferred fanout without multiplying real-time retries.
  const clients = [0, 1].map(() =>
    open(`${base}/messages?diagnostics=true&messageIds=0x${msgId.slice(2)}`),
  );
  const sockets = clients.map(([socket]) => socket);
  const messages = clients.map(([, frames]) => frames);
  await Promise.all(messages.map((items) => waitFor(items, 'ready')));

  t.mock.timers.tick(5_000);
  await waitUntil(() => reads === 1);
  exploreLocal();
  await Promise.all(messages.map((items) => waitFor(items, 'message_upsert')));
  assert.equal(diagnostics(), 0);
  assert(sockets.every((socket) => socket.readyState === WebSocket.OPEN));
  for (const complete of completions.splice(0)) complete();
  messages.forEach((items) => {
    items.length = 0;
  });

  payloadSize = 1_000;
  t.mock.timers.tick(5_000);
  await waitUntil(() => completions.length === 1, 200);
  await waitUntil(() => diagnostics() > 0);
  // One diagnostic fits the soft budget. Other subscribers retry later.
  assert.equal(diagnostics(), 1);
  exploreLocal();
  await Promise.all(messages.map((items) => waitFor(items, 'message_upsert')));
  assert(sockets.every((socket) => socket.readyState === WebSocket.OPEN));
  for (const complete of completions.splice(0)) complete();
  for (let sent = 2; sent <= sockets.length; sent++) {
    t.mock.timers.tick(5_000);
    await waitUntil(() => completions.length === 1, 200);
    await waitUntil(() => diagnostics() === sent);
    for (const complete of completions.splice(0)) complete();
  }
  assert(messages.every((items) => count(items, 'diagnostics') === 1));
  assert(sockets.every((socket) => socket.readyState === WebSocket.OPEN));
});

void it(
  'serves 500 message and 2000 validator sockets under a 1 MiB send budget',
  { skip: process.env.SCRAPER_CAPACITY_TEST !== '1', timeout: 90_000 },
  async (t) => {
    const { EventWebSocketServer } = await import('./event-websocket.js');
    await events.stop();
    events = new EventWebSocketServer(db, {
      maxTotalBufferedBytes: 1024 * 1024,
    });
    await events.start(http);
    const reads = { agent: 0, validators: 0, messages: 0 };
    const original = db.queryLive.bind(db);
    async function query<T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> {
      if (sql.includes('LEFT JOIN LATERAL'))
        return queryRows<T>([
          snapshotRow({
            height: '1000',
            head_height: '1000',
            indexed_height: '1000',
            confirmed_height: '900',
          }),
        ]);
      if (sql.includes('confirmation_events'))
        return queryRows<T>([
          {
            ...row(hookA),
            block_number: values[3],
            block_hash: liveStartRow.hash,
            frontier_height: values[3],
            frontier_id: values[3],
          },
        ]);
      if (sql.includes('"message_view"')) {
        const rows = await original<T>(sql, values);
        return queryRows<T>(
          rows.map((row) => ({ ...row, msg_body: 'x'.repeat(20 * 1024) })),
        );
      }
      return original<T>(sql, values);
    }
    t.mock.method(
      db,
      'queryLive',
      async <T extends QueryResultRow>(sql: string, values: unknown[] = []) => {
        if (sql.includes('confirmation_events')) reads.agent++;
        if (sql.includes('"message_view"')) reads.messages++;
        return query<T>(sql, values);
      },
    );
    t.mock.method(
      db,
      'queryValidator',
      async <T extends QueryResultRow>(sql: string, values: unknown[] = []) => {
        if (sql.includes('confirmation_events')) reads.validators++;
        return query<T>(sql, values);
      },
    );
    const sockets = new Set<WebSocket>();
    const clients: Record<string, unknown>[][] = [];
    function open(endpoint: string, index: number) {
      const socket = new WebSocket(endpoint, {
        headers: { 'cf-connecting-ip': `203.0.113.${1 + (index % 100)}` },
      });
      sockets.add(socket);
      socket.on('error', () => {});
      return socket;
    }
    async function connect(endpoint: string, index: number, agent = false) {
      const socket = open(endpoint, index);
      const frames = captureMessages(socket);
      clients.push(frames);
      if (agent) {
        await waitFor(frames, 'ready');
        socket.send(
          JSON.stringify({
            type: 'subscribe',
            streams: [
              {
                eventType: 'merkle_tree_insertion',
                domains: [1],
                confirmations: 0,
              },
            ],
          }),
        );
      }
      await waitUntil(() => {
        t.signal.throwIfAborted();
        assert.notEqual(
          socket.readyState,
          WebSocket.CLOSED,
          'closed during setup',
        );
        return frames.some(
          (f) => f.type === (endpoint === messagesUrl ? 'ready' : 'live_start'),
        );
      });
    }
    try {
      await connect(url, 0, true);
      for (const [endpoint, count] of [
        [messagesUrl, 500],
        [`${validatorsUrl}?domain=1&confirmations=0`, 2000],
      ] satisfies [string, number][]) {
        for (let start = 0; start < count; start += 8)
          await Promise.all(
            Array.from({ length: Math.min(8, count - start) }, (_, i) =>
              connect(endpoint, start + i),
            ),
          );
      }
      assert.deepEqual(await connections(events), {
        agent: 1,
        messages: 500,
        validators: 2000,
      });
      for (const endpoint of [validatorsUrl, messagesUrl]) {
        const probe = open(
          `${endpoint}${endpoint === validatorsUrl ? '?domain=1' : ''}`,
          200,
        );
        let status: number | undefined;
        probe.on('unexpected-response', (_request, response) => {
          status = response.statusCode;
          response.resume();
          probe.terminate();
        });
        probe.on('close', (code) => {
          status ??= code;
        });
        const frames = captureMessages(probe);
        await waitUntil(() => {
          t.signal.throwIfAborted();
          return status !== undefined || frames.length > 0;
        });
        assert.equal(status, endpoint === validatorsUrl ? 503 : 1013);
        sockets.delete(probe);
      }
      for (let round = 1; round <= 3; round++) {
        advance(1, 1000 + round, 999 + round, {
          confirmedHeight: '900',
          previousConfirmedHeight: '900',
        });
        explore();
        await waitUntil(() => {
          t.signal.throwIfAborted();
          return clients.every(
            (frames) =>
              frames.filter(
                (f) => f.type === 'event' || f.type === 'message_upsert',
              ).length === round,
          );
        });
        assert(
          [...sockets].every((socket) => socket.readyState === WebSocket.OPEN),
        );
      }
      assert.deepEqual(reads, { agent: 3, validators: 3, messages: 3 });
    } finally {
      for (const socket of sockets) socket.terminate();
    }
  },
);

void it('disconnects over-budget subscriptions without starting readers', async () => {
  const [socket, frames] = open(url);
  await waitFor(frames, 'ready');
  let code: number | undefined;
  socket.on('close', (value) => {
    code = value;
  });
  subscribe(socket, [
    {
      eventType: 'dispatch',
      domains: Array.from({ length: 11 }, (_, i) => i + 1),
      confirmations: 1000,
    },
  ]);
  await waitUntil(() => code !== undefined);
  assert.equal(code, 1008);
  assert.equal(await gauge(events, 'eventSourceRanges'), 0);
});

void it('keeps pending agents alive when public traffic exceeds a small global budget', async (t) => {
  const [agent, frames] = liveAgent();
  const [browser, messages] = open(messagesUrl);
  await Promise.all([
    waitFor(frames, 'subscribed'),
    waitFor(messages, 'ready'),
  ]);
  const completions = delayServerSendCompletions(t);
  rows.set('40000', { ...row(hookA), padding: 'x'.repeat(400) });
  publish('40000');
  await waitUntil(() => completions.length === 1);
  assert((await gauge(events, 'outboundPendingBytes')) > 512);
  explore();
  await waitUntil(() => isClosed(browser));
  assert.equal(agent.readyState, WebSocket.OPEN);
});

void it('delivers a canonical 500-row page to 100 agents without shedding healthy sockets', async () => {
  const { EventWebSocketServer } = await import('./event-websocket.js');
  await events.stop();
  events = new EventWebSocketServer(db);
  await events.start(http);
  const clients = Array.from({ length: 100 }, () => liveAgent());
  await Promise.all(clients.map(([, frames]) => waitFor(frames, 'subscribed')));
  for (let i = 0; i < 500; i++) {
    const id = String(41000 + i);
    rows.set(id, { ...row(hookA), padding: 'x'.repeat(200) });
    publish(id);
  }
  await waitUntil(
    () => clients.every(([, frames]) => count(frames, 'event') === 500),
    500,
  );
  assert(clients.every(([socket]) => socket.readyState === WebSocket.OPEN));
});

async function upgradeRejected(
  endpoint: string,
  expected: number,
  ip?: string,
  headers: Record<string, string> = {},
): Promise<void> {
  const socket = new WebSocket(endpoint, {
    headers: { ...headers, ...(ip ? { 'cf-connecting-ip': ip } : {}) },
  });
  socket.on('error', () => {});
  const status = await new Promise<number | undefined>((resolve) => {
    socket.once('unexpected-response', (_request, response) => {
      response.resume();
      socket.terminate();
      resolve(response.statusCode);
    });
  });
  assert.equal(status, expected);
}

function row(
  merkle_tree_hook: string,
  leaf_index = 1,
): Record<string, unknown> {
  return {
    block_number: '1',
    domain: 1,
    leaf_index,
    merkle_tree_hook,
    message_id: msgId,
  };
}

function gasPaymentRow(
  id: string,
  txId: string | null,
): Record<string, unknown> {
  return {
    destination: 2,
    domain: 1,
    gas_amount: '50000',
    id,
    interchain_gas_paymaster: gasPaymaster,
    log_index: '0',
    msg_id: msgId,
    origin: 1,
    origin_block_hash: txId == null ? null : `\\x${'02'.repeat(32)}`,
    origin_block_height: txId == null ? null : '100',
    origin_tx_hash: txId == null ? null : `\\x${'03'.repeat(32)}`,
    payment: '1000',
    sequence: txId == null ? '0' : null,
    time_created: new Date(0).toISOString(),
    tx_id: txId,
  };
}

// A custom-confirmation snapshot row; fields override the quiet height-10 head.
function snapshotRow(fields: Record<string, unknown> = {}): QueryResultRow {
  return {
    ...liveStartRow,
    confirmations: 0,
    height: '10',
    head_height: '10',
    indexed_height: '10',
    confirmed_height: '5',
    ...fields,
  };
}

function isHeadSnapshot(sql: string): boolean {
  return (
    sql.includes('SELECT domain, head_height') ||
    sql.includes('SELECT h.domain, h.head_height')
  );
}

function resetFixtures(): void {
  rows.clear();
  rows.set('1', row(hookB));
  rows.set('2', row(hookA));
  deliveryRows.clear();
  dispatchRows.clear();
  gasPaymentRows.clear();
  explorerQueryError = undefined;
  explorerQueryGate = undefined;
  notificationQueryError = undefined;
  headQueryError = undefined;
  headQueryErrorDomain = undefined;
  headQueryErrorEventType = undefined;
  omitExplorerRows = false;
}

// Replaces db[method] for this test; the handler's rows are returned as is.
function mockQuery(
  context: TestContext,
  handler: (
    sql: string,
    values: unknown[],
  ) => QueryResultRow[] | Promise<QueryResultRow[]>,
  method: 'queryLive' | 'queryValidator' = 'queryLive',
): void {
  context.mock.method(
    db,
    method,
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => queryRows<T>(await handler(sql, values)),
  );
}

// A promise the test releases; teardown releases it too.
function hold(): [Promise<void>, () => void] {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  releases.push(release);
  return [held, release];
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  return `ws://127.0.0.1:${address.port}`;
}

async function closeHttp(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

// Starts a server with its own limits; teardown stops it.
async function startServer(
  database: EventDatabase,
  limits?: ConstructorParameters<typeof EventWebSocketServer>[1],
  diagnostics?: DiagnosticsService,
): Promise<{ server: EventWebSocketServer; base: string }> {
  const { EventWebSocketServer } = await import('./event-websocket.js');
  const server = new EventWebSocketServer(database, limits, diagnostics);
  const localHttp = createServer();
  servers.push(async () => {
    await server.stop();
    await closeHttp(localHttp);
  });
  const base = await listen(localHttp);
  await server.start(localHttp);
  return { server, base };
}

function track(socket: WebSocket): WebSocket {
  sockets.push(socket);
  return socket;
}

function open(
  endpoint: string,
  ip?: string,
): [WebSocket, Record<string, unknown>[]] {
  const socket = track(
    new WebSocket(
      endpoint,
      ip ? { headers: { 'cf-connecting-ip': ip } } : undefined,
    ),
  );
  return [socket, captureMessages(socket)];
}

// An agent that subscribes as soon as it is ready.
function liveAgent(
  streams: unknown[] = [{ eventType: 'merkle_tree_insertion' }],
): [WebSocket, Record<string, unknown>[]] {
  const socket = track(new WebSocket(url));
  const messages: Record<string, unknown>[] = [];
  socket.on('message', (data) => {
    const message = parseRecord(rawData(data));
    messages.push(message);
    if (message.type === 'ready')
      socket.send(JSON.stringify({ streams, type: 'subscribe' }));
  });
  return [socket, messages];
}

function isClosed(socket: WebSocket): boolean {
  return socket.readyState === WebSocket.CLOSED;
}

async function closeAll(...list: WebSocket[]): Promise<void> {
  list.forEach((socket) => socket.close());
  await waitUntil(() => list.every(isClosed));
}

function closed(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) =>
    socket.once('close', (code, reason) =>
      resolve({ code, reason: reason.toString() }),
    ),
  );
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Timed out waiting for close')),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
}

function subscribe(
  socket: WebSocket,
  streams: unknown[],
  fields: Record<string, unknown> = {},
): void {
  socket.send(JSON.stringify({ type: 'subscribe', ...fields, streams }));
}

async function ping(
  socket: WebSocket,
  messages: Record<string, unknown>[],
): Promise<void> {
  socket.send(JSON.stringify({ type: 'ping' }));
  await waitFor(messages, 'pong');
}

function head(domain: number, fields: Record<string, string>): void {
  notify('scraper_head', JSON.stringify({ domain, ...fields }));
}

// A canonical head that confirms exactly one more block.
function confirm(domain: number, height: number): void {
  head(domain, {
    previousConfirmedHeight: String(height - 1),
    confirmedHeight: String(height),
  });
}

// An indexed head at the tip; fields add or override payload keys.
function advance(
  domain: number,
  indexed: number,
  previous: number,
  fields: Record<string, string> = {},
): void {
  head(domain, {
    headHeight: String(indexed),
    indexedHeight: String(indexed),
    previousIndexedHeight: String(previous),
    confirmedHeight: '5',
    ...fields,
  });
}

function publish(
  id: string,
  domain = 1,
  eventType = 'merkle_tree_insertion',
): void {
  notify('scraper_event', JSON.stringify({ domain, eventType, id }));
}

function explore(messageId = msgId.slice(2)): void {
  notify('scraper_explorer_event', JSON.stringify({ messageId }));
}

function delayServerSendCompletions(
  context: TestContext,
  shouldDelay: (message: Record<string, unknown>) => boolean = (message) =>
    ['event', 'diagnostics', 'message_upsert'].includes(String(message.type)),
): Array<(error?: Error) => void> {
  const completions: Array<(error?: Error) => void> = [];
  releases.push(() => completions.splice(0).forEach((complete) => complete()));
  // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with the socket receiver via .call below.
  const originalSend = WebSocket.prototype.send;
  context.mock.method(
    WebSocket.prototype,
    'send',
    function (
      this: WebSocket,
      data: Parameters<WebSocket['send']>[0],
      optionsOrCallback?:
        | Parameters<WebSocket['send']>[1]
        | ((error?: Error) => void),
      callback?: (error?: Error) => void,
    ): void {
      const completion =
        typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
      const message =
        typeof data === 'string' || Buffer.isBuffer(data)
          ? parseRecord(data.toString())
          : undefined;
      const delay = completion && message && shouldDelay(message);
      const completed = delay
        ? (error?: Error) =>
            completions.push((override = error) => completion(override))
        : completion;
      if (typeof optionsOrCallback === 'function' || !optionsOrCallback) {
        originalSend.call(this, data, completed);
      } else {
        originalSend.call(this, data, optionsOrCallback, completed);
      }
    },
  );
  return completions;
}

function delayFirstExplorerSocket(context: TestContext): Array<() => void> {
  const completions: Array<() => void> = [];
  releases.push(() => completions.splice(0).forEach((complete) => complete()));
  const delayedSockets = new WeakSet<WebSocket>();
  let selectedDelayedSocket = false;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with the socket receiver via .call below.
  const originalSend = WebSocket.prototype.send;
  context.mock.method(
    WebSocket.prototype,
    'send',
    function (
      this: WebSocket,
      data: Parameters<WebSocket['send']>[0],
      optionsOrCallback?:
        | Parameters<WebSocket['send']>[1]
        | ((error?: Error) => void),
      callback?: (error?: Error) => void,
    ): void {
      const completion =
        typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
      const message =
        typeof data === 'string' || Buffer.isBuffer(data)
          ? parseRecord(data.toString())
          : undefined;
      if (
        !selectedDelayedSocket &&
        completion &&
        message?.type === 'message_upsert'
      ) {
        delayedSockets.add(this);
        selectedDelayedSocket = true;
      }
      const delayedCompletion =
        completion &&
        message?.type === 'message_upsert' &&
        delayedSockets.has(this)
          ? (error?: Error) => completions.push(() => completion(error))
          : completion;
      if (typeof optionsOrCallback === 'function' || !optionsOrCallback) {
        originalSend.call(this, data, delayedCompletion);
      } else {
        originalSend.call(this, data, optionsOrCallback, delayedCompletion);
      }
    },
  );
  return completions;
}

// Stalls every server socket's upserts except those that sent the probe message.
function stallAllButProbe(context: TestContext, probe: string): void {
  const completions: Array<() => void> = [];
  releases.push(() => completions.splice(0).forEach((complete) => complete()));
  const healthy = new WeakSet<WebSocket>();
  // eslint-disable-next-line @typescript-eslint/unbound-method -- invoked with the socket receiver via .call below.
  const originalSend = WebSocket.prototype.send;
  context.mock.method(
    WebSocket.prototype,
    'send',
    function (
      this: WebSocket,
      data: Parameters<WebSocket['send']>[0],
      optionsOrCallback?:
        | Parameters<WebSocket['send']>[1]
        | ((error?: Error) => void),
      callback?: (error?: Error) => void,
    ): void {
      const completion =
        typeof optionsOrCallback === 'function' ? optionsOrCallback : callback;
      const message =
        typeof data === 'string' || Buffer.isBuffer(data)
          ? parseRecord(data.toString())
          : undefined;
      const row = message?.data;
      if (
        message?.type === 'message_upsert' &&
        row &&
        typeof row === 'object' &&
        'msg_id' in row &&
        String(row.msg_id).endsWith(probe)
      )
        healthy.add(this);
      const completed =
        completion && message?.type === 'message_upsert' && !healthy.has(this)
          ? () => completions.push(() => completion())
          : completion;
      if (typeof optionsOrCallback === 'function' || !optionsOrCallback) {
        originalSend.call(this, data, completed);
      } else {
        originalSend.call(this, data, optionsOrCallback, completed);
      }
    },
  );
}

function eventSequences(messages: Record<string, unknown>[]): unknown[] {
  return ofType(messages, 'event').map(({ sequence }) => sequence);
}

function ofType(
  messages: Record<string, unknown>[],
  type: string,
): Record<string, unknown>[] {
  return messages.filter((message) => message.type === type);
}

function count(messages: Record<string, unknown>[], type: string): number {
  return ofType(messages, type).length;
}

function has(messages: Record<string, unknown>[], type: string): boolean {
  return messages.some((message) => message.type === type);
}

function types(messages: Record<string, unknown>[]): unknown[] {
  return messages.map(({ type }) => type);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  messages: Record<string, unknown>[],
  type: string,
): Promise<Record<string, unknown>> {
  for (let attempts = 0; attempts < 100; attempts++) {
    const message = messages.find((item) => item.type === type);
    if (message) return message;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${type}`);
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  maxAttempts = 100,
): Promise<void> {
  for (let attempts = 0; attempts < maxAttempts; attempts++) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for condition');
}

async function waitUntilImmediate(
  predicate: () => boolean | Promise<boolean>,
): Promise<void> {
  for (let attempts = 0; attempts < 10_000; attempts++) {
    if (await predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for immediate condition');
}

async function sendFailureCount(): Promise<number> {
  const metric = await websocketSendFailures.get();
  return (
    metric.values.find(({ labels }) => labels.reason === 'send_error')?.value ??
    0
  );
}

function parseRecord(value: string): Record<string, unknown> {
  return record(JSON.parse(value));
}

function record(value: unknown): Record<string, unknown> {
  assert(value && typeof value === 'object' && !Array.isArray(value));
  return value;
}

function recordArray(value: unknown): unknown[] {
  assert(Array.isArray(value));
  return value;
}

function stringArray(value: unknown): string[] {
  assert(
    Array.isArray(value) && value.every((item) => typeof item === 'string'),
  );
  return value;
}

function queryRows<T extends QueryResultRow>(rows: QueryResultRow[]): T[] {
  // CAST: This SQL-aware fake returns the row shape requested by each known query.
  return rows as T[];
}

function captureMessages(socket: WebSocket): Record<string, unknown>[] {
  const messages: Record<string, unknown>[] = [];
  socket.on('message', (data) => messages.push(parseRecord(rawData(data))));
  return messages;
}

async function gaugeSeries(
  server: EventWebSocketServer,
  name: keyof typeof websocketGauges,
): Promise<{ labels: object; value: number }[]> {
  // Collect and read in one turn so the values belong to this server.
  server.collectMetrics();
  const { values } = await websocketGauges[name].get();
  return values.map(({ labels, value }) => ({ labels, value }));
}

async function gauge(
  server: EventWebSocketServer,
  name: keyof typeof websocketGauges,
  labels: Record<string, string> = {},
): Promise<number> {
  const matches = (await gaugeSeries(server, name)).filter((sample) =>
    isDeepStrictEqual(sample.labels, labels),
  );
  assert.equal(matches.length, 1, `${name} ${JSON.stringify(labels)}`);
  return matches[0].value;
}

function connected(
  route: string,
  server: EventWebSocketServer = events,
): Promise<number> {
  return gauge(server, 'connections', { route });
}

function notificationQueue(route: string): Promise<number> {
  return gauge(events, 'notificationQueue', { route });
}

async function connections(
  server: EventWebSocketServer,
): Promise<Record<string, number>> {
  return Object.fromEntries(
    (await gaugeSeries(server, 'connections')).map(({ labels, value }) => [
      Reflect.get(labels, 'route'),
      value,
    ]),
  );
}
