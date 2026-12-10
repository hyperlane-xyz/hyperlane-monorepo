import assert from 'node:assert/strict';
import { createServer } from 'node:http';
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
    if (
      !sql.includes('notification_id') &&
      (sql.includes('"frontier_row"."block_number">') ||
        sql.includes('"frontier_row"."origin_block_height">'))
    ) {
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
      const after = BigInt(String(values[1]));
      const through = BigInt(String(values[2]));
      const cursorHeight = BigInt(String(values[3]));
      const cursorId = BigInt(String(values[4]));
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
              parsedHeight > after &&
              parsedHeight <= through &&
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
          .slice(0, Number(values[5]))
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

const http = createServer();
let events: EventWebSocketServer;
let url: string;
let messagesUrl: string;
let validatorsUrl: string;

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
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  const address = http.address();
  assert(address && typeof address !== 'string');
  url = `ws://127.0.0.1:${address.port}/agents`;
  messagesUrl = `ws://127.0.0.1:${address.port}/messages`;
  validatorsUrl = `ws://127.0.0.1:${address.port}/validators`;
  await events.start(http);
});

afterEach(async () => {
  await events.stop();
  await new Promise<void>((resolve, reject) =>
    http.close((error) => (error ? reject(error) : resolve())),
  );
});

void it('rejects agent backfills without reads and starts live on every connection', async (context) => {
  const original = db.queryLive.bind(db);
  const queries: string[] = [];
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      queries.push(sql);
      return original<T>(sql, values);
    },
  );
  gasPaymentRows.set('200', gasPaymentRow('200', '1'));
  try {
    for (const id of ['201', '202']) {
      const socket = new WebSocket(url);
      const messages = captureMessages(socket);
      try {
        const ready = await waitFor(messages, 'ready');
        assert.equal(ready.historicalStreaming, false);
        assert.equal(ready.streamCursorVersions, undefined);
        const before = queries.length;
        socket.send(
          JSON.stringify({
            type: 'subscribe',
            ...(id === '202' ? { confirmationsByDomain: { 1: 0 } } : {}),
            streams: [
              {
                eventType: 'gas_payment',
                domains: [1],
                streamCursorVersion: 3,
                cursors: [
                  { address: gasPaymaster, domain: 1, afterStreamCursor: '0' },
                ],
              },
            ],
          }),
        );
        assert.match(
          String((await waitFor(messages, 'error')).error),
          /live-only/,
        );
        assert.equal(queries.length, before);
        assert(!messages.some(({ type }) => type === 'subscribed'));
        socket.send(
          JSON.stringify({
            type: 'subscribe',
            streams: [{ eventType: 'gas_payment', domains: [1] }],
          }),
        );
        await waitFor(messages, 'subscribed');
        await waitFor(messages, 'live_start_unavailable');
        socket.send(JSON.stringify({ type: 'ping' }));
        await waitFor(messages, 'pong');
        assert.equal(queries.length, before + 1);
        assert.match(queries[before], /JOIN scraper_checkpoint/);
        assert(
          !messages.some(
            ({ type }) => type === 'event' || type === 'caught_up',
          ),
        );
        gasPaymentRows.set(id, gasPaymentRow(id, '1'));
        notify(
          'scraper_event',
          JSON.stringify({ domain: 1, eventType: 'gas_payment', id }),
        );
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
      } finally {
        socket.close();
        await waitUntil(() => socket.readyState === WebSocket.CLOSED);
      }
    }
  } finally {
    for (const id of ['200', '201', '202']) gasPaymentRows.delete(id);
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
  const original = db.queryLive.bind(db);
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      if (sql.includes('JOIN scraper_checkpoint'))
        return queryRows<T>([liveStartRow]);
      return original<T>(sql, values);
    },
  );
  const socket = new WebSocket(`${validatorsUrl}?domain=1`);
  const messages = captureMessages(socket);
  rows.set('99', { ...row(hookA), domain: 2 });
  try {
    const ready = await waitFor(messages, 'ready');
    assert.deepEqual(ready, {
      type: 'ready',
      domain: 1,
      eventTypes: ['merkle_tree_insertion'],
      historicalStreaming: false,
      liveStartVersion: 1,
    });
    const start = await waitFor(messages, 'live_start');
    assert.deepEqual(
      messages.slice(0, 2).map(({ type }) => type),
      ['ready', 'live_start'],
    );
    assert.equal(start.height, '100');
    assert.deepEqual(start.streams, [
      {
        eventType: 'merkle_tree_insertion',
        address: `0x${liveStartRow.merkle_tree_hook}`,
      },
    ]);
    notify(
      'scraper_event',
      JSON.stringify({
        eventType: 'merkle_tree_insertion',
        domain: 2,
        id: '99',
      }),
    );
    notify(
      'scraper_event',
      JSON.stringify({ eventType: 'dispatch', domain: 1, id: '99' }),
    );
    notify('scraper_event', notification('1'));
    const event = await waitFor(messages, 'event');
    assert.equal(event.eventType, 'merkle_tree_insertion');
    assert.equal(event.domain, 1);
    assert.equal(event.confirmations, undefined);
    socket.send(JSON.stringify({ type: 'ping' }));
    await waitFor(messages, 'pong');
    assert.equal(messages.filter(({ type }) => type === 'event').length, 1);
    assert.equal(await gauge(events, 'connections', { route: 'agent' }), 0);
    assert.equal(
      await gauge(events, 'connections', { route: 'validators' }),
      1,
    );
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
  } finally {
    rows.delete('99');
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    assert.deepEqual(await gaugeSeries(events, 'validatorSubscriptions'), []);
  }
});

void it('rejects invalid URLs before DB reads and unknown domains before readers', async (context) => {
  const queries: string[] = [];
  context.mock.method(db, 'queryLive', async (sql) => {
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
  const socket = new WebSocket(`${validatorsUrl}?domain=999&confirmations=0`);
  const messages = captureMessages(socket);
  const closed = new Promise<number>((resolve) =>
    socket.once('close', resolve),
  );
  assert.match(
    String((await waitFor(messages, 'error')).error),
    /Unknown domain 999/,
  );
  assert.equal(await closed, 1008);
  assert.equal(queries.length, 1);
  assert.equal(initialize.mock.callCount(), 0);
});

for (const failure of ['unavailable', 'database']) {
  void it(`rejects ${failure} validator confirmation setup without a ready frame`, async (context) => {
    context.mock.method(
      db,
      'queryLive',
      async <T extends QueryResultRow>(sql: string): Promise<T[]> => {
        if (sql.startsWith('SELECT id FROM domain'))
          return queryRows<T>([{ id: 1 }]);
        if (failure === 'database') throw new Error('snapshot failed');
        return [];
      },
    );
    const socket = new WebSocket(`${validatorsUrl}?domain=1&confirmations=0`);
    const messages = captureMessages(socket);
    const closed = new Promise<number>((resolve) =>
      socket.once('close', resolve),
    );
    const code = await closed;
    // Database failure terminates the socket; unavailable policies close with 1008.
    assert.equal(code, failure === 'database' ? 1013 : 1008);
    assert.equal(
      messages.some(({ type }) => type === 'error'),
      failure !== 'database',
    );
    assert(!messages.some(({ type }) => type === 'ready'));
    assert.equal(await gauge(events, 'validatorPendingSetups'), 0);
    assert.equal(
      await gauge(events, 'connections', { route: 'validators' }),
      0,
    );
  });
}

void it('rejects validator subscription changes, binary frames, large frames and excessive messages', async () => {
  for (const kind of ['subscribe', 'binary', 'oversized', 'rate']) {
    const socket = new WebSocket(`${validatorsUrl}?domain=1`);
    const messages = captureMessages(socket);
    const code = new Promise<number>((resolve) =>
      socket.once('close', resolve),
    );
    await waitFor(messages, 'ready');
    if (kind === 'subscribe')
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          streams: [{ eventType: 'dispatch', domains: [2] }],
        }),
      );
    if (kind === 'binary') socket.send(Buffer.from('{"type":"ping"}'));
    if (kind === 'oversized') socket.send('x'.repeat(1025));
    if (kind === 'rate')
      for (let i = 0; i < 31; i++) socket.send('{"type":"ping"}');
    assert.equal(await code, kind === 'oversized' ? 1009 : 1008);
    assert.equal(
      messages.filter(({ type }) => type === 'subscribed').length,
      0,
    );
  }
  await waitUntil(
    async () =>
      (await gauge(events, 'connections', { route: 'validators' })) === 0,
  );
});

void it('limits validator IPs and total capacity independently from agents and messages', async () => {
  const sockets: WebSocket[] = [];
  const open = async (ip: string) => {
    const socket = new WebSocket(`${validatorsUrl}?domain=1`, {
      headers: { 'cf-connecting-ip': ip },
    });
    sockets.push(socket);
    await waitFor(captureMessages(socket), 'ready');
    return socket;
  };
  const rejected = async (ip: string, expected: number) => {
    await upgradeRejected(`${validatorsUrl}?domain=1`, expected, ip);
  };
  try {
    for (let i = 0; i < 5; i++) await open('203.0.113.11');
    await rejected('203.0.113.11', 429);
    await open('203.0.113.12');
    await rejected('203.0.113.13', 503);
    for (const endpoint of [url, messagesUrl]) {
      const socket = new WebSocket(endpoint);
      sockets.push(socket);
      await waitFor(captureMessages(socket), 'ready');
    }
    sockets[0]?.close();
    await waitUntil(
      async () =>
        (await gauge(events, 'connections', { route: 'validators' })) === 5,
    );
    await open('203.0.113.11');
    assert.equal(
      await gauge(events, 'connections', { route: 'validators' }),
      6,
    );
  } finally {
    sockets.forEach((socket) => socket.close());
    await waitUntil(() =>
      sockets.every((socket) => socket.readyState === WebSocket.CLOSED),
    );
  }
});

void it('bounds setup work after disconnects and recovers capacity without creating readers', async (context) => {
  const { EventWebSocketServer } = await import('./event-websocket.js');
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const initialize = context.mock.method(EventSource.prototype, 'subscribe');
  const localHttp = createServer();
  const localEvents = new EventWebSocketServer({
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
  const sockets: WebSocket[] = [];
  try {
    await new Promise<void>((resolve) =>
      localHttp.listen(0, '127.0.0.1', resolve),
    );
    await localEvents.start(localHttp);
    const address = localHttp.address();
    assert(address && typeof address !== 'string');
    const endpoint = `ws://127.0.0.1:${address.port}/validators?domain=1`;
    for (let i = 0; i < 32; i++) {
      if (i === 8) {
        sockets.forEach((socket) => socket.close());
        await waitUntil(() =>
          sockets.every((socket) => socket.readyState === WebSocket.CLOSED),
        );
        await upgradeRejected(endpoint, 429, '203.0.113.90');
      }
      const socket = new WebSocket(endpoint, {
        headers: {
          'cf-connecting-ip': i < 8 ? '203.0.113.90' : `203.0.113.${100 + i}`,
        },
      });
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      });
    }
    assert.equal(await gauge(localEvents, 'validatorPendingSetups'), 32);
    await upgradeRejected(endpoint, 503, '203.0.113.200');
    sockets.forEach((socket) => socket.close());
    await waitUntil(() =>
      sockets.every((socket) => socket.readyState === WebSocket.CLOSED),
    );
    assert.equal(await gauge(localEvents, 'validatorReservedConnections'), 32);
    release();
    await waitUntil(
      async () =>
        (await gauge(localEvents, 'validatorReservedConnections')) === 0,
    );
    assert.equal(initialize.mock.callCount(), 0);
    const replacement = new WebSocket(endpoint);
    sockets.push(replacement);
    await waitFor(captureMessages(replacement), 'ready');
  } finally {
    sockets.forEach((socket) => socket.terminate());
    release();
    await waitUntil(
      async () =>
        (await gauge(localEvents, 'validatorReservedConnections')) === 0,
    );
    await localEvents.stop();
    await new Promise<void>((resolve, reject) =>
      localHttp.close((error) => (error ? reject(error) : resolve())),
    );
  }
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
  const sockets: WebSocket[] = [];
  try {
    for (let i = 0; i < 6; i++) {
      const socket = new WebSocket(`${validatorsUrl}?domain=1`, {
        headers: { 'cf-connecting-ip': `203.0.113.${80 + i}` },
      });
      sockets.push(socket);
      await waitFor(captureMessages(socket), 'ready');
    }
    sockets[0].send('{"type":"subscribe"}');
    await waitUntil(() => delayed.length === 1);
    assert.equal(
      await gauge(events, 'connections', { route: 'validators' }),
      5,
    );
    assert.equal(await gauge(events, 'validatorReservedConnections'), 6);
    await upgradeRejected(`${validatorsUrl}?domain=1`, 503);
  } finally {
    delayed.forEach((socket) => original.call(socket, 1008));
    sockets.forEach((socket) => socket.close());
    await waitUntil(() =>
      sockets.every((socket) => socket.readyState === WebSocket.CLOSED),
    );
  }
});

void it('uses the validator pool for both canonical publication paths', async (context) => {
  const original = db.queryLive.bind(db);
  const queries: string[] = [];
  context.mock.method(
    db,
    'queryValidator',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      queries.push(sql);
      if (sql.includes('JOIN scraper_checkpoint'))
        return queryRows<T>([liveStartRow]);
      return original<T>(sql, values);
    },
  );
  context.mock.method(db, 'queryLive', async () => {
    throw new Error('Validator-only traffic leaked into live pool');
  });
  const socket = new WebSocket(`${validatorsUrl}?domain=1`);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    await waitFor(messages, 'live_start');
    notify('scraper_event', notification('1'));
    // The batch timer can't fire before these reads: both settle in microtasks.
    assert.equal(
      await gauge(events, 'notificationQueue', { route: 'validators' }),
      1,
    );
    assert.equal(
      await gauge(events, 'notificationQueue', { route: 'agent' }),
      0,
    );
    assert.equal(
      await gauge(events, 'notificationQueue', { route: 'messages' }),
      0,
    );
    await waitFor(messages, 'event');
    assert.equal(
      await gauge(events, 'notificationQueue', { route: 'validators' }),
      0,
    );
    messages.length = 0;
    rows.set('987001', { ...row(hookA), block_number: '101' });
    notify(
      'scraper_head',
      JSON.stringify({
        domain: 1,
        confirmedHeight: '101',
        previousConfirmedHeight: '100',
      }),
    );
    await waitFor(messages, 'event');
    assert(queries.some((sql) => sql.includes('notification_id')));
    assert(queries.some((sql) => sql.includes('"frontier_row"')));
  } finally {
    rows.delete('987001');
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
});

for (const channel of ['scraper_event', 'scraper_head']) {
  void it(`keeps agent publication independent from blocked validator ${channel} reads`, async (context) => {
    const original = db.queryValidator.bind(db);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    let finished = false;
    context.mock.method(
      db,
      'queryValidator',
      async <T extends QueryResultRow>(
        sql: string,
        values: unknown[] = [],
      ): Promise<T[]> => {
        if (sql.includes('notification_id') || sql.includes('"frontier_row"')) {
          blocked = true;
          await gate;
          try {
            return await original<T>(sql, values);
          } finally {
            finished = true;
          }
        }
        return original<T>(sql, values);
      },
    );
    const validator = new WebSocket(`${validatorsUrl}?domain=1`);
    const validatorMessages = captureMessages(validator);
    const agent = new WebSocket(url);
    const agentMessages = captureMessages(agent);
    rows.set('987002', { ...row(hookA), domain: 2, block_number: '101' });
    try {
      await waitFor(validatorMessages, 'ready');
      await waitFor(agentMessages, 'ready');
      agent.send(
        JSON.stringify({
          type: 'subscribe',
          streams: [{ eventType: 'merkle_tree_insertion', domains: [2] }],
        }),
      );
      await waitFor(agentMessages, 'subscribed');
      const publish = (domain: number, id: string) =>
        notify(
          channel,
          JSON.stringify(
            channel === 'scraper_event'
              ? { eventType: 'merkle_tree_insertion', domain, id }
              : {
                  domain,
                  previousConfirmedHeight: '100',
                  confirmedHeight: '101',
                },
          ),
        );
      publish(1, '1');
      await waitUntil(() => blocked);
      publish(2, '987002');
      const event = await waitFor(agentMessages, 'event');
      assert.equal(event.domain, 2);
      assert.equal(finished, false);
      assert.equal(agent.readyState, WebSocket.OPEN);
    } finally {
      release();
      if (blocked) await waitUntil(() => finished);
      rows.delete('987002');
      validator.close();
      agent.close();
      await waitUntil(
        () =>
          validator.readyState === WebSocket.CLOSED &&
          agent.readyState === WebSocket.CLOSED,
      );
    }
  });
}

for (const failure of ['head', 'queue']) {
  void it(`keeps custom validator readers connected after a canonical ${failure} failure`, async (context) => {
    const original = db.queryValidator.bind(db);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    let customReads = 0;
    context.mock.method(
      db,
      'queryValidator',
      async <T extends QueryResultRow>(
        sql: string,
        values: unknown[] = [],
      ): Promise<T[]> => {
        if (sql.includes('LEFT JOIN LATERAL'))
          return queryRows<T>([
            {
              ...liveStartRow,
              confirmations: 0,
              height: '10',
              head_height: '10',
              indexed_height: '10',
              confirmed_height: '5',
            },
          ]);
        if (sql.includes('confirmation_events')) {
          customReads++;
          return [];
        }
        if (sql.includes('notification_id') || sql.includes('"frontier_row"')) {
          blocked = true;
          if (failure === 'queue') await gate;
          throw new Error('canonical read failed');
        }
        return original<T>(sql, values);
      },
    );
    const canonical = new WebSocket(`${validatorsUrl}?domain=1`);
    const custom = new WebSocket(`${validatorsUrl}?domain=1&confirmations=0`);
    const canonicalMessages = captureMessages(canonical);
    const customMessages = captureMessages(custom);
    try {
      await Promise.all([
        waitFor(canonicalMessages, 'ready'),
        waitFor(customMessages, 'live_start'),
      ]);
      if (failure === 'head') {
        notify(
          'scraper_head',
          JSON.stringify({
            domain: 1,
            previousConfirmedHeight: '10',
            confirmedHeight: '11',
          }),
        );
      } else {
        notify('scraper_event', notification('1'));
        await waitUntil(() => blocked);
        for (let batch = 0; batch < 11; batch++) {
          for (let index = 0; index < 1_000; index++)
            notify(
              'scraper_event',
              notification(String(500_000 + batch * 1_000 + index)),
            );
          await waitUntil(
            async () =>
              (await gauge(events, 'notificationQueue', { route: 'agent' })) ===
              0,
          );
        }
      }
      await waitUntil(() => canonical.readyState === WebSocket.CLOSED);
      assert.equal(custom.readyState, WebSocket.OPEN);
      notify(
        'scraper_head',
        JSON.stringify({
          domain: 1,
          headHeight: '11',
          indexedHeight: '11',
          previousIndexedHeight: '10',
          confirmedHeight: '5',
        }),
      );
      await waitUntil(() => customReads > 0);
      custom.send(JSON.stringify({ type: 'ping' }));
      await waitFor(customMessages, 'pong');
    } finally {
      release();
      canonical.close();
      custom.close();
      await waitUntil(() =>
        [canonical, custom].every(
          ({ readyState }) => readyState === WebSocket.CLOSED,
        ),
      );
    }
  });
}

void it('samples a current boundary when joining an advanced shared validator reader', async (context) => {
  const original = db.queryLive.bind(db);
  let height = '10';
  let reads = 0;
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      if (sql.includes('LEFT JOIN LATERAL'))
        return queryRows<T>([
          {
            ...liveStartRow,
            confirmations: 0,
            height,
            head_height: height,
            indexed_height: height,
            confirmed_height: '5',
          },
        ]);
      if (sql.includes('confirmation_events')) {
        reads++;
        return [];
      }
      return original<T>(sql, values);
    },
  );
  const sockets: WebSocket[] = [];
  try {
    const first = new WebSocket(`${validatorsUrl}?domain=1&confirmations=0`);
    sockets.push(first);
    assert.equal(
      (await waitFor(captureMessages(first), 'live_start')).height,
      '10',
    );
    height = '11';
    notify(
      'scraper_head',
      JSON.stringify({
        domain: 1,
        headHeight: height,
        indexedHeight: height,
        previousIndexedHeight: '10',
        confirmedHeight: '5',
      }),
    );
    await waitUntil(() => reads === 1);
    const second = new WebSocket(`${validatorsUrl}?domain=1&confirmations=0`);
    sockets.push(second);
    const messages = captureMessages(second);
    const boundary = await waitFor(messages, 'live_start');
    assert.equal(boundary.height, '11');
    assert.deepEqual(
      messages.slice(0, 2).map(({ type }) => type),
      ['ready', 'live_start'],
    );
    assert.equal(await gauge(events, 'validatorSharedReaders'), 1);
  } finally {
    sockets.forEach((socket) => socket.close());
    await waitUntil(() =>
      sockets.every((socket) => socket.readyState === WebSocket.CLOSED),
    );
  }
});

void it('keeps deep public confirmations out of agent windows and read capacity', async (context) => {
  let release = () => {};
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const privateRanges: unknown[][] = [];
  let publicReads = 0;
  const query = async <T extends QueryResultRow>(
    sql: string,
    values: unknown[] = [],
  ): Promise<T[]> => {
    if (sql.startsWith('SELECT id FROM domain'))
      return queryRows<T>([{ id: values[0] }]);
    if (sql.includes('LEFT JOIN LATERAL'))
      return queryRows<T>(
        recordArray(values[0]).map((domain, i) => ({
          ...liveStartRow,
          domain,
          confirmations: recordArray(values[1])[i],
          height: String(1000 - Number(recordArray(values[1])[i])),
          head_height: '1000',
          indexed_height: '1000',
          confirmed_height: '900',
        })),
      );
    if (sql.includes('confirmation_events'))
      return queryRows<T>([
        {
          ...row(hookA),
          domain: values[0],
          block_number: values[3],
          frontier_height: values[3],
          frontier_id: values[3],
          block_hash: `\\x${'ab'.repeat(32)}`,
        },
      ]);
    return [];
  };
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(sql: string, values: unknown[] = []) => {
      if (sql.includes('confirmation_events')) privateRanges.push(values);
      return query<T>(sql, values);
    },
  );
  context.mock.method(
    db,
    'queryValidator',
    async <T extends QueryResultRow>(sql: string, values: unknown[] = []) => {
      if (sql.includes('confirmation_events')) {
        publicReads++;
        await blocked;
      }
      return query<T>(sql, values);
    },
  );
  const agent = new WebSocket(url);
  const frames = captureMessages(agent);
  const validators: WebSocket[] = [];
  try {
    await waitFor(frames, 'ready');
    agent.send(
      JSON.stringify({
        type: 'subscribe',
        streams: [
          {
            eventType: 'merkle_tree_insertion',
            domains: [1, 2, 3, 4],
            confirmations: 0,
          },
        ],
      }),
    );
    await waitUntil(
      () => frames.filter((f) => f.type === 'live_start').length === 4,
    );
    for (const domain of [1, 2, 3, 4]) {
      const socket = new WebSocket(
        `${validatorsUrl}?domain=${domain}&confirmations=1000`,
      );
      validators.push(socket);
      await waitFor(captureMessages(socket), 'live_start');
    }
    for (const height of [1001, 1002]) {
      for (const domain of [1, 2, 3, 4])
        notify(
          'scraper_head',
          JSON.stringify({
            domain,
            headHeight: String(height),
            indexedHeight: String(height),
            previousIndexedHeight: String(height - 1),
            confirmedHeight: '900',
            previousConfirmedHeight: '900',
          }),
        );
      await waitUntil(
        () =>
          frames.filter((f) => f.type === 'event').length ===
          (height - 1000) * 4,
      );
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
  } finally {
    release();
    for (const socket of [agent, ...validators]) socket.close();
    await waitUntil(() =>
      [agent, ...validators].every(
        (socket) => socket.readyState === WebSocket.CLOSED,
      ),
    );
  }
});

for (const kind of ['canonical validator', 'public blocks']) {
  void it(`paces ${kind} frames without exhausting agent outbound capacity`, async (context) => {
    const socket = new WebSocket(
      kind === 'canonical validator'
        ? `${validatorsUrl}?domain=1`
        : `${messagesUrl}?blocks=true`,
    );
    const frames = captureMessages(socket);
    const agent = new WebSocket(url);
    const agentFrames = captureMessages(agent);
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
    try {
      const route = kind === 'canonical validator' ? 'validators' : 'messages';
      for (let i = 0; i < 5; i++) {
        if (kind === 'canonical validator')
          notify(
            'scraper_event',
            JSON.stringify({
              eventType: 'merkle_tree_insertion',
              domain: 1,
              id: '1',
            }),
          );
        else
          notify(
            'scraper_head',
            JSON.stringify({
              domain: 1,
              headHeight: String(i + 1),
              indexedHeight: String(i + 1),
              indexedHash: 'ab'.repeat(32),
              confirmedHeight: '0',
              previousConfirmedHeight: '0',
            }),
          );
        await waitUntil(async () =>
          i === 0
            ? completions.length === 1
            : (await gauge(events, 'queuedMessages', { route })) === i,
        );
      }
      assert.equal(
        completions.length,
        1,
        'one in-flight data frame per socket',
      );
      assert.equal(await gauge(events, 'queuedMessages', { route }), 4);
      agent.send(JSON.stringify({ type: 'ping' }));
      await waitFor(agentFrames, 'pong');
      assert.equal(agent.readyState, WebSocket.OPEN);
      assert.equal(socket.readyState, WebSocket.OPEN);
      const beforeClose = await gauge(events, 'outboundPendingBytes');
      assert(beforeClose > 0);
      socket.close();
      await waitUntil(
        async () =>
          socket.readyState === WebSocket.CLOSED &&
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
    } finally {
      completions.splice(0).forEach((complete) => complete());
      socket.close();
      agent.close();
      await waitUntil(() =>
        [socket, agent].every((peer) => peer.readyState === WebSocket.CLOSED),
      );
    }
  });
}

void it('shares one custom reader and keeps reading while send completions are stalled', async (context) => {
  const original = db.queryLive.bind(db);
  let snapshots = 0;
  let reads = 0;
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      if (sql.includes('LEFT JOIN LATERAL')) {
        snapshots++;
        return queryRows<T>([
          {
            ...liveStartRow,
            confirmations: 0,
            height: '10',
            head_height: '10',
            indexed_height: '10',
            confirmed_height: '5',
          },
        ]);
      }
      if (sql.includes('confirmation_events')) {
        reads++;
        const height = String(values[3]);
        if (height === '12') return [];
        return queryRows<T>([
          {
            ...row(hookA),
            block_number: height,
            frontier_height: height,
            frontier_id: String(reads),
            block_hash: `\\x${'ab'.repeat(32)}`,
          },
        ]);
      }
      return original<T>(sql, values);
    },
  );
  const sockets = [
    new WebSocket(`${validatorsUrl}?domain=1&confirmations=0`),
    new WebSocket(`${validatorsUrl}?domain=1&confirmations=0`),
  ];
  const messages = sockets.map(captureMessages);
  const completions = delayServerSendCompletions(context);
  try {
    await Promise.all(
      messages.map(async (frames) => {
        await waitFor(frames, 'ready');
        await waitFor(frames, 'live_start');
      }),
    );
    assert.equal(snapshots, 2);
    assert.equal(await gauge(events, 'validatorSharedReaders'), 1);
    for (const height of ['11', '12']) {
      notify(
        'scraper_head',
        JSON.stringify({
          domain: 1,
          headHeight: height,
          indexedHeight: height,
          previousIndexedHeight: String(Number(height) - 1),
          confirmedHeight: '5',
        }),
      );
      await waitUntil(() => reads === Number(height) - 10);
      if (height === '11')
        await Promise.all(messages.map((frames) => waitFor(frames, 'event')));
    }
    assert.equal(reads, 2);
    assert.equal(completions.length, 2);
  } finally {
    completions.splice(0).forEach((complete) => complete());
    sockets.forEach((socket) => socket.close());
    await waitUntil(() =>
      sockets.every((socket) => socket.readyState === WebSocket.CLOSED),
    );
    assert.equal(await gauge(events, 'validatorSharedReaders'), 0);
  }
});

for (const eventType of ['dispatch', 'blocks']) {
  void it(`keeps legacy ${eventType} subscriptions available when a domain is missing`, async (context) => {
    const original = db.queryLive.bind(db);
    context.mock.method(
      db,
      'queryLive',
      async <T extends QueryResultRow>(
        sql: string,
        values: unknown[] = [],
      ): Promise<T[]> => {
        if (sql.includes('JOIN scraper_checkpoint'))
          return queryRows<T>([liveStartRow]);
        return original<T>(sql, values);
      },
    );
    const socket = new WebSocket(url);
    const messages = captureMessages(socket);
    try {
      await waitFor(messages, 'ready');
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          streams: [
            { eventType, domains: [1, 999] },
            ...(eventType === 'blocks'
              ? [{ eventType: 'dispatch', domains: [1, 999] }]
              : []),
          ],
        }),
      );
      await waitFor(messages, 'subscribed');
      const unavailable = await waitFor(messages, 'live_start_unavailable');
      assert.equal(unavailable.domain, 999);
      assert(
        messages.some(
          ({ type, domain }) => type === 'live_start' && domain === 1,
        ),
      );
      socket.send('{"type":"ping"}');
      await waitFor(messages, 'pong');
      assert(!messages.some(({ type }) => type === 'error'));
    } finally {
      socket.close();
      await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    }
  });
}

void it('rejects a domain override without scraper-head state', async (context) => {
  context.mock.method(db, 'queryLive', async () => []);
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  const closed = new Promise<number>((resolve) =>
    socket.once('close', resolve),
  );
  await waitFor(messages, 'ready');
  socket.send(
    JSON.stringify({
      type: 'subscribe',
      confirmationsByDomain: { 999: 0 },
      streams: [{ eventType: 'dispatch', domains: [999] }],
    }),
  );
  assert.match(
    String((await waitFor(messages, 'error')).error),
    /Custom confirmations unavailable for domain 999/,
  );
  assert.equal(await closed, 1008);
  assert(!messages.some(({ type }) => type === 'subscribed'));
});

void it('provides quiet-chain live starts and isolates malformed checkpoints without scanning events', async (context) => {
  let queries = 0;
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      queries++;
      assert.match(sql, /JOIN scraper_checkpoint/);
      assert.deepEqual(values, [[1, -2, 2]]);
      return queryRows<T>([
        liveStartRow,
        { ...liveStartRow, domain: -2, height: '0' },
        { ...liveStartRow, domain: 2, hash: 'ab' },
      ]);
    },
  );
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  try {
    const ready = await waitFor(messages, 'ready');
    assert.equal(ready.liveStartVersion, 1);
    const eventTypes = ['dispatch', 'gas_payment', 'merkle_tree_insertion'];
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        streams: eventTypes.map((eventType) => ({
          eventType,
          domains: [1, 4294967294, 2],
        })),
      }),
    );
    await waitFor(messages, 'live_start_unavailable');
    const starts = messages.filter(({ type }) => type === 'live_start');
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
    assert(
      !messages.some(({ type }) => type === 'event' || type === 'caught_up'),
    );
  } finally {
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
});

void it('applies domain overrides across event types with legacy and canonical fallbacks', async (context) => {
  const original = db.queryLive.bind(db);
  const snapshots: unknown[][] = [];
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      if (sql.includes('LEFT JOIN LATERAL')) {
        snapshots.push(values);
        const domains = values[0];
        assert(Array.isArray(domains));
        return queryRows<T>(
          domains.map((domain, index) => ({
            ...liveStartRow,
            domain: Number(domain),
            head_height: '10',
            indexed_height: '10',
            confirmed_height: '5',
            confirmations: Number(recordArray(values[1])[index]),
            height: String(10 - Number(recordArray(values[1])[index])),
          })),
        );
      }
      if (sql.includes('JOIN scraper_checkpoint'))
        return queryRows<T>([{ ...liveStartRow, domain: 3, height: '5' }]);
      if (sql.includes("encode(indexed_hash, 'hex')"))
        return queryRows<T>([
          {
            domain: 1,
            indexed_height: '10',
            head_height: '10',
            confirmed_height: '5',
            hash: liveStartRow.hash,
          },
        ]);
      if (sql.includes('confirmation_events')) return [];
      return original<T>(sql, values);
    },
  );
  rows.set('994001', { ...row(hookA, 0), domain: 1 });
  rows.set('994003', { ...row(hookA, 0), domain: 3 });
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  const confirmationsByDomain = { 1: 0, 2: 3 };
  try {
    const ready = await waitFor(messages, 'ready');
    assert.equal(record(ready.confirmations).byDomain, true);
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        confirmationsByDomain,
        streams: [
          ...EVENT_TYPES.map((eventType) => ({
            eventType,
            // Keep canonical filtering regardless of the domain/group order.
            domains:
              eventType === 'merkle_tree_insertion' ? [3, 2, 1] : [1, 2, 3],
            ...(['dispatch', 'delivery'].includes(eventType)
              ? { confirmations: 2 }
              : {}),
          })),
          { eventType: 'blocks', domains: [1, 2, 3] },
        ],
      }),
    );
    const ack = await waitFor(messages, 'subscribed');
    assert.deepEqual(ack.confirmationsByDomain, confirmationsByDomain);
    await waitUntil(
      () => messages.filter(({ type }) => type === 'live_start').length === 11,
    );
    const starts = messages.filter(({ type }) => type === 'live_start');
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
    notify(
      'scraper_event',
      JSON.stringify({
        domain: 1,
        eventType: 'merkle_tree_insertion',
        id: '994001',
      }),
    );
    notify(
      'scraper_event',
      JSON.stringify({
        domain: 3,
        eventType: 'merkle_tree_insertion',
        id: '994003',
      }),
    );
    const event = await waitFor(messages, 'event');
    assert.equal(event.domain, 3);
    assert.equal(event.confirmations, undefined);
    assert(
      !notifiedIds.has('994001'),
      'overridden domains do not also receive canonical publication',
    );
    assert.equal(messages.filter(({ type }) => type === 'event').length, 1);
  } finally {
    rows.delete('994001');
    rows.delete('994003');
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
});

void it('batches distinct policies and shares ranges across advisory and custom cursors', async (context) => {
  const snapshots: unknown[][] = [];
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      assert.match(sql, /LEFT JOIN LATERAL/);
      snapshots.push(values);
      return queryRows<T>(
        recordArray(values[0]).map((domain, index) => ({
          ...liveStartRow,
          domain,
          confirmations: recordArray(values[1])[index],
          head_height: '100',
          indexed_height: '90',
          confirmed_height: '80',
          height: '90',
        })),
      );
    },
  );
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        confirmationsByDomain: { 1: 0, 2: 2, 3: 3 },
        streams: EVENT_TYPES.map((eventType) => ({
          eventType,
          domains: [1, 2, 3],
          includeZeroConfirmations: true,
        })),
      }),
    );
    await waitUntil(
      () => messages.filter(({ type }) => type === 'live_start').length === 20,
    );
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
  } finally {
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
});

void it('automatically distinguishes canonical, custom and advisory zero-confirmation boundaries', async (context) => {
  const confirmations: unknown[] = [];
  const ranges: unknown[][] = [];
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      if (sql.includes('LEFT JOIN LATERAL')) {
        confirmations.push(...recordArray(values[1]));
        return queryRows<T>(
          recordArray(values[1]).map((count) => ({
            ...liveStartRow,
            confirmations: count,
            head_height: '112',
            indexed_height: '110',
            confirmed_height: '100',
            height: count === 2 ? '108' : '110',
            hash: (count === 2 ? 'cd' : 'ef').repeat(32),
          })),
        );
      }
      if (sql.includes('JOIN scraper_checkpoint'))
        return queryRows<T>([liveStartRow]);
      if (sql.includes('confirmation_events')) {
        ranges.push(values);
        return [];
      }
      throw new Error(`Unexpected boundary query: ${sql}`);
    },
  );
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        streams: [
          {
            eventType: 'merkle_tree_insertion',
            domains: [1],
            confirmations: 2,
            includeZeroConfirmations: true,
          },
          { eventType: 'dispatch', domains: [1] },
        ],
      }),
    );
    await waitUntil(
      () => messages.filter(({ type }) => type === 'live_start').length === 3,
    );
    const starts = messages.filter(({ type }) => type === 'live_start');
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
  } finally {
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
});

for (const rollback of [false, true]) {
  void it(`shares a custom snapshot across all event types${rollback ? ' and refreshes it after a setup rollback' : ''}`, async (context) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let queries = 0;
    context.mock.method(
      db,
      'queryLive',
      async <T extends QueryResultRow>(sql: string): Promise<T[]> => {
        assert.match(sql, /LEFT JOIN LATERAL/);
        const first = ++queries === 1;
        if (first) await held;
        return queryRows<T>([
          {
            ...liveStartRow,
            confirmations: 2,
            height: rollback && !first ? '99' : '100',
            head_height: rollback && !first ? '101' : '102',
            indexed_height: rollback && !first ? '99' : '100',
            confirmed_height: '90',
            hash: (rollback && !first ? 'cd' : 'ab').repeat(32),
          },
        ]);
      },
    );
    const socket = new WebSocket(url);
    const messages = captureMessages(socket);
    try {
      await waitFor(messages, 'ready');
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          streams: [
            'dispatch',
            'delivery',
            'gas_payment',
            'merkle_tree_insertion',
          ].map((eventType) => ({ eventType, domains: [1], confirmations: 2 })),
        }),
      );
      await waitUntil(() => queries === 1);
      if (rollback)
        notify(
          'scraper_head',
          JSON.stringify({
            domain: 1,
            confirmedHeight: '90',
            previousConfirmedHeight: '90',
            indexedHeight: '99',
            previousIndexedHeight: '100',
            headHeight: '101',
          }),
        );
      await new Promise((resolve) => setImmediate(resolve));
      release();
      await waitUntil(
        () => messages.filter(({ type }) => type === 'live_start').length === 4,
      );
      assert.equal(queries, rollback ? 2 : 1);
      const starts = messages.filter(({ type }) => type === 'live_start');
      assert(
        starts.every(
          ({ height, hash, confirmations }) =>
            height === (rollback ? '99' : '100') &&
            hash === `0x${(rollback ? 'cd' : 'ab').repeat(32)}` &&
            confirmations === 2,
        ),
      );
      assert.equal(socket.readyState, WebSocket.OPEN);
    } finally {
      release();
      socket.close();
      await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    }
  });
}

void it('keeps custom streams without retained checkpoints unavailable, never canonical', async (context) => {
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(sql: string): Promise<T[]> => {
      assert.match(sql, /LEFT JOIN LATERAL/);
      return queryRows<T>([
        {
          domain: 1,
          head_height: '120',
          indexed_height: '110',
          confirmed_height: '100',
          confirmations: 30,
          height: null,
        },
      ]);
    },
  );
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        streams: [
          {
            eventType: 'merkle_tree_insertion',
            domains: [1],
            confirmations: 30,
          },
        ],
      }),
    );
    const unavailable = await waitFor(messages, 'live_start_unavailable');
    assert.equal(unavailable.confirmations, 30);
    assert.equal(unavailable.domain, 1);
    assert(!messages.some(({ type }) => type === 'live_start'));
    assert.equal(socket.readyState, WebSocket.OPEN);
  } finally {
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
});

void it('registers live delivery before reading the boundary and resamples on reconnect', async (context) => {
  const original = db.queryLive.bind(db);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let queries = 0;
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      if (!sql.includes('JOIN scraper_checkpoint'))
        return original<T>(sql, values);
      const height = ++queries === 1 ? '100' : '101';
      await held;
      return queryRows<T>([{ ...liveStartRow, height }]);
    },
  );
  const sockets: WebSocket[] = [];
  rows.set('9021', { ...row(hookA, 1), block_number: '101' });
  try {
    for (const height of ['100', '101']) {
      const socket = new WebSocket(url);
      sockets.push(socket);
      const messages = captureMessages(socket);
      await waitFor(messages, 'ready');
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          streams: [{ eventType: 'merkle_tree_insertion', domains: [1] }],
        }),
      );
      await waitFor(messages, 'subscribed');
      if (height === '100') {
        await waitUntil(() => queries === 1);
        notify('scraper_event', notification('9021'));
        await waitFor(messages, 'event');
        assert(!messages.some(({ type }) => type === 'live_start'));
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
      socket.close();
      await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    }
    assert.equal(queries, 2);
  } finally {
    release();
    rows.delete('9021');
    sockets.forEach((socket) => socket.terminate());
  }
});

void it('closes a failed boundary snapshot without claiming a live start', async (context) => {
  context.mock.method(db, 'queryLive', async () => {
    throw new Error('snapshot failed');
  });
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        streams: [{ eventType: 'dispatch', domains: [1] }],
      }),
    );
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    assert(!messages.some(({ type }) => type === 'live_start'));
    assert(messages.some(({ type }) => type === 'subscribed'));
  } finally {
    socket.terminate();
  }
});

for (const route of ['agents', 'messages']) {
  void it(`${route} cancels confirmation setup when disconnected during the block snapshot`, async (context) => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let snapshotStarted = false;
    context.mock.method(db, 'queryLive', async (sql) => {
      assert(sql.includes("encode(indexed_hash, 'hex')"));
      snapshotStarted = true;
      await held;
      return [];
    });
    const initialize = context.mock.method(EventSource.prototype, 'subscribe');
    const socket = new WebSocket(
      route === 'agents'
        ? url
        : `${messagesUrl}?blocks=true&confirmations=0&domains=1`,
    );
    const messages = captureMessages(socket);
    try {
      if (route === 'agents') {
        await waitFor(messages, 'ready');
        socket.send(
          JSON.stringify({
            type: 'subscribe',
            streams: [
              { eventType: 'blocks', domains: [1] },
              { eventType: 'dispatch', domains: [1], confirmations: 0 },
            ],
          }),
        );
      }
      await waitUntil(() => snapshotStarted);
      if (route === 'messages')
        assert.equal(await gauge(events, 'messagePendingSetups'), 1);
      socket.close();
      await waitUntil(() => socket.readyState === WebSocket.CLOSED);
      await waitUntil(
        async () =>
          (await gauge(events, 'connections', { route: 'agent' })) === 0 &&
          (await gauge(events, 'connections', { route: 'messages' })) === 0,
      );
      if (route === 'messages')
        assert.equal(await gauge(events, 'messagePendingSetups'), 1);
      release();
      // Let all async setup continuations finish after the held query resolves.
      await nextTurn();
      if (route === 'messages')
        assert.equal(await gauge(events, 'messagePendingSetups'), 0);
      assert.equal(initialize.mock.callCount(), 0);
      assert(!messages.some(({ type }) => type === 'subscribed'));
    } finally {
      release();
      socket.close();
      await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    }
  });

  void it(`${route} streams opt-in block snapshots, progress and replacement heads`, async (context) => {
    const original = db.queryLive.bind(db);
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let snapshotStarted = false;
    context.mock.method(
      db,
      'queryLive',
      async <T extends QueryResultRow>(
        sql: string,
        values: unknown[] = [],
      ): Promise<T[]> => {
        if (!sql.includes("encode(indexed_hash, 'hex')"))
          return original<T>(sql, values);
        snapshotStarted = true;
        if (route === 'agents') assert.deepEqual(values, [[1]]);
        await held;
        return queryRows<T>([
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
        ]);
      },
    );
    const socket = new WebSocket(
      route === 'agents' ? url : `${messagesUrl}?blocks=true`,
    );
    const messages = captureMessages(socket);
    const publish = (
      domain: number,
      height: string,
      hash = 'cd'.repeat(32),
      headHeight = height,
    ): void =>
      notify(
        'scraper_head',
        JSON.stringify({
          domain,
          indexedHeight: height,
          indexedHash: hash,
          headHeight,
          confirmedHeight: '90',
        }),
      );
    try {
      if (route === 'agents') {
        await waitFor(messages, 'ready');
        socket.send(
          JSON.stringify({
            type: 'subscribe',
            streams: [
              { eventType: 'blocks', domains: [1] },
              { eventType: 'delivery' },
            ],
          }),
        );
      }
      await waitUntil(() => snapshotStarted);
      // A rollback arriving during snapshot loading must win over that snapshot.
      publish(1, '99');
      assert.equal(
        messages.some(({ type }) => type === 'block'),
        false,
      );
      release();
      const block = await waitFor(messages, 'block');
      assert.deepEqual(block, {
        type: 'block',
        domain: 1,
        height: '99',
        hash: `0x${'cd'.repeat(32)}`,
        headHeight: '99',
      });
      assert(
        messages.findIndex(
          ({ type }) => type === (route === 'agents' ? 'subscribed' : 'ready'),
        ) < messages.indexOf(block),
      );
      publish(1, '99'); // Duplicate status notification, not a new head.
      publish(1, '99', 'ef'.repeat(32)); // Same-height replacement.
      await waitUntil(
        () => messages.filter(({ type }) => type === 'block').length === 2,
      );
      publish(1, '100', 'ab'.repeat(32), '103');
      await waitUntil(
        () => messages.filter(({ type }) => type === 'block').length === 3,
      );
      publish(1, '98');
      await waitUntil(
        () => messages.filter(({ type }) => type === 'block').length === 4,
      );
      assert.equal(messages.at(-1)?.height, '98');
      publish(2, '100');
      if (route === 'agents') {
        socket.send(JSON.stringify({ type: 'ping' }));
        await waitFor(messages, 'pong');
        assert.equal(
          messages.some(
            (message) => message.type === 'block' && message.domain === 2,
          ),
          false,
        );
        socket.send(
          JSON.stringify({
            type: 'subscribe',
            streams: [{ eventType: 'blocks' }],
          }),
        );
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
    } finally {
      release();
      socket.close();
      await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    }
  });
}

void it('bounds unfinished message setups per IP after disconnects', async (context) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  context.mock.method(db, 'queryLive', async () => {
    await held;
    return [];
  });
  const ip = '203.0.113.90';
  const options = { headers: { 'cf-connecting-ip': ip } };
  const sockets = [
    new WebSocket(`${messagesUrl}?blocks=true`, options),
    new WebSocket(`${messagesUrl}?blocks=true`, options),
  ];
  try {
    await waitUntil(
      async () => (await gauge(events, 'messagePendingSetups')) === 2,
    );
    const rejected = new WebSocket(`${messagesUrl}?blocks=true`, options);
    const [code, reason] = await new Promise<[number, string]>((resolve) =>
      rejected.once('close', (closeCode, closeReason) =>
        resolve([closeCode, closeReason.toString()]),
      ),
    );
    assert.equal(code, 1008);
    assert.match(reason, /Maximum setups per client reached/);

    sockets.forEach((socket) => socket.close());
    await waitUntil(() =>
      sockets.every(({ readyState }) => readyState === WebSocket.CLOSED),
    );
    assert.equal(await gauge(events, 'messagePendingSetups'), 2);
    release();
    await waitUntil(
      async () => (await gauge(events, 'messagePendingSetups')) === 0,
    );
  } finally {
    release();
    sockets.forEach((socket) => socket.terminate());
  }
});

void it('does not send block heads or query snapshots without opting in', async (context) => {
  context.mock.method(db, 'queryLive', async () => {
    throw new Error('Unexpected snapshot query');
  });
  const socket = new WebSocket(messagesUrl);
  const messages = captureMessages(socket);
  try {
    const ready = await waitFor(messages, 'ready');
    assert.deepEqual(ready.eventTypes, ['message_upsert']);
    notify(
      'scraper_head',
      JSON.stringify({
        domain: 1,
        confirmedHeight: '90',
        indexedHeight: '100',
        indexedHash: 'ab'.repeat(32),
        headHeight: '101',
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      messages.some(({ type }) => type === 'block'),
      false,
    );
  } finally {
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
});

void it('keeps agent capacity independent from Explorer capacity', async () => {
  const explorers = Array.from({ length: 8 }, (_, index) =>
    explorerSocket(`203.0.113.${index + 10}`),
  );
  const agent = new WebSocket(url);
  const explorerMessages: Record<string, unknown>[][] = explorers.map(() => []);
  const agentMessages: Record<string, unknown>[] = [];
  explorers.forEach((socket, index) =>
    socket.on('message', (data) =>
      explorerMessages[index]?.push(parseRecord(rawData(data))),
    ),
  );
  agent.on('message', (data) => agentMessages.push(parseRecord(rawData(data))));
  await Promise.all(explorerMessages.map((items) => waitFor(items, 'ready')));
  const ready = await waitFor(agentMessages, 'ready');
  assert.equal(ready.type, 'ready');
  assert.equal(ready.historicalStreaming, false);
  assert.equal(ready.streamCursorVersions, undefined);
  assert.deepEqual(await connections(events), {
    agent: 1,
    messages: 8,
    validators: 0,
  });
  assert.equal(await gauge(events, 'messageClientIps'), 8);
  assert.equal(await gauge(events, 'connectionLimit', { route: 'agent' }), 2);
  assert.equal(
    await gauge(events, 'connectionLimit', { route: 'messages' }),
    8,
  );
  explorers.forEach((socket) => socket.close());
  agent.close();
  await waitUntil(() =>
    [...explorers, agent].every(
      ({ readyState }) => readyState === WebSocket.CLOSED,
    ),
  );
});

for (const kind of ['query', 'unavailable']) {
  void it(`reports ${kind} confirmation negotiation errors before closing with 1008`, async (context) => {
    if (kind === 'unavailable')
      context.mock.method(db, 'queryLive', async () => []);
    const socket = new WebSocket(
      kind === 'query' ? `${messagesUrl}?confirmations=-1&domains=1` : url,
    );
    const messages = captureMessages(socket);
    const closed = new Promise<number>((resolve) =>
      socket.once('close', resolve),
    );
    try {
      if (kind !== 'query') {
        await waitFor(messages, 'ready');
        socket.send(
          JSON.stringify({
            type: 'subscribe',
            streams: [
              {
                eventType: 'dispatch',
                confirmations: 0,
                domains: [1],
              },
            ],
          }),
        );
      }
      const error = await waitFor(messages, 'error');
      assert.match(
        String(error.error),
        kind === 'query'
          ? /Expected confirmations/
          : /Custom confirmations unavailable/,
      );
      assert.equal(await closed, 1008);
      assert.equal(
        messages.some((message) => message.type === 'subscribed'),
        false,
      );
    } finally {
      socket.close();
    }
  });
}

for (const available of [false, true]) {
  void it(`preserves canonical live events with ${available ? 'partial' : 'no'} advisory near-head coverage`, async (context) => {
    const original = db.queryLive.bind(db);
    const reads: unknown[][] = [];
    context.mock.method(
      db,
      'queryLive',
      async <T extends QueryResultRow>(
        sql: string,
        values: unknown[] = [],
      ): Promise<T[]> => {
        if (
          sql.includes('SELECT domain, head_height') ||
          sql.includes('SELECT h.domain, h.head_height')
        )
          return queryRows<T>(
            available
              ? [
                  {
                    domain: 1,
                    confirmations: 0,
                    head_height: '10',
                    indexed_height: '10',
                    confirmed_height: '5',
                  },
                ]
              : [],
          );
        if (sql.includes('confirmation_events')) {
          reads.push(values);
          return queryRows<T>([
            {
              ...row(hookA, 1),
              block_number: '11',
              frontier_id: '2',
              frontier_height: '11',
            },
          ]);
        }
        return original<T>(sql, values);
      },
    );
    const socket = new WebSocket(url);
    const messages = captureMessages(socket);
    try {
      await waitFor(messages, 'ready');
      socket.send(
        JSON.stringify({
          type: 'subscribe',
          streams: [
            {
              eventType: 'merkle_tree_insertion',
              includeZeroConfirmations: true,
              domains: [1, 2],
            },
          ],
        }),
      );
      const ack = await waitFor(messages, 'subscribed');
      assert(Array.isArray(ack.streams));
      assert.equal(record(ack.streams[0]).includeZeroConfirmations, true);
      notify('scraper_event', notification('2'));
      const canonical = await waitFor(messages, 'event');
      assert.equal(canonical.confirmations, undefined);
      assert.equal(canonical.domain, 1);
      for (const domain of [1, 2])
        notify(
          'scraper_head',
          JSON.stringify({
            domain,
            headHeight: '11',
            indexedHeight: '11',
            previousIndexedHeight: '10',
            confirmedHeight: '5',
          }),
        );
      if (available) {
        await waitUntil(() =>
          messages.some(
            ({ type, confirmations }) =>
              type === 'event' && confirmations === 0,
          ),
        );
        assert.deepEqual(
          reads.map((values) => values[0]),
          [1],
        );
      } else {
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.deepEqual(reads, []);
      }
      assert.equal(
        messages.some(({ type }) => type === 'error'),
        false,
      );
      assert.equal(socket.readyState, WebSocket.OPEN);
    } finally {
      socket.close();
      await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    }
  });
}

void it('acknowledges all subscriptions before canonical events or custom rollbacks', async (context) => {
  const original = db.queryLive.bind(db);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let snapshots = 0;
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      if (
        sql.includes('SELECT domain, head_height') ||
        sql.includes('SELECT h.domain, h.head_height')
      ) {
        snapshots++;
        if (snapshots === 1) await held;
        return queryRows<T>(
          recordArray(values[1]).map((confirmations) => ({
            domain: 1,
            confirmations,
            head_height: '10',
            indexed_height: '10',
            confirmed_height: '5',
          })),
        );
      }
      if (sql.includes('confirmation_events')) return [];
      return original<T>(sql, values);
    },
  );
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        streams: [
          { eventType: 'merkle_tree_insertion' },
          {
            eventType: 'dispatch',
            confirmations: 0,
            domains: [1],
            includeZeroConfirmations: true,
          },
          { eventType: 'gas_payment', confirmations: 1, domains: [1] },
        ],
      }),
    );
    await waitUntil(() => snapshots === 1);
    notify(
      'scraper_head',
      JSON.stringify({
        domain: 1,
        confirmedHeight: '5',
        previousConfirmedHeight: '5',
        headHeight: '9',
        indexedHeight: '9',
        previousIndexedHeight: '10',
      }),
    );
    notify('scraper_event', notification('1'));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(
      messages.map(({ type }) => type),
      ['ready'],
    );
    release();
    await waitFor(messages, 'subscribed');
    assert.equal(snapshots, 2); // One batch plus the rollback snapshot retry.
    notify('scraper_event', notification('1'));
    await waitFor(messages, 'event');
    assert.deepEqual(
      messages.slice(0, 2).map(({ type }) => type),
      ['ready', 'subscribed'],
    );
  } finally {
    release();
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
});

void it('publishes other domains during a stalled shared scan and starts new browsers at the current head', async (t) => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let snapshots = 0;
  const scans: number[] = [];
  const id = (d: number) => '\\x' + String(d).repeat(64);
  t.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      if (
        sql.includes('FROM scraper_head') &&
        !sql.includes('live_message_facts')
      ) {
        snapshots++;
        return queryRows<T>(
          [1, 2].map((domain) => ({
            domain,
            head_height: '10',
            indexed_height: '10',
            confirmed_height: '5',
          })),
        );
      }
      if (sql.includes('confirmation_messages')) {
        const domain = Number(values[0]);
        scans.push(domain);
        if (domain === 1) await gate;
        return queryRows<T>([
          { id: '1', height: '11', source: 0, msg_id: id(domain) },
        ]);
      }
      if (sql.includes('live_message_facts'))
        return queryRows<T>(
          stringArray(values[0]).map((msg_id) => ({
            msg_id,
            origin_domain_id: msg_id === id(1) ? 1 : 2,
            destination_domain_id: 3,
            origin_block_height: '11',
            payment_buckets: null,
          })),
        );
      assert.fail(sql);
    },
  );
  const endpoint = messagesUrl + '?confirmations=0&domains=1,2';
  const first = new WebSocket(endpoint);
  const events = captureMessages(first);
  let second: WebSocket | undefined;
  const advance = (domain: number) =>
    notify(
      'scraper_head',
      JSON.stringify({
        domain,
        headHeight: '11',
        indexedHeight: '11',
        previousIndexedHeight: '10',
        confirmedHeight: '5',
      }),
    );
  try {
    await waitFor(events, 'ready');
    advance(1);
    await waitUntil(() => scans.includes(1));
    second = new WebSocket(endpoint);
    const joined = captureMessages(second);
    await waitFor(joined, 'ready');
    advance(2);
    for (const frames of [events, joined])
      assert.equal((await waitFor(frames, 'message_upsert')).domain, 2);
    release();
    await waitUntil(() =>
      events.some((f) => f.type === 'message_upsert' && f.domain === 1),
    );
    assert.deepEqual(scans, [1, 2]);
    assert.equal(snapshots, 1);
    assert.equal(joined.filter((f) => f.type === 'message_upsert').length, 1);
  } finally {
    release();
    first.terminate();
    second?.terminate();
  }
});

void it('shares equivalent Explorer enrichment and invalidates it after rollback', async (context) => {
  let queries = 0;
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(sql: string): Promise<T[]> => {
      if (
        sql.includes('SELECT domain, head_height') ||
        sql.includes('SELECT h.domain, h.head_height')
      )
        return queryRows<T>([
          {
            domain: 1,
            head_height: '9',
            indexed_height: '9',
            confirmed_height: '5',
          },
        ]);
      if (sql.includes('confirmation_messages')) return [];
      if (sql.includes('live_message_facts')) {
        queries++;
        return queryRows<T>([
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
        ]);
      }
      throw new Error(`Unexpected shared enrichment query: ${sql}`);
    },
  );
  const sockets = [
    new WebSocket(
      `${messagesUrl}?confirmations=0&domains=1,2&messageIds=0x${msgId.slice(2)}`,
    ),
    new WebSocket(
      `${messagesUrl}?confirmations=0&domains=2,1&messageIds=0x${msgId.slice(2)}`,
    ),
  ];
  const messages: Record<string, unknown>[][] = sockets.map(() => []);
  sockets.forEach((socket, i) =>
    socket.on('message', (data) =>
      messages[i].push(parseRecord(rawData(data))),
    ),
  );
  try {
    await Promise.all(messages.map((frames) => waitFor(frames, 'ready')));
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
    await Promise.all(
      messages.map((frames) => waitFor(frames, 'message_upsert')),
    );
    assert.equal(queries, 1);
    assert(
      messages.every(
        (frames) => !('payment_domain_ids' in record(frames.at(-1)?.data)),
      ),
    );
    notify(
      'scraper_head',
      JSON.stringify({
        domain: 1,
        confirmedHeight: '5',
        previousConfirmedHeight: '5',
        headHeight: '8',
        indexedHeight: '8',
        previousIndexedHeight: '9',
      }),
    );
    await waitUntil(() =>
      messages.every(
        (frames) =>
          frames.filter(({ type }) => type === 'message_upsert').length === 2,
      ),
    );
    assert.equal(queries, 2);
    messages.forEach((frames) =>
      assert.deepEqual(
        frames.map(({ type }) => type),
        ['ready', 'message_upsert', 'rollback', 'message_upsert'],
      ),
    );
  } finally {
    sockets.forEach((socket) => socket.close());
    await waitUntil(() =>
      sockets.every((socket) => socket.readyState === WebSocket.CLOSED),
    );
  }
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
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(
      sql: string,
      values: unknown[] = [],
    ): Promise<T[]> => {
      if (
        sql.includes('SELECT domain, head_height') ||
        sql.includes('SELECT h.domain, h.head_height')
      )
        return queryRows<T>([
          {
            domain: 1,
            head_height: '10',
            indexed_height: '10',
            confirmed_height: '5',
          },
        ]);
      if (sql.includes('confirmation_messages')) {
        const [height, id, through, limit] = [1, 3, 4, 5].map((i) =>
          BigInt(String(values[i])),
        );
        return queryRows<T>(
          changes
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
            })),
        );
      }
      if (sql.includes('live_message_facts')) {
        const ids = recordArray(values[0]).map(String);
        factIds += ids.length;
        return queryRows<T>(
          changes
            .filter((c) => c.height <= indexed && ids.includes(msg(c.id)))
            .map((c) => ({
              msg_id: msg(c.id),
              origin_domain_id: 1,
              destination_domain_id: 2,
              origin_block_height: String(c.height),
              origin_tx_id: '1',
              payment_buckets: null,
            })),
        );
      }
      throw new Error(`Unexpected rollback burst query: ${sql}`);
    },
  );
  const socket = new WebSocket(`${messagesUrl}?confirmations=0&domains=1`);
  const messages = captureMessages(socket);
  const upserts = () =>
    messages.filter(({ type }) => type === 'message_upsert').length;
  const head = (height: bigint, previous: bigint) => {
    indexed = height;
    notify(
      'scraper_head',
      JSON.stringify({
        domain: 1,
        confirmedHeight: '5',
        previousConfirmedHeight: '5',
        headHeight: String(height),
        indexedHeight: String(height),
        previousIndexedHeight: String(previous),
      }),
    );
  };
  try {
    await waitFor(messages, 'ready');
    for (const [height, total] of [
      [11n, 1_050],
      [12n, 2_100],
      [13n, 2_110],
    ] as const) {
      head(height, height - 1n);
      await waitUntil(() => upserts() === total, 500);
    }
    factIds = 0;
    head(12n, 13n);
    await waitFor(messages, 'rollback');
    await waitUntil(() => factIds === 10, 500);
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(upserts(), 2_110);
    assert.equal(socket.readyState, WebSocket.OPEN);
  } finally {
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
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
    context.mock.method(
      db,
      'queryLive',
      async <T extends QueryResultRow>(
        sql: string,
        values: unknown[] = [],
      ): Promise<T[]> => {
        if (sql.startsWith('SELECT id FROM domain'))
          return queryRows<T>([{ id: 1 }]);
        if (
          sql.includes('SELECT domain, head_height') ||
          sql.includes('SELECT h.domain, h.head_height')
        )
          return queryRows<T>(
            (sql.includes('LEFT JOIN LATERAL')
              ? recordArray(values[1])
              : [undefined]
            ).map((confirmations) => ({
              domain: 1,
              confirmations,
              head_height: '11',
              indexed_height: '9',
              confirmed_height: '5',
            })),
          );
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
            return queryRows<T>([
              { height: '10', source: 0, id: '1', msg_id: messageId },
            ]);
          if (
            eventType === 'merkle_tree_insertion' ||
            eventType === 'validators'
          )
            return queryRows<T>([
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
            ]);
          const projected: Record<string, unknown> = {
            ...data,
            frontier_id: '1',
            frontier_height: '10',
          };
          if (eventType === 'delivery' || eventType === 'gas_payment')
            delete projected.block_number;
          return queryRows<T>([projected]);
        }
        if (sql.includes('live_message_facts'))
          return queryRows<T>([
            {
              msg_id: messageId,
              origin_block_height: '10',
              payment_buckets: null,
              origin_domain_id: 1,
              destination_domain_id: 2,
            },
          ]);
        throw new Error(`Unexpected custom stream query: ${sql}`);
      },
    );
    const socket = new WebSocket(
      eventType === 'messages'
        ? `${messagesUrl}?confirmations=2&domains=1,2`
        : eventType === 'validators'
          ? `${validatorsUrl}?domain=1&confirmations=2`
          : url,
    );
    const messages = captureMessages(socket);
    const advance = (
      headHeight: string,
      indexedHeight: string,
      previousIndexedHeight: string,
    ) =>
      notify(
        'scraper_head',
        JSON.stringify({
          domain: 1,
          confirmedHeight: '5',
          previousConfirmedHeight: '5',
          headHeight,
          indexedHeight,
          previousIndexedHeight,
        }),
      );
    try {
      const ready = await waitFor(messages, 'ready');
      if (eventType === 'messages') {
        assert.deepEqual(ready.customDomains, [1]);
        assert.deepEqual(ready.canonicalDomains, [2]);
      }
      if (hasAdvisory) {
        socket.send(
          JSON.stringify({
            type: 'subscribe',
            ...(byDomain ? { confirmationsByDomain: { 1: 2 } } : {}),
            streams: [
              {
                eventType,
                confirmations: byDomain ? 100 : 2,
                domains: [1],
                includeZeroConfirmations: true,
              },
            ],
          }),
        );
        const ack = await waitFor(messages, 'subscribed');
        assert(Array.isArray(ack.streams));
        assert.equal(record(ack.streams[0]).includeZeroConfirmations, true);
      }
      advance('11', '10', '9');
      if (hasAdvisory) {
        const zero = await waitFor(messages, 'event');
        assert.equal(zero.confirmations, 0);
        assert.equal(zero.height, '10');
        await waitUntil(() => completions.length === 1);
        completions.shift()?.();
        messages.length = 0;
        targets.length = 0;
      } else {
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.equal(completions.length, 0, 'height 10 needs head 12');
      }
      advance('12', '10', '10');
      advance('13', '10', '10');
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
      advance('11', '9', '10');
      // Every shared feed preserves event/rollback order in a per-socket FIFO.
      completions.shift()?.();
      const rollback = await waitFor(messages, 'rollback');
      assert.equal(rollback.fromHeight, '10');
      assert.equal(rollback.toHeight, '9');
      if (hasAdvisory) {
        await waitUntil(
          () => messages.filter(({ type }) => type === 'rollback').length === 2,
        );
        assert.deepEqual(
          messages
            .filter(({ type }) => type === 'rollback')
            .map(({ confirmations }) => confirmations)
            .sort(),
          [0, 2],
        );
      }
      replacement = true;
      advance('12', '10', '9');
      completions.shift()?.();
      await waitUntil(() =>
        messages.some(
          (m) =>
            m.data &&
            (record(m.data).msg_id ?? record(m.data).message_id) ===
              `\\x${'02'.repeat(32)}`,
        ),
      );
      if (hasAdvisory) {
        await waitUntil(() => completions.length > 0);
        completions.shift()?.();
        await waitUntil(
          () =>
            messages.filter(
              (message) =>
                message.data &&
                (record(message.data).msg_id ??
                  record(message.data).message_id) === `\\x${'02'.repeat(32)}`,
            ).length === 2,
        );
      }
      if (eventType === 'merkle_tree_insertion' || eventType === 'validators')
        assert.equal(messages.at(-1)?.blockHash, `\\x${'09'.repeat(32)}`);
      assert.equal(socket.readyState, WebSocket.OPEN);
    } finally {
      socket.close();
      for (const complete of completions.splice(0)) complete();
      await waitUntil(() => socket.readyState === WebSocket.CLOSED);
      for (const complete of completions.splice(0)) complete();
    }
  });
}

for (const supported of [true, false]) {
  void it(`keeps canonical Explorer updates in a ${supported ? 'mixed' : 'canonical-only'} confirmation subscription`, async (context) => {
    const queries: unknown[][] = [];
    context.mock.method(
      db,
      'queryLive',
      async <T extends QueryResultRow>(
        sql: string,
        values: unknown[] = [],
      ): Promise<T[]> => {
        if (
          sql.includes('SELECT domain, head_height') ||
          sql.includes('SELECT h.domain, h.head_height')
        )
          return queryRows<T>(
            supported
              ? [
                  {
                    domain: 1,
                    head_height: '11',
                    indexed_height: '9',
                    confirmed_height: '5',
                  },
                ]
              : [],
          );
        if (sql.includes('live_message_facts')) {
          queries.push(values);
          return queryRows<T>([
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
          ]);
        }
        throw new Error(`Unexpected mixed subscription query: ${sql}`);
      },
    );
    const socket = new WebSocket(`${messagesUrl}?confirmations=2&domains=1,2`);
    const messages = captureMessages(socket);
    try {
      const ready = await waitFor(messages, 'ready');
      assert.deepEqual(ready.customDomains, supported ? [1] : []);
      assert.deepEqual(ready.canonicalDomains, supported ? [2] : [1, 2]);
      notify(
        'scraper_explorer_event',
        JSON.stringify({ messageId: msgId.slice(2) }),
      );
      const upsert = await waitFor(messages, 'message_upsert');
      assert.equal(record(upsert.data).msg_id, msgId);
      assert.equal(record(upsert.data).is_delivered, true);
      assert.deepEqual(queries, [[[msgId]]]);
      assert.equal(
        messages.filter((m) => m.type === 'message_upsert').length,
        1,
      );
      assert.equal(socket.readyState, WebSocket.OPEN);
    } finally {
      socket.close();
      await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    }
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
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  const excluded = new WebSocket(url);
  const excludedMessages = captureMessages(excluded);

  try {
    await waitFor(excludedMessages, 'ready');
    excluded.send(
      JSON.stringify({
        type: 'subscribe',
        streams: Object.keys(ids).map((eventType) => ({
          eventType,
          domains: [1],
        })),
      }),
    );
    await waitFor(excludedMessages, 'subscribed');
    await waitFor(messages, 'ready');
    socket.send(
      JSON.stringify({
        streams: Object.keys(ids).map((eventType) => ({
          domains: [unsignedDomain],
          eventType,
        })),
        type: 'subscribe',
      }),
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
      notify(
        'scraper_event',
        JSON.stringify({ domain: signedDomain, eventType, id }),
      );
      await waitUntil(
        () =>
          messages.filter(({ type }) => type === 'event').length === index + 1,
      );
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
    excluded.send(JSON.stringify({ type: 'ping' }));
    await waitFor(excludedMessages, 'pong');
    assert(!excludedMessages.some(({ type }) => type === 'event'));
  } finally {
    deliveryRows.delete(ids.delivery);
    dispatchRows.delete(ids.dispatch);
    gasPaymentRows.delete(ids.gas_payment);
    rows.delete(ids.merkle_tree_insertion);
    socket.close();
    excluded.close();
    await waitUntil(() =>
      [socket, excluded].every(
        ({ readyState }) => readyState === WebSocket.CLOSED,
      ),
    );
  }
});

void it('accepts fleet-sized agent subscriptions without raising the Explorer payload limit', async () => {
  const { EventWebSocketServer } = await import('./event-websocket.js');
  const payloadHttp = createServer();
  const payloadEvents = new EventWebSocketServer(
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
  await new Promise<void>((resolve) =>
    payloadHttp.listen(0, '127.0.0.1', resolve),
  );
  const address = payloadHttp.address();
  assert(address && typeof address !== 'string');
  await payloadEvents.start(payloadHttp);

  const payloadUrl = `ws://127.0.0.1:${address.port}`;
  const agent = new WebSocket(`${payloadUrl}/agents`);
  const agentMessages = captureMessages(agent);
  const explorer = new WebSocket(`${payloadUrl}/messages`, {
    headers: { 'cf-connecting-ip': '203.0.113.100' },
  });
  const explorerMessages: Record<string, unknown>[] = [];
  explorer.on('message', (data) =>
    explorerMessages.push(parseRecord(rawData(data))),
  );

  try {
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
    const code = await new Promise<number>((resolve) =>
      explorer.once('close', resolve),
    );
    assert.equal(code, 1009);

    const agentClosed = new Promise<number>((resolve) =>
      agent.once('close', resolve),
    );
    agent.send('x'.repeat(65_537));
    assert.equal(await agentClosed, 1009);
  } finally {
    agent.close();
    explorer.close();
    await waitUntil(() =>
      [agent, explorer].every(
        ({ readyState }) => readyState === WebSocket.CLOSED,
      ),
    );
    await payloadEvents.stop();
    await new Promise<void>((resolve, reject) =>
      payloadHttp.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

void it('requires the Cloudflare client IP in production', async () => {
  const nodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    await upgradeRejected(`${validatorsUrl}?domain=1`, 403);
    for (const publicUrl of [messagesUrl]) {
      const socket = new WebSocket(publicUrl);
      const [code, reason] = await new Promise<[number, string]>((resolve) =>
        socket.once('close', (code, reason) =>
          resolve([code, reason.toString()]),
        ),
      );
      assert.equal(code, 1008);
      assert.match(reason, /Missing or invalid client IP/);
    }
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
  const sockets = Array.from({ length: 5 }, () => explorerSocket(ip));
  const messages: Record<string, unknown>[][] = sockets.map(() => []);
  sockets.forEach((socket, index) =>
    socket.on('message', (data) =>
      messages[index]?.push(parseRecord(rawData(data))),
    ),
  );
  await Promise.all(messages.map((items) => waitFor(items, 'ready')));

  const rejected = explorerSocket(ip);
  const [code, reason] = await new Promise<[number, string]>((resolve) =>
    rejected.once('close', (code, reason) =>
      resolve([code, reason.toString()]),
    ),
  );
  assert.equal(code, 1008);
  assert.equal(injected, true);
  assert.match(reason, /Maximum connections per client reached/);

  const closed = new Promise<void>((resolve) =>
    sockets[0]?.once('close', () => resolve()),
  );
  sockets[0]?.close();
  await closed;

  const replacement = explorerSocket(ip);
  const replacementMessages: Record<string, unknown>[] = [];
  replacement.on('message', (data) =>
    replacementMessages.push(parseRecord(rawData(data))),
  );
  await waitFor(replacementMessages, 'ready');

  const otherIp = explorerSocket('203.0.113.2');
  const otherIpMessages: Record<string, unknown>[] = [];
  otherIp.on('message', (data) =>
    otherIpMessages.push(parseRecord(rawData(data))),
  );
  await waitFor(otherIpMessages, 'ready');

  [...sockets.slice(1), replacement, otherIp].forEach((socket) =>
    socket.close(),
  );
  await waitUntil(() =>
    [...sockets.slice(1), replacement, otherIp].every(
      ({ readyState }) => readyState === WebSocket.CLOSED,
    ),
  );
});

void it('rejects application messages on the server-only Explorer stream', async () => {
  const socket = explorerSocket('203.0.113.91');
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    const closed = new Promise<number>((resolve) =>
      socket.once('close', resolve),
    );
    socket.send('{"unexpected":true}');
    assert.equal(await closed, 1008);
    assert.match(
      String((await waitFor(messages, 'error')).error),
      /unsupported/,
    );
  } finally {
    socket.terminate();
  }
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
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    socket.send(
      JSON.stringify({
        streams: fixtures.map(({ eventType }) => ({
          domains: [domain],
          eventType,
        })),
        type: 'subscribe',
      }),
    );
    await waitFor(messages, 'subscribed');
    for (const fixture of fixtures)
      fixture.source.set(fixture.id, fixture.event);
    notify(
      'scraper_head',
      JSON.stringify({
        domain,
        previousConfirmedHeight: '9',
        confirmedHeight: '10',
      }),
    );
    const events = () => messages.filter((message) => message.type === 'event');
    await waitUntil(() => events().length >= fixtures.length);
    assert.deepEqual(
      events()
        .map((message) => message.eventType)
        .sort(),
      fixtures.map(({ eventType }) => eventType).sort(),
    );
    for (const message of events()) {
      assert.equal(message.domain, domain);
      assert(!('frontier_id' in record(message.data)));
      assert(!('frontier_height' in record(message.data)));
    }
    assert.equal(socket.readyState, WebSocket.OPEN);
  } finally {
    for (const fixture of fixtures) fixture.source.delete(fixture.id);
    socket.close();
    await new Promise<void>((resolve) => socket.once('close', resolve));
  }
});

void it('retries a frontier until its rows can be loaded', async () => {
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    socket.send(
      JSON.stringify({
        streams: [{ domains: [1], eventType: 'merkle_tree_insertion' }],
        type: 'subscribe',
      }),
    );
    await waitFor(messages, 'subscribed');
    rows.set('51', { ...row(hookA, 51), block_number: '11' });
    headQueryError = new Error('temporary frontier read failure');
    notify(
      'scraper_head',
      JSON.stringify({
        confirmedHeight: '11',
        domain: 1,
        previousConfirmedHeight: '10',
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert(!eventSequences(messages).includes('51'));
    headQueryError = undefined;
    // The retry fires LISTENER_RETRY_MS after the failure; leave slack for slow runners.
    await waitUntil(() => eventSequences(messages).includes('51'), 500);
  } finally {
    headQueryError = undefined;
    rows.delete('51');
    socket.close();
    await new Promise<void>((resolve) => socket.once('close', resolve));
  }
});

void it('keeps one failing frontier from blocking another domain', async () => {
  const socket = new WebSocket(url);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    socket.send(
      JSON.stringify({
        streams: [
          {
            domains: [1, 2],
            eventType: 'merkle_tree_insertion',
          },
        ],
        type: 'subscribe',
      }),
    );
    await waitFor(messages, 'subscribed');
    rows.set('52', {
      ...row(hookA, 52),
      block_number: '12',
      domain: 2,
    });
    headQueryError = new Error('domain 1 unavailable');
    headQueryErrorDomain = 1;
    for (const domain of [1, 2]) {
      notify(
        'scraper_head',
        JSON.stringify({
          confirmedHeight: '12',
          domain,
          previousConfirmedHeight: '11',
        }),
      );
    }
    await waitUntil(() => eventSequences(messages).includes('52'));
  } finally {
    headQueryError = undefined;
    headQueryErrorDomain = undefined;
    rows.delete('52');
    socket.close();
    await new Promise<void>((resolve) => socket.once('close', resolve));
  }
});

void it('disconnects only subscribers of a persistently failing domain', async () => {
  const sockets = [new WebSocket(url), new WebSocket(url)];
  const received = sockets.map((socket, index) => {
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data) => {
      const message = parseRecord(rawData(data));
      messages.push(message);
      if (message.type === 'ready') {
        socket.send(
          JSON.stringify({
            streams: [
              {
                domains: [index + 1],
                eventType: 'merkle_tree_insertion',
              },
            ],
            type: 'subscribe',
          }),
        );
      }
    });
    return messages;
  });
  try {
    await Promise.all(
      received.map((messages) => waitFor(messages, 'subscribed')),
    );
    headQueryError = new Error('domain 1 unavailable');
    headQueryErrorDomain = 1;
    const closed = new Promise<number>((resolve) =>
      sockets[0].once('close', resolve),
    );
    notify(
      'scraper_head',
      JSON.stringify({
        confirmedHeight: '12',
        domain: 1,
        previousConfirmedHeight: '11',
      }),
    );
    assert.equal(
      await Promise.race([
        closed,
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error('Timed out waiting for close')),
            5_000,
          ),
        ),
      ]),
      1013,
    );
    assert.equal(sockets[1].readyState, WebSocket.OPEN);
  } finally {
    headQueryError = undefined;
    headQueryErrorDomain = undefined;
    for (const socket of sockets) socket.terminate();
    await waitUntil(
      async () =>
        (await gauge(events, 'connections', { route: 'agent' })) === 0,
    );
  }
});

void it('drains Explorer ids from a frontier range larger than the queue cap', async () => {
  const explorer = new WebSocket(messagesUrl);
  const explorerMessages: Record<string, unknown>[] = [];
  explorer.on('message', (data) =>
    explorerMessages.push(parseRecord(rawData(data))),
  );
  const count = 12_000;
  const ids = Array.from({ length: count }, (_, index) =>
    String(100_000 + index),
  );
  const batchesBefore = explorerBatchSizes.length;
  const overflows = async () =>
    (await websocketNotificationQueueOverflows.get()).values
      .filter(({ labels }) => labels.route === 'messages')
      .reduce((total, { value }) => total + value, 0);
  const overflowsBefore = await overflows();
  // Isolate the notification queue from per-socket outbound limits.
  omitExplorerRows = true;
  try {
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
    notify(
      'scraper_head',
      JSON.stringify({
        confirmedHeight: '31',
        domain: 1,
        previousConfirmedHeight: '30',
      }),
    );
    await waitUntil(
      () =>
        explorerBatchSizes
          .slice(batchesBefore)
          .reduce((total, size) => total + size, 0) >= count ||
        explorer.readyState !== WebSocket.OPEN,
      3_000,
    );
    assert.equal(explorer.readyState, WebSocket.OPEN);
    assert.equal(
      explorerBatchSizes
        .slice(batchesBefore)
        .reduce((total, size) => total + size, 0),
      count,
    );
    assert.equal(await overflows(), overflowsBefore);
  } finally {
    omitExplorerRows = false;
    ids.forEach((id) => deliveryRows.delete(id));
    explorer.close();
    await waitUntil(() => explorer.readyState === WebSocket.CLOSED);
  }
});

void it('keeps Explorer connected after an agent-only frontier fails', async () => {
  const explorer = new WebSocket(messagesUrl);
  const explorerMessages: Record<string, unknown>[] = [];
  const agentMessages: Record<string, unknown>[] = [];
  explorer.on('message', (data) =>
    explorerMessages.push(parseRecord(rawData(data))),
  );
  const agent = liveAgent(agentMessages);
  try {
    await Promise.all([
      waitFor(explorerMessages, 'ready'),
      waitFor(agentMessages, 'subscribed'),
    ]);
    headQueryError = new Error('Merkle frontier unavailable');
    headQueryErrorDomain = 1;
    headQueryErrorEventType = 'merkle_tree_insertion';
    const agentClosed = new Promise<number>((resolve) =>
      agent.once('close', resolve),
    );
    notify(
      'scraper_head',
      JSON.stringify({
        confirmedHeight: '12',
        domain: 1,
        previousConfirmedHeight: '11',
      }),
    );
    assert.equal(await agentClosed, 1013);
    assert.equal(explorer.readyState, WebSocket.OPEN);

    headQueryError = undefined;
    headQueryErrorDomain = undefined;
    headQueryErrorEventType = undefined;
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
    await waitFor(explorerMessages, 'message_upsert');
  } finally {
    headQueryError = undefined;
    headQueryErrorDomain = undefined;
    headQueryErrorEventType = undefined;
    agent.terminate();
    explorer.close();
    await waitUntil(() =>
      [agent, explorer].every(
        ({ readyState }) => readyState === WebSocket.CLOSED,
      ),
    );
  }
});

void it('accepts a live gas payment subscription', async () => {
  const socket = new WebSocket(url);
  const messages: Record<string, unknown>[] = [];
  socket.on('message', (data) => {
    const message = parseRecord(rawData(data));
    messages.push(message);
    if (message.type === 'ready') {
      socket.send(
        JSON.stringify({
          streams: [{ domains: [1], eventType: 'gas_payment' }],
          type: 'subscribe',
        }),
      );
    }
  });

  const subscribed = await waitFor(messages, 'subscribed');
  assert.deepEqual(subscribed.streams, [
    { domains: [1], eventType: 'gas_payment' },
  ]);
  socket.close();
  await new Promise<void>((resolve) => socket.once('close', resolve));
});

void it('filters Explorer message IDs before enrichment and keeps empty filters quiet', async () => {
  const selected = new WebSocket(
    `${messagesUrl}?messageIds=0x${msgId.slice(2)}`,
  );
  const empty = new WebSocket(`${messagesUrl}?messageIds=`);
  const frames = captureMessages(selected);
  const emptyFrames = captureMessages(empty);
  try {
    const ready = await waitFor(frames, 'ready');
    await waitFor(emptyFrames, 'ready');
    assert.deepEqual(ready.messageIds, [msgId]);
    const reads = explorerQueryCount;
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: 'ff'.repeat(32) }),
    );
    // A wanted notification flushes the worker, proving the unrelated ID was not enriched.
    const beforeBatches = explorerBatchSizes.length;
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
    await waitFor(frames, 'message_upsert');
    assert.equal(explorerQueryCount, reads + 1);
    assert.deepEqual(explorerBatchSizes.slice(beforeBatches), [1]);
    assert.equal(
      emptyFrames.some((frame) => frame.type === 'message_upsert'),
      false,
    );
    assert.equal(record(frames.at(-1)?.data).msg_id, msgId);
  } finally {
    selected.close();
    empty.close();
    await Promise.all(
      [selected, empty].map(
        (socket) =>
          new Promise<void>((resolve) => socket.once('close', () => resolve())),
      ),
    );
  }
});

void it('emits normalized message upserts to Explorer', async () => {
  const socket = new WebSocket(messagesUrl);
  const messages = captureMessages(socket);
  await waitFor(messages, 'ready');
  notify(
    'scraper_explorer_event',
    JSON.stringify({ messageId: msgId.slice(2) }),
  );
  const event = await waitFor(messages, 'message_upsert');
  assert.match(explorerQuery, /"send_occurred_at" IS NOT NULL/);
  assert.equal(explorerQuery.includes('is_provisional'), false);
  assert.deepEqual(event.data, {
    id: '42',
    is_delivered: false,
    msg_body: msgBody,
    msg_id: msgId,
    origin_domain_id: 1,
  });
  socket.close();
  await new Promise<void>((resolve) => socket.once('close', () => resolve()));
});

void it('keeps agent delivery independent from a blocked Explorer query', async () => {
  let releaseExplorerQuery: (() => void) | undefined;
  explorerQueryGate = new Promise<void>((resolve) => {
    releaseExplorerQuery = resolve;
  });
  const explorer = new WebSocket(messagesUrl);
  const agent = new WebSocket(url);
  const explorerMessages: Record<string, unknown>[] = [];
  const agentMessages: Record<string, unknown>[] = [];
  explorer.on('message', (data) =>
    explorerMessages.push(parseRecord(rawData(data))),
  );
  agent.on('message', (data) => {
    const message = parseRecord(rawData(data));
    agentMessages.push(message);
    if (message.type === 'ready') {
      agent.send(
        JSON.stringify({
          streams: [{ eventType: 'merkle_tree_insertion' }],
          type: 'subscribe',
        }),
      );
    }
  });
  try {
    await Promise.all([
      waitFor(explorerMessages, 'ready'),
      waitFor(agentMessages, 'subscribed'),
    ]);
    const queriesBefore = explorerQueryCount;
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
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
    notify(
      'scraper_head',
      JSON.stringify({
        confirmedHeight: '5',
        domain: 1,
        previousConfirmedHeight: '4',
      }),
    );
    const event = await waitFor(agentMessages, 'event');
    assert.equal(record(event.data).leaf_index, 5);
    assert.equal(
      explorerMessages.some(({ type }) => type === 'message_upsert'),
      false,
    );

    releaseExplorerQuery();
    await waitFor(explorerMessages, 'message_upsert');
  } finally {
    releaseExplorerQuery?.();
    explorerQueryGate = undefined;
    deliveryRows.delete('9005');
    rows.delete('5');
    explorer.close();
    agent.close();
    await waitUntil(() =>
      [explorer, agent].every(
        ({ readyState }) => readyState === WebSocket.CLOSED,
      ),
    );
  }
});

void it('keeps agents connected when an Explorer query fails', async () => {
  const explorer = new WebSocket(messagesUrl);
  const explorerMessages: Record<string, unknown>[] = [];
  const agentMessages: Record<string, unknown>[] = [];
  explorer.on('message', (data) =>
    explorerMessages.push(parseRecord(rawData(data))),
  );
  const agent = liveAgent(agentMessages);
  try {
    await Promise.all([
      waitFor(explorerMessages, 'ready'),
      waitFor(agentMessages, 'subscribed'),
    ]);
    explorerQueryError = new Error('Explorer query failed');
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
    await new Promise<void>((resolve) =>
      explorer.once('close', () => resolve()),
    );
    explorerQueryError = undefined;

    rows.set('6', row(hookA, 6));
    notify('scraper_event', notification('6'));
    const event = await waitFor(agentMessages, 'event');
    assert.equal(record(event.data).leaf_index, 6);
    assert.equal(agent.readyState, WebSocket.OPEN);
  } finally {
    explorerQueryError = undefined;
    explorer.close();
    agent.close();
    await waitUntil(() =>
      [explorer, agent].every(
        ({ readyState }) => readyState === WebSocket.CLOSED,
      ),
    );
  }
});

void it('keeps unrelated message domains and block-only browsers connected after a domain failure', async () => {
  const sockets = [
    new WebSocket(`${messagesUrl}?confirmations=0&domains=1`),
    new WebSocket(`${messagesUrl}?confirmations=0&domains=2`),
    new WebSocket(`${messagesUrl}?blocks=true&messageIds=`),
  ];
  const messages = sockets.map(captureMessages);
  try {
    await Promise.all(messages.map((frames) => waitFor(frames, 'ready')));
    headQueryError = new Error('domain unavailable');
    headQueryErrorDomain = 1;
    headQueryErrorEventType = 'delivery';
    notify(
      'scraper_head',
      JSON.stringify({
        domain: 1,
        previousConfirmedHeight: '10',
        confirmedHeight: '11',
      }),
    );
    await waitUntil(() => sockets[0].readyState === WebSocket.CLOSED, 5000);
    assert.equal(sockets[1].readyState, WebSocket.OPEN);
    assert.equal(sockets[2].readyState, WebSocket.OPEN);
  } finally {
    headQueryError = undefined;
    headQueryErrorDomain = undefined;
    headQueryErrorEventType = undefined;
    sockets.forEach((socket) => socket.terminate());
  }
});

void it('keeps Explorer connected when an agent query fails', async () => {
  const explorer = new WebSocket(messagesUrl);
  const explorerMessages: Record<string, unknown>[] = [];
  const agentMessages: Record<string, unknown>[] = [];
  explorer.on('message', (data) =>
    explorerMessages.push(parseRecord(rawData(data))),
  );
  const agent = liveAgent(agentMessages);
  try {
    await Promise.all([
      waitFor(explorerMessages, 'ready'),
      waitFor(agentMessages, 'subscribed'),
    ]);
    notificationQueryError = new Error('Agent query failed');
    rows.set('7', row(hookA, 7));
    notify('scraper_event', notification('7'));
    await new Promise<void>((resolve) => agent.once('close', () => resolve()));
    notificationQueryError = undefined;

    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
    await waitFor(explorerMessages, 'message_upsert');
    assert.equal(explorer.readyState, WebSocket.OPEN);
  } finally {
    notificationQueryError = undefined;
    agent.close();
    explorer.close();
    await waitUntil(() =>
      [agent, explorer].every(
        ({ readyState }) => readyState === WebSocket.CLOSED,
      ),
    );
  }
});

void it('bounds Explorer notifications without closing agents', async () => {
  const failures = async () =>
    (await websocketSendFailures.get()).values.find(
      ({ labels }) => labels.reason === 'notification_queue_limit',
    )?.value ?? 0;
  const failuresBefore = await failures();
  const explorer = new WebSocket(messagesUrl);
  const explorerMessages: Record<string, unknown>[] = [];
  const agentMessages: Record<string, unknown>[] = [];
  explorer.on('message', (data) =>
    explorerMessages.push(parseRecord(rawData(data))),
  );
  const agent = liveAgent(agentMessages);
  try {
    await Promise.all([
      waitFor(explorerMessages, 'ready'),
      waitFor(agentMessages, 'subscribed'),
    ]);
    for (let index = 0; index <= 10_000; index++) {
      notify(
        'scraper_explorer_event',
        JSON.stringify({
          messageId: index.toString(16).padStart(64, '0'),
        }),
      );
    }
    await waitUntil(() => explorer.readyState === WebSocket.CLOSED);
    assert.equal(agent.readyState, WebSocket.OPEN);
    assert.equal(
      await gauge(events, 'notificationQueue', { route: 'messages' }),
      0,
    );
    assert.equal(await failures(), failuresBefore + 1);
  } finally {
    agent.close();
    if (explorer.readyState !== WebSocket.CLOSED) explorer.close();
    await waitUntil(() =>
      [explorer, agent].every(
        ({ readyState }) => readyState === WebSocket.CLOSED,
      ),
    );
  }
});

void it('bounds agent notifications without closing Explorer', async () => {
  const explorer = new WebSocket(messagesUrl);
  const explorerMessages: Record<string, unknown>[] = [];
  const agentMessages: Record<string, unknown>[] = [];
  explorer.on('message', (data) =>
    explorerMessages.push(parseRecord(rawData(data))),
  );
  const agent = liveAgent(agentMessages);
  try {
    await Promise.all([
      waitFor(explorerMessages, 'ready'),
      waitFor(agentMessages, 'subscribed'),
    ]);
    for (let index = 0; index <= 10_000; index++)
      notify('scraper_event', notification((index + 20_000).toString()));

    await waitUntil(() => agent.readyState === WebSocket.CLOSED);
    assert.equal(explorer.readyState, WebSocket.OPEN);
    assert.equal(
      await gauge(events, 'notificationQueue', { route: 'agent' }),
      0,
    );
    assert.match(
      await metricsRegistry.metrics(),
      /websocket_notification_queue_overflows_total\{route="agent"\} 1/,
    );
  } finally {
    explorer.close();
    if (agent.readyState !== WebSocket.CLOSED) agent.close();
    await waitUntil(() =>
      [explorer, agent].every(
        ({ readyState }) => readyState === WebSocket.CLOSED,
      ),
    );
  }
});

void it('keeps fast Explorer clients independent from a stalled client', async (context) => {
  const completions = delayFirstExplorerSocket(context);
  const sockets = [new WebSocket(messagesUrl), new WebSocket(messagesUrl)];
  const messages: Record<string, unknown>[][] = sockets.map(() => []);
  sockets.forEach((socket, index) =>
    socket.on('message', (data) =>
      messages[index]?.push(parseRecord(rawData(data))),
    ),
  );
  try {
    await Promise.all(messages.map((items) => waitFor(items, 'ready')));
    for (const byte of ['02', '03']) {
      notify(
        'scraper_explorer_event',
        JSON.stringify({ messageId: byte.repeat(32) }),
      );
      if (byte === '02') {
        await waitUntil(
          () =>
            messages.every(
              (items) =>
                items.filter(({ type }) => type === 'message_upsert').length ===
                1,
            ) && completions.length === 1,
        );
      }
    }
    await waitUntil(() =>
      messages.some(
        (items) =>
          items.filter(({ type }) => type === 'message_upsert').length === 2,
      ),
    );
    assert.deepEqual(
      messages
        .map(
          (items) =>
            items.filter(({ type }) => type === 'message_upsert').length,
        )
        .sort(),
      [1, 2],
    );

    completions.shift()?.();
    await waitUntil(() =>
      messages.every(
        (items) =>
          items.filter(({ type }) => type === 'message_upsert').length === 2,
      ),
    );
  } finally {
    for (const complete of completions.splice(0)) complete();
    sockets.forEach((socket) => socket.close());
    await waitUntil(() =>
      sockets.every(({ readyState }) => readyState === WebSocket.CLOSED),
    );
  }
});

void it('paces a full Explorer notification batch one send at a time', async (context) => {
  const completions = delayServerSendCompletions(context);
  const socket = new WebSocket(messagesUrl);
  const messages = captureMessages(socket);
  try {
    await waitFor(messages, 'ready');
    const batchesBefore = explorerBatchSizes.length;
    const messageIds = Array.from(
      { length: 1_000 },
      (_, index) => `\\x${index.toString(16).padStart(64, '0')}`,
    );
    for (const messageId of messageIds) {
      notify(
        'scraper_explorer_event',
        JSON.stringify({ messageId: messageId.slice(2) }),
      );
    }
    await waitUntil(() => completions.length === 1);
    await waitUntil(() =>
      messages.some(({ type }) => type === 'message_upsert'),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(
      messages.filter(({ type }) => type === 'message_upsert').length,
      1,
    );
    for (let sent = 1; sent <= messageIds.length; sent++) {
      assert.equal(completions.length, 1);
      completions.shift()?.();
      if (sent < messageIds.length) {
        await waitUntilImmediate(() => completions.length === 1);
      }
    }
    await waitUntil(
      async () =>
        messages.filter(({ type }) => type === 'message_upsert').length ===
          messageIds.length &&
        (await gauge(events, 'explorerPendingMessages')) === 0,
    );
    const upserts = messages.filter(({ type }) => type === 'message_upsert');
    assert.deepEqual(
      upserts.map(({ data }) => record(data).msg_id),
      messageIds,
    );
    assert.equal(await gauge(events, 'explorerPendingBytes'), 0);
    assert.equal(await gauge(events, 'outboundPendingBytes'), 0);
    assert.equal(socket.readyState, WebSocket.OPEN);
    const batchSizes = explorerBatchSizes.slice(batchesBefore);
    assert.equal(
      batchSizes.reduce((total, size) => total + size, 0),
      1_000,
    );
    assert(batchSizes.every((size) => size <= 100));
  } finally {
    for (const complete of completions.splice(0)) complete();
    socket.close();
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
  }
});

void it('sheds only an Explorer client that exceeds its queue limit', async (context) => {
  const slow = new WebSocket(messagesUrl);
  const slowMessages = captureMessages(slow);
  await waitFor(slowMessages, 'ready');
  const fast = new WebSocket(messagesUrl);
  const fastMessages = captureMessages(fast);
  await waitFor(fastMessages, 'ready');
  const completions = delayFirstExplorerSocket(context);

  try {
    for (let batch = 0; batch < 21; batch++) {
      for (let index = 0; index < 100; index++) {
        const messageId = (batch * 100 + index + 10_000)
          .toString(16)
          .padStart(64, '0');
        notify('scraper_explorer_event', JSON.stringify({ messageId }));
      }
      const expected = Math.min((batch + 1) * 100, 2_000);
      await waitUntil(
        () =>
          fastMessages.filter(({ type }) => type === 'message_upsert').length >=
          expected,
      );
    }

    await waitUntil(() => slow.readyState === WebSocket.CLOSED);
    assert.equal(fast.readyState, WebSocket.OPEN);
    assert.equal(await gauge(events, 'connections', { route: 'messages' }), 1);
    assert.equal(await gauge(events, 'explorerPendingMessages'), 0);
    assert.equal(await gauge(events, 'explorerPendingBytes'), 0);
    assert.match(
      await metricsRegistry.metrics(),
      /websocket_send_failures_total\{reason="queue_limit"\} 1/,
    );
  } finally {
    for (const complete of completions.splice(0)) complete();
    fast.close();
    if (slow.readyState !== WebSocket.CLOSED) slow.close();
    await waitUntil(() =>
      [slow, fast].every(({ readyState }) => readyState === WebSocket.CLOSED),
    );
  }
});

void it('releases a peer-closed Explorer queue immediately', async (context) => {
  const socket = new WebSocket(messagesUrl);
  const messages = captureMessages(socket);
  await waitFor(messages, 'ready');
  const completions = delayServerSendCompletions(context);
  for (const byte of ['04', '05']) {
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: byte.repeat(32) }),
    );
  }
  await waitUntil(
    async () =>
      completions.length === 1 &&
      (await gauge(events, 'explorerPendingMessages')) === 1,
  );
  socket.close();
  await waitUntil(
    async () =>
      socket.readyState === WebSocket.CLOSED &&
      (await gauge(events, 'connections', { route: 'messages' })) === 0,
  );
  assert.equal(await gauge(events, 'explorerPendingMessages'), 0);
  assert.equal(await gauge(events, 'explorerPendingBytes'), 0);
  for (const complete of completions.splice(0)) complete();
});

void it('sheds a large stalled queue before a healthy browser at the global byte limit', async (context) => {
  const { EventWebSocketServer } = await import('./event-websocket.js');
  const localHttp = createServer();
  // A small global budget reaches the shedding path with a dozen frames.
  const totalPendingBytes = 1.5 * 1024 * 1024;
  const localEvents = new EventWebSocketServer(db, {
    maxExplorerTotalPendingBytes: totalPendingBytes,
  });
  await new Promise<void>((resolve) =>
    localHttp.listen(0, '127.0.0.1', resolve),
  );
  const address = localHttp.address();
  assert(address && typeof address !== 'string');
  await localEvents.start(localHttp);
  const endpoint = `ws://127.0.0.1:${address.port}/messages`;
  // Shared frames count once globally, so each stalled browser follows its own
  // message to hold distinct bytes. The last browser follows everything.
  const ids = ['0a', '0b', '0c'].map((byte) => byte.repeat(32));
  const probe = '0d'.repeat(32);
  const sockets = [
    ...ids.map((id) => new WebSocket(`${endpoint}?messageIds=0x${id}`)),
    new WebSocket(endpoint),
  ];
  const messages = sockets.map(captureMessages);
  await Promise.all(messages.map((frames) => waitFor(frames, 'ready')));
  const body = 'x'.repeat(300_000);
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(_sql: string, values: unknown[] = []) =>
      queryRows<T>(
        stringArray(values[0]).map((id) => ({ msg_id: id, msg_body: body })),
      ),
  );
  // Stall every server socket except the one that receives the probe, which
  // only the unfiltered browser follows.
  const completions: Array<() => void> = [];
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
  const upserts = () =>
    messages[3].filter((f) => f.type === 'message_upsert').length;
  try {
    notify('scraper_explorer_event', JSON.stringify({ messageId: probe }));
    await waitUntil(() => upserts() === 1);
    // Each stalled browser keeps its first frame in flight and queues the
    // rest; nine queued 300 KB frames exceed the 1.5 MiB budget.
    for (let count = 0; count < 12; count++) {
      notify(
        'scraper_explorer_event',
        JSON.stringify({ messageId: ids[count % 3] }),
      );
      await waitUntil(() => upserts() === count + 2);
    }
    assert.equal(sockets[3].readyState, WebSocket.OPEN);
    await waitUntil(() =>
      sockets.slice(0, 3).some((s) => s.readyState === WebSocket.CLOSED),
    );
    assert(
      (await gauge(localEvents, 'explorerPendingBytes')) <= totalPendingBytes,
    );
  } finally {
    completions.splice(0).forEach((complete) => complete());
    sockets.forEach((socket) => socket.terminate());
    await localEvents.stop();
    await new Promise<void>((resolve) => localHttp.close(() => resolve()));
  }
});

void it('evicts the browser holding the most unshared bytes at the global byte limit', async (context) => {
  const { EventWebSocketServer } = await import('./event-websocket.js');
  const localHttp = createServer();
  const localEvents = new EventWebSocketServer(db, {
    maxExplorerTotalPendingBytes: 3.5 * 1024 * 1024,
  });
  await new Promise<void>((resolve) =>
    localHttp.listen(0, '127.0.0.1', resolve),
  );
  const address = localHttp.address();
  assert(address && typeof address !== 'string');
  await localEvents.start(localHttp);
  const endpoint = `ws://127.0.0.1:${address.port}/messages`;
  const [shared, own, probe, extra] = ['0a', '0b', '0d', '0e'].map((byte) =>
    byte.repeat(32),
  );
  // Two stalled browsers share one message's frames; a third holds its own.
  const sockets = [
    new WebSocket(`${endpoint}?messageIds=0x${shared}`),
    new WebSocket(`${endpoint}?messageIds=0x${shared}`),
    new WebSocket(`${endpoint}?messageIds=0x${own}`),
    new WebSocket(endpoint),
  ];
  const messages = sockets.map(captureMessages);
  await Promise.all(messages.map((frames) => waitFor(frames, 'ready')));
  context.mock.method(
    db,
    'queryLive',
    async <T extends QueryResultRow>(_sql: string, values: unknown[] = []) =>
      queryRows<T>(
        stringArray(values[0]).map((id) => ({
          msg_id: id,
          msg_body: 'x'.repeat(335_000),
        })),
      ),
  );
  const completions: Array<() => void> = [];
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
  const upserts = () =>
    messages[3].filter((f) => f.type === 'message_upsert').length;
  try {
    notify('scraper_explorer_event', JSON.stringify({ messageId: probe }));
    await waitUntil(() => upserts() === 1);
    // Each stalled browser keeps its first frame in flight. Five queued
    // 335 KB frames shared by the pair and five held by the third total about
    // 3.36 MB, just under the 3.5 MiB (3.67 MB) global budget.
    for (let count = 0; count < 12; count++) {
      notify(
        'scraper_explorer_event',
        JSON.stringify({ messageId: count % 2 ? own : shared }),
      );
      await waitUntil(() => upserts() === count + 2);
    }
    assert(sockets.every((s) => s.readyState === WebSocket.OPEN));
    notify('scraper_explorer_event', JSON.stringify({ messageId: extra }));
    // One more frame for the healthy browser crosses the global budget.
    await waitUntil(() => upserts() === 14);
    await waitUntil(() => sockets[2].readyState === WebSocket.CLOSED);
    assert.equal(sockets[0].readyState, WebSocket.OPEN);
    assert.equal(sockets[1].readyState, WebSocket.OPEN);
    assert.equal(sockets[3].readyState, WebSocket.OPEN);
  } finally {
    completions.splice(0).forEach((complete) => complete());
    sockets.forEach((socket) => socket.terminate());
    await localEvents.stop();
    await new Promise<void>((resolve) => localHttp.close(() => resolve()));
  }
});

void it('broadcasts UTF-8 text with byte-accurate queue accounting', async (context) => {
  const sockets = [new WebSocket(messagesUrl), new WebSocket(messagesUrl)];
  const received = sockets.map((socket) => {
    const messages: Record<string, unknown>[] = [];
    socket.on('message', (data, isBinary) => {
      assert.equal(isBinary, false);
      messages.push(parseRecord(rawData(data)));
    });
    return messages;
  });
  await Promise.all(received.map((messages) => waitFor(messages, 'ready')));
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

  try {
    for (const messageId of messageIds) {
      notify(
        'scraper_explorer_event',
        JSON.stringify({ messageId: messageId.slice(2) }),
      );
    }
    await waitUntil(() => completions.length === 2);
    assert.equal(await gauge(events, 'outboundPendingBytes'), 2 * firstBytes);
    assert.equal(await gauge(events, 'explorerPendingMessages'), 2);
    // Both clients queue the same shared buffer; the global budget counts it once.
    assert.equal(
      await gauge(events, 'explorerPendingBytes'),
      Buffer.byteLength(JSON.stringify(expected[1])),
    );
    for (const complete of completions.splice(0)) complete();
    await waitUntil(() => completions.length === 2);
    for (const messages of received) {
      await waitUntil(
        () =>
          messages.filter(({ type }) => type === 'message_upsert').length === 2,
      );
      assert.deepEqual(
        messages.filter(({ type }) => type === 'message_upsert'),
        expected,
      );
    }
    for (const complete of completions.splice(0)) complete();
    assert.equal(await gauge(events, 'outboundPendingBytes'), 0);
    assert.equal(await gauge(events, 'explorerPendingBytes'), 0);
  } finally {
    for (const complete of completions.splice(0)) complete();
    for (const socket of sockets) socket.terminate();
    await waitUntil(
      async () =>
        (await gauge(events, 'connections', { route: 'messages' })) === 0,
    );
  }
});

void it('reports an active send failure once', async (context) => {
  const socket = new WebSocket(messagesUrl);
  const messages = captureMessages(socket);
  await waitFor(messages, 'ready');
  const completions = delayServerSendCompletions(context);
  const failuresBefore = await sendFailureCount();

  try {
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
    await waitUntil(() => completions.length === 1);
    completions.shift()?.(new Error('write failed'));
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);

    assert.equal(await sendFailureCount(), failuresBefore + 1);
  } finally {
    for (const complete of completions.splice(0)) complete();
    if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
  }
});

void it('abandons an in-flight head range while listener shutdown is pending', async () => {
  let releaseRead = () => {};
  const read = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let releaseListener = () => {};
  const listener = new Promise<void>((resolve) => {
    releaseListener = resolve;
  });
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
  await new Promise<void>((resolve) =>
    stoppingHttp.listen(0, '127.0.0.1', resolve),
  );
  await stoppingEvents.start(stoppingHttp);
  const address = stoppingHttp.address();
  assert(address && typeof address !== 'string');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/messages`);
  const messages = captureMessages(socket);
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
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      await gauge(stoppingEvents, 'notificationQueue', { route: 'messages' }),
      0,
    );
    assert.equal(reads, 1, 'shutdown must not read the rest of the range');
    releaseListener();
    await stopped;
    assert.equal(
      messages.filter(({ type }) => type === 'message_upsert').length,
      0,
    );
  } finally {
    releaseRead();
    releaseListener();
    socket.terminate();
    await (stopped ?? stoppingEvents.stop());
    await new Promise<void>((resolve, reject) =>
      stoppingHttp.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

void it('does not report heartbeat cleanup as a send failure', async (context) => {
  let heartbeatNotify: (channel: string, payload?: string) => void;
  const heartbeatDb: EventDatabase = {
    listen: async (_channels, handler) => {
      heartbeatNotify = handler;
      return async () => undefined;
    },
    queryLive: db.queryLive,
    queryValidator: db.queryValidator,
  };
  const heartbeatHttp = createServer();
  const { EventWebSocketServer } = await import('./event-websocket.js');
  const heartbeatEvents = new EventWebSocketServer(heartbeatDb, {
    heartbeatMs: 250,
    maxExplorerClients: 1,
  });
  await new Promise<void>((resolve) =>
    heartbeatHttp.listen(0, '127.0.0.1', resolve),
  );
  const address = heartbeatHttp.address();
  assert(address && typeof address !== 'string');
  await heartbeatEvents.start(heartbeatHttp);
  const completions = delayServerSendCompletions(context);
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/messages`, {
    autoPong: false,
  });
  const messages = captureMessages(socket);
  const failuresBefore = await sendFailureCount();

  try {
    await waitFor(messages, 'ready');
    heartbeatNotify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
    await waitUntil(() => completions.length === 1);
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    completions.shift()?.(new Error('write ECANCELED'));
    await waitUntil(
      async () => (await gauge(heartbeatEvents, 'outboundPendingBytes')) === 0,
    );

    assert.equal(await sendFailureCount(), failuresBefore);
    assert.equal(
      await gauge(heartbeatEvents, 'connections', { route: 'messages' }),
      0,
    );
  } finally {
    for (const complete of completions.splice(0)) complete();
    if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    await heartbeatEvents.stop();
    await new Promise<void>((resolve, reject) =>
      heartbeatHttp.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

void it('bounds failed validator negotiations even when the error frame exceeds the buffer limit', async () => {
  const { EventWebSocketServer } = await import('./event-websocket.js');
  const localHttp = createServer();
  const localEvents = new EventWebSocketServer(
    { ...db, listen: async () => async () => {} },
    { maxBufferedBytes: 1 },
  );
  await new Promise<void>((resolve) =>
    localHttp.listen(0, '127.0.0.1', resolve),
  );
  await localEvents.start(localHttp);
  const address = localHttp.address();
  assert(address && typeof address !== 'string');
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/validators?domain=1`,
  );
  socket.on('error', () => {});
  try {
    await waitUntil(() => socket.readyState === WebSocket.CLOSED);
    assert.equal(await gauge(localEvents, 'validatorReservedConnections'), 0);
  } finally {
    socket.terminate();
    await localEvents.stop();
    await new Promise<void>((resolve, reject) =>
      localHttp.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

void it('bounds aggregate Explorer outbound buffering when sends stall', async (t) => {
  const sockets = Array.from({ length: 4 }, () => new WebSocket(messagesUrl));
  const messages: Record<string, unknown>[][] = sockets.map(() => []);
  const closeCodes: number[] = [];
  sockets.forEach((socket, index) => {
    socket.on('message', (data) =>
      messages[index]?.push(parseRecord(rawData(data))),
    );
    socket.on('close', (code) => closeCodes.push(code));
  });
  const completions = delayServerSendCompletions(
    t,
    ({ type }) => type === 'message_upsert',
  );
  try {
    await Promise.all(messages.map((items) => waitFor(items, 'ready')));
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
    await waitUntil(
      () =>
        messages.flat().some(({ type }) => type === 'message_upsert') &&
        closeCodes.includes(1006),
    );
    assert((await gauge(events, 'outboundPendingBytes')) <= 1_024);
  } finally {
    completions.splice(0).forEach((complete) => complete());
    sockets.forEach((socket) => socket.terminate());
    await waitUntil(() =>
      sockets.every(({ readyState }) => readyState === WebSocket.CLOSED),
    );
  }
});

void it('skips oversized diagnostics and retries fanout without interrupting normal updates', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const completions = delayServerSendCompletions(t);
  let payloadSize = 5_000;
  let reads = 0;
  let notifyLocal: Parameters<EventDatabase['listen']>[1] = () => {};
  const { EventWebSocketServer } = await import('./event-websocket.js');
  const localHttp = createServer();
  const localEvents = new EventWebSocketServer(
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
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const complete of completions.splice(0)) complete();
    sockets.forEach((socket) => socket.terminate());
    await localEvents.stop();
    await new Promise<void>((resolve) => localHttp.close(() => resolve()));
  });
  await localEvents.start(localHttp);
  await new Promise<void>((resolve) =>
    localHttp.listen(0, '127.0.0.1', resolve),
  );
  const address = localHttp.address();
  assert(address && typeof address !== 'string');
  // Two subscribers prove deferred fanout without multiplying real-time retries.
  for (let i = 0; i < 2; i++)
    sockets.push(
      new WebSocket(
        `ws://127.0.0.1:${address.port}/messages?diagnostics=true&messageIds=0x${msgId.slice(2)}`,
      ),
    );
  const messages = sockets.map(captureMessages);
  await Promise.all(messages.map((items) => waitFor(items, 'ready')));

  t.mock.timers.tick(5_000);
  await waitUntil(() => reads === 1);
  notifyLocal(
    'scraper_explorer_event',
    JSON.stringify({ messageId: msgId.slice(2) }),
  );
  await Promise.all(messages.map((items) => waitFor(items, 'message_upsert')));
  assert.equal(
    messages.flat().filter(({ type }) => type === 'diagnostics').length,
    0,
  );
  assert(sockets.every((socket) => socket.readyState === WebSocket.OPEN));
  for (const complete of completions.splice(0)) complete();
  messages.forEach((items) => {
    items.length = 0;
  });

  payloadSize = 1_000;
  t.mock.timers.tick(5_000);
  await waitUntil(() => completions.length === 1, 200);
  await waitUntil(() =>
    messages.flat().some(({ type }) => type === 'diagnostics'),
  );
  // One diagnostic fits the soft budget. Other subscribers retry later.
  assert.equal(
    messages.flat().filter(({ type }) => type === 'diagnostics').length,
    1,
  );
  notifyLocal(
    'scraper_explorer_event',
    JSON.stringify({ messageId: msgId.slice(2) }),
  );
  await Promise.all(messages.map((items) => waitFor(items, 'message_upsert')));
  assert(sockets.every((socket) => socket.readyState === WebSocket.OPEN));
  for (const complete of completions.splice(0)) complete();
  for (let count = 2; count <= sockets.length; count++) {
    t.mock.timers.tick(5_000);
    await waitUntil(() => completions.length === 1, 200);
    await waitUntil(
      () =>
        messages.flat().filter(({ type }) => type === 'diagnostics').length ===
        count,
    );
    for (const complete of completions.splice(0)) complete();
  }
  assert(
    messages.every(
      (items) =>
        items.filter(({ type }) => type === 'diagnostics').length === 1,
    ),
  );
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
          {
            ...liveStartRow,
            confirmations: 0,
            height: '1000',
            head_height: '1000',
            indexed_height: '1000',
            confirmed_height: '900',
          },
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
        notify(
          'scraper_head',
          JSON.stringify({
            domain: 1,
            headHeight: String(1000 + round),
            indexedHeight: String(1000 + round),
            previousIndexedHeight: String(999 + round),
            confirmedHeight: '900',
            previousConfirmedHeight: '900',
          }),
        );
        notify(
          'scraper_explorer_event',
          JSON.stringify({ messageId: msgId.slice(2) }),
        );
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
  const socket = new WebSocket(url);
  const frames = captureMessages(socket);
  try {
    await waitFor(frames, 'ready');
    let code: number | undefined;
    socket.on('close', (value) => {
      code = value;
    });
    socket.send(
      JSON.stringify({
        type: 'subscribe',
        streams: [
          {
            eventType: 'dispatch',
            domains: Array.from({ length: 11 }, (_, i) => i + 1),
            confirmations: 1000,
          },
        ],
      }),
    );
    await waitUntil(() => code !== undefined);
    assert.equal(code, 1008);
    assert.equal(await gauge(events, 'eventSourceRanges'), 0);
  } finally {
    socket.terminate();
  }
});

void it('keeps pending agents alive when public traffic exceeds a small global budget', async (t) => {
  const frames: Record<string, unknown>[] = [];
  const agent = liveAgent(frames);
  const browser = new WebSocket(messagesUrl);
  const messages = captureMessages(browser);
  await Promise.all([
    waitFor(frames, 'subscribed'),
    waitFor(messages, 'ready'),
  ]);
  const completions = delayServerSendCompletions(t);
  rows.set('40000', { ...row(hookA), padding: 'x'.repeat(400) });
  try {
    notify('scraper_event', notification('40000'));
    await waitUntil(() => completions.length === 1);
    assert((await gauge(events, 'outboundPendingBytes')) > 512);
    notify(
      'scraper_explorer_event',
      JSON.stringify({ messageId: msgId.slice(2) }),
    );
    await waitUntil(() => browser.readyState === WebSocket.CLOSED);
    assert.equal(agent.readyState, WebSocket.OPEN);
  } finally {
    completions.splice(0).forEach((complete) => complete());
    rows.delete('40000');
    agent.terminate();
    browser.terminate();
  }
});

void it('delivers a canonical 500-row page to 100 agents without shedding healthy sockets', async () => {
  const { EventWebSocketServer } = await import('./event-websocket.js');
  await events.stop();
  events = new EventWebSocketServer(db);
  await events.start(http);
  const clients = Array.from({ length: 100 }, () => {
    const frames: Record<string, unknown>[] = [];
    return { socket: liveAgent(frames), frames };
  });
  try {
    await Promise.all(
      clients.map(({ frames }) => waitFor(frames, 'subscribed')),
    );
    for (let i = 0; i < 500; i++) {
      const id = String(41000 + i);
      rows.set(id, { ...row(hookA), padding: 'x'.repeat(200) });
      notify('scraper_event', notification(id));
    }
    await waitUntil(
      () =>
        clients.every(
          ({ frames }) =>
            frames.filter((f) => f.type === 'event').length === 500,
        ),
      500,
    );
    assert(clients.every(({ socket }) => socket.readyState === WebSocket.OPEN));
  } finally {
    for (const { socket } of clients) socket.terminate();
    for (let i = 0; i < 500; i++) rows.delete(String(41000 + i));
  }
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

function explorerSocket(ip: string): WebSocket {
  return new WebSocket(messagesUrl, {
    headers: { 'cf-connecting-ip': ip },
  });
}

function liveAgent(messages: Record<string, unknown>[]): WebSocket {
  const socket = new WebSocket(url);
  socket.on('message', (data) => {
    const message = parseRecord(rawData(data));
    messages.push(message);
    if (message.type === 'ready') {
      socket.send(
        JSON.stringify({
          streams: [{ eventType: 'merkle_tree_insertion' }],
          type: 'subscribe',
        }),
      );
    }
  });
  return socket;
}

function delayServerSendCompletions(
  context: TestContext,
  shouldDelay: (message: Record<string, unknown>) => boolean = (message) =>
    ['event', 'diagnostics', 'message_upsert'].includes(String(message.type)),
): Array<(error?: Error) => void> {
  const completions: Array<(error?: Error) => void> = [];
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

function eventSequences(messages: Record<string, unknown>[]): unknown[] {
  return messages
    .filter(({ type }) => type === 'event')
    .map(({ sequence }) => sequence);
}

function notification(id: string): string {
  return JSON.stringify({
    domain: 1,
    eventType: 'merkle_tree_insertion',
    id,
  });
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
