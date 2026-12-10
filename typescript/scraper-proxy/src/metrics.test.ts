import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { it } from 'node:test';

import Fastify from 'fastify';

process.env.DATABASE_URL ??= 'postgresql://unused:unused@localhost/unused';

void it('serves current usage and limits from /metrics', async () => {
  const { DbService } = await import('./db/db.service.js');
  const { EventWebSocketServer } = await import('./live/event-websocket.js');
  const { renderMetrics, setGaugeCollector } = await import('./metrics.js');
  const db = new DbService();
  const events = new EventWebSocketServer(db, {
    maxExplorerClients: 400,
    maxValidatorClients: 500,
  });
  setGaugeCollector(() => {
    db.collectMetrics();
    events.collectMetrics();
  });

  const output = await renderMetrics();
  for (const sample of [
    'websocket_connections{route="agent"} 0',
    'websocket_connections{route="validators"} 0',
    'websocket_connection_limit{route="validators"} 500',
    'websocket_connection_limit{route="messages"} 400',
    'websocket_validator_pending_setups 0',
    'websocket_validator_setup_limit 32',
    'websocket_validator_reserved_connections 0',
    'websocket_validator_source_ranges 0',
    'websocket_validator_client_ips 0',
    'websocket_validator_max_connections_per_ip 0',
    'websocket_validator_client_message_limit_bytes 1024',
    'websocket_message_pending_setups 0',
    'websocket_message_setup_limit 32',
    'websocket_message_setup_limit_per_ip 2',
    'websocket_subscriptions{event_type="dispatch"} 0',
    'websocket_outbound_pending_bytes 0',
    'websocket_queued_messages{route="messages"} 0',
    'websocket_queued_bytes{route="messages"} 0',
    'websocket_notification_queue{route="validators"} 0',
    'websocket_notification_queue_limit{route="agent"} 10000',
    'websocket_send_failures_total{reason="buffer_limit"} 0',
    'database_pool_connections{pool="main",state="active"} 0',
    'database_pool_waiting_requests{pool="main"} 0',
    'database_pool_waiting_requests{pool="validator"} 0',
    'database_pool_connection_limit{pool="validator"} 5',
  ])
    assert(output.includes(`\nhyperlane_scraper_proxy_${sample}\n`), sample);
  for (const reason of [
    'notification_queue_limit',
    'queue_limit',
    'send_error',
  ]) {
    assert.match(
      output,
      new RegExp(`websocket_send_failures_total\\{reason="${reason}"\\} 0`),
    );
  }
  for (const route of ['agent', 'messages']) {
    assert.match(
      output,
      new RegExp(
        `websocket_notification_queue_overflows_total\\{route="${route}"\\} 0`,
      ),
    );
    for (const reason of ['connection_limit', 'listener_unavailable']) {
      assert.match(
        output,
        new RegExp(
          `websocket_connection_rejections_total\\{(?=[^}]*route="${route}")(?=[^}]*reason="${reason}")[^}]*\\} 0`,
        ),
      );
    }
  }
  for (const reason of ['invalid_client_ip', 'per_ip_limit']) {
    assert.match(
      output,
      new RegExp(
        `websocket_connection_rejections_total\\{(?=[^}]*route="messages")(?=[^}]*reason="${reason}")[^}]*\\} 0`,
      ),
    );
  }
  assert.match(output, /hyperlane_scraper_proxy_process_cpu/);
  assert.doesNotMatch(output, /websocket_validator_subscriptions\{domain=/);

  const { registerMetricsRoute } = await import('./module.js');
  const app = Fastify({ logger: false });
  registerMetricsRoute(app);
  try {
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    assert.equal(response.statusCode, 200);
    const contentType = response.headers['content-type'];
    assert(contentType?.includes('text/plain'));
    assert(contentType.includes('version=0.0.4'));
    assert(contentType.includes('charset=utf-8'));
    assert.match(
      response.body,
      /hyperlane_scraper_proxy_websocket_connections\{route="messages"\} 0/,
    );
  } finally {
    await app.close();
    await db.close();
  }
});

void it('reports each pool its own waiting requests on the next scrape', async (context) => {
  const { DbService } = await import('./db/db.service.js');
  const { renderMetrics, setGaugeCollector } = await import('./metrics.js');
  // Connections never complete until released, so the 11th main query waits
  // for one of the pool's 10 clients.
  let release = false;
  const sockets: Socket[] = [];
  context.mock.method(Socket.prototype, 'connect', function (this: Socket) {
    sockets.push(this);
    if (release) process.nextTick(() => this.destroy(new Error('released')));
    return this;
  });
  const db = new DbService();
  setGaugeCollector(() => db.collectMetrics());
  const waiting = async () =>
    Object.fromEntries(
      [
        ...(await renderMetrics()).matchAll(
          /^hyperlane_scraper_proxy_database_pool_waiting_requests\{pool="(\w+)"\} (\d+)$/gm,
        ),
      ].map(([, pool, value]) => [pool, Number(value)]),
    );
  assert.deepEqual(await waiting(), { live: 0, main: 0, validator: 0 });
  const queries = Array.from({ length: 11 }, () =>
    db.query('SELECT 1').catch(() => undefined),
  );
  while (sockets.length < 10) await new Promise(setImmediate);
  assert.deepEqual(await waiting(), { live: 0, main: 1, validator: 0 });
  release = true;
  for (const socket of sockets) socket.destroy(new Error('released'));
  await Promise.all(queries);
  await db.close();
});
