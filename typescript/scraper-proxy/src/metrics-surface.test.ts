import assert from 'node:assert/strict';
import { it } from 'node:test';

// Port 1 refuses connections, so one GraphQL request records failed query
// samples without a database.
// Both URLs point at the refused port whatever the shell or a .env sets
// (dotenv-flow only fills unset vars), so no request reaches a real database.
process.env.DATABASE_URL = 'postgresql://postgres@127.0.0.1:1/unused';
process.env.DATABASE_READ_REPLICA_URL = process.env.DATABASE_URL;

const PREFIX = 'hyperlane_scraper_proxy_';

// Default process_*/nodejs_* metrics vary by platform and are not ours.
const EXPECTED_SURFACE = [
  'database_listener_connections gauge',
  'database_pool_connection_limit gauge pool',
  'database_pool_connections gauge pool,state',
  'database_pool_waiting_requests gauge pool',
  'database_queries_total counter outcome,role',
  'database_query_duration_seconds histogram le,outcome,role',
  'database_rows_total counter role',
  'graphql_active_request_limit gauge',
  'graphql_active_requests gauge',
  'graphql_errors_total counter',
  'graphql_request_duration_seconds histogram le',
  'graphql_requests_total counter outcome',
  'websocket_client_buffered_byte_limit gauge',
  'websocket_client_message_limit_per_minute gauge',
  'websocket_client_message_rejections_total counter',
  'websocket_connection_limit gauge route',
  'websocket_connection_rejections_total counter reason,route',
  'websocket_connections gauge route',
  'websocket_connections_total counter route',
  'websocket_event_source_bytes gauge',
  'websocket_event_source_ranges gauge',
  'websocket_event_source_rows gauge',
  'websocket_explorer_max_pending_bytes gauge',
  'websocket_explorer_max_pending_messages gauge',
  'websocket_explorer_pending_byte_limit gauge',
  'websocket_explorer_pending_message_limit gauge',
  'websocket_listener_ready gauge',
  'websocket_max_client_buffered_bytes gauge',
  'websocket_message_client_ips gauge',
  'websocket_message_connection_limit_per_ip gauge',
  'websocket_message_max_connections_per_ip gauge',
  'websocket_message_pending_setups gauge',
  'websocket_message_setup_limit gauge',
  'websocket_message_setup_limit_per_ip gauge',
  'websocket_message_source_changes gauge',
  'websocket_message_source_fact_bytes gauge',
  'websocket_message_source_ranges gauge',
  'websocket_notification_queue gauge route',
  'websocket_notification_queue_limit gauge route',
  'websocket_notification_queue_overflows_total counter route',
  'websocket_outbound_pending_byte_limit gauge',
  'websocket_outbound_pending_bytes gauge',
  'websocket_queued_bytes gauge route',
  'websocket_queued_messages gauge route',
  'websocket_send_failures_total counter reason',
  'websocket_subscriptions gauge event_type',
  'websocket_validator_client_ips gauge',
  'websocket_validator_client_message_limit_bytes gauge',
  'websocket_validator_connection_limit_per_ip gauge',
  'websocket_validator_max_connections_per_ip gauge',
  'websocket_validator_pending_setups gauge',
  'websocket_validator_reserved_connections gauge',
  'websocket_validator_setup_limit gauge',
  'websocket_validator_source_bytes gauge',
  'websocket_validator_source_ranges gauge',
  'websocket_validator_source_rows gauge',
  // Emits domain,policy series only with a subscribed validator; see
  // event-websocket.integration.test.ts.
  'websocket_validator_subscriptions gauge',
];

void it('pins metric names, types and label keys served on /metrics', async () => {
  const { DbService } = await import('./db/db.service.js');
  const { EventWebSocketServer } = await import('./live/event-websocket.js');
  const { setGaugeCollector } = await import('./metrics.js');
  const { createScraperProxyApp } = await import('./module.js');
  const db = new DbService();
  const events = new EventWebSocketServer(db);
  setGaugeCollector(() => {
    db.collectMetrics();
    events.collectMetrics();
  });
  const app = await createScraperProxyApp(db);
  try {
    await app.inject({
      method: 'POST',
      payload: { query: '{ domain(limit: 1) { id } }' },
      url: '/graphql',
    });
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(metricSurface(response.body), EXPECTED_SURFACE);
  } finally {
    await app.close();
    await db.close();
  }
});

function metricSurface(body: string): string[] {
  const types = new Map<string, string>();
  const labels = new Map<string, Set<string>>();
  for (const line of body.split('\n')) {
    const type = /^# TYPE (\S+) (\S+)$/.exec(line);
    if (type) {
      types.set(type[1], type[2]);
      labels.set(type[1], new Set());
      continue;
    }
    if (!line || line.startsWith('#')) continue;
    const sample = /^([a-zA-Z_:][\w:]*)(?:\{(.*)\})? \S+$/.exec(line);
    assert(sample, `Unparsed metrics line: ${line}`);
    const family = types.has(sample[1])
      ? sample[1]
      : sample[1].replace(/_(bucket|sum|count)$/, '');
    const keys = labels.get(family);
    assert(keys, `Sample without TYPE: ${line}`);
    for (const [, key] of (sample[2] ?? '').matchAll(
      /(\w+)="(?:[^"\\]|\\.)*"/g,
    ))
      keys.add(key);
  }
  return [...types]
    .flatMap(([name, type]) => {
      // Keep an unprefixed name whole, so a metric that lost its prefix fails.
      const metric = name.startsWith(PREFIX)
        ? name.slice(PREFIX.length)
        : `unprefixed ${name}`;
      if (/^(process|nodejs)_/.test(metric)) return [];
      const keys = [...(labels.get(name) ?? [])].sort().join(',');
      return [keys ? `${metric} ${type} ${keys}` : `${metric} ${type}`];
    })
    .sort();
}
