import {
  collectDefaultMetrics,
  Counter,
  Gauge,
  Histogram,
  Registry,
} from 'prom-client';

const PREFIX = 'hyperlane_scraper_proxy_';

export const DatabaseQueryRole = {
  GraphqlPrimary: 'graphql_primary',
  GraphqlReplica: 'graphql_replica',
  LivePrimary: 'live_primary',
  ValidatorPrimary: 'validator_primary',
} as const;

export type DatabaseQueryRole =
  (typeof DatabaseQueryRole)[keyof typeof DatabaseQueryRole];

export const metricsRegistry = new Registry();

collectDefaultMetrics({ prefix: PREFIX, register: metricsRegistry });

export const graphqlActiveRequests = new Gauge({
  help: 'Current number of active GraphQL requests.',
  name: `${PREFIX}graphql_active_requests`,
  registers: [metricsRegistry],
});

export const graphqlActiveRequestLimit = new Gauge({
  help: 'Maximum number of concurrent GraphQL requests.',
  name: `${PREFIX}graphql_active_request_limit`,
  registers: [metricsRegistry],
});

export const graphqlRequests = new Counter({
  help: 'GraphQL requests by outcome.',
  labelNames: ['outcome'] as const,
  name: `${PREFIX}graphql_requests_total`,
  registers: [metricsRegistry],
});

export const graphqlErrors = new Counter({
  help: 'GraphQL errors returned to clients.',
  name: `${PREFIX}graphql_errors_total`,
  registers: [metricsRegistry],
});

export const graphqlRequestDuration = new Histogram({
  buckets: [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20],
  help: 'GraphQL request duration in seconds.',
  name: `${PREFIX}graphql_request_duration_seconds`,
  registers: [metricsRegistry],
});

export const databaseQueries = new Counter({
  help: 'Database queries by fixed workload role and outcome.',
  labelNames: ['role', 'outcome'] as const,
  name: `${PREFIX}database_queries_total`,
  registers: [metricsRegistry],
});

export const databaseQueryDuration = new Histogram({
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20],
  help: 'Database query duration in seconds by fixed workload role and outcome.',
  labelNames: ['role', 'outcome'] as const,
  name: `${PREFIX}database_query_duration_seconds`,
  registers: [metricsRegistry],
});

export const databaseRows = new Counter({
  help: 'Database rows returned by fixed workload role.',
  labelNames: ['role'] as const,
  name: `${PREFIX}database_rows_total`,
  registers: [metricsRegistry],
});

for (const role of Object.values(DatabaseQueryRole)) {
  for (const outcome of ['error', 'success'])
    databaseQueries.inc({ outcome, role }, 0);
  databaseRows.inc({ role }, 0);
}

export const websocketConnections = new Counter({
  help: 'Accepted WebSocket connections by route.',
  labelNames: ['route'] as const,
  name: `${PREFIX}websocket_connections_total`,
  registers: [metricsRegistry],
});

export const websocketConnectionRejections = new Counter({
  help: 'Rejected WebSocket connections by route and reason.',
  labelNames: ['route', 'reason'] as const,
  name: `${PREFIX}websocket_connection_rejections_total`,
  registers: [metricsRegistry],
});

export const websocketClientMessageRejections = new Counter({
  help: 'Inbound WebSocket application messages rejected by the server.',
  name: `${PREFIX}websocket_client_message_rejections_total`,
  registers: [metricsRegistry],
});

export const websocketSendFailures = new Counter({
  help: 'WebSocket send failures by reason.',
  labelNames: ['reason'] as const,
  name: `${PREFIX}websocket_send_failures_total`,
  registers: [metricsRegistry],
});

export const websocketNotificationQueueOverflows = new Counter({
  help: 'PostgreSQL notification queue overflows by isolated route.',
  labelNames: ['route'] as const,
  name: `${PREFIX}websocket_notification_queue_overflows_total`,
  registers: [metricsRegistry],
});

for (const reason of [
  'buffer_limit',
  'notification_queue_limit',
  'queue_limit',
  'send_error',
])
  websocketSendFailures.inc({ reason }, 0);
for (const route of ['agent', 'messages', 'validators']) {
  for (const reason of ['connection_limit', 'listener_unavailable'])
    websocketConnectionRejections.inc({ reason, route }, 0);
}
for (const route of ['messages', 'validators'])
  for (const reason of ['invalid_client_ip', 'per_ip_limit'])
    websocketConnectionRejections.inc({ reason, route }, 0);
for (const reason of ['setup_limit', 'per_ip_setup_limit'])
  websocketConnectionRejections.inc({ reason, route: 'messages' }, 0);
websocketConnections.inc({ route: 'validators' }, 0);
websocketConnectionRejections.inc(
  { route: 'validators', reason: 'invalid_subscription' },
  0,
);
for (const route of ['agent', 'messages', 'validators'])
  websocketNotificationQueueOverflows.inc({ route }, 0);

let collectGauges: (() => void) | undefined;

// Owners set their gauges in one synchronous pass per scrape.
export function setGaugeCollector(collect: () => void): void {
  collectGauges = collect;
}

export function renderMetrics(): Promise<string> {
  collectGauges?.();
  return metricsRegistry.metrics();
}

function gauge<T extends string = never>(
  name: string,
  help: string,
  labelNames: readonly T[] = [],
): Gauge<T> {
  return new Gauge({
    help,
    labelNames,
    name: `${PREFIX}${name}`,
    registers: [metricsRegistry],
  });
}

export const databaseGauges = {
  poolConnections: gauge(
    'database_pool_connections',
    'Current database pool connections by pool and state.',
    ['pool', 'state'],
  ),
  poolConnectionLimit: gauge(
    'database_pool_connection_limit',
    'Maximum database connections by pool.',
    ['pool'],
  ),
  poolWaitingRequests: gauge(
    'database_pool_waiting_requests',
    'Current requests waiting for a database connection by pool.',
    ['pool'],
  ),
  listenerConnections: gauge(
    'database_listener_connections',
    'Current dedicated PostgreSQL listener connections.',
  ),
};

export const websocketGauges = {
  connections: gauge(
    'websocket_connections',
    'Current WebSocket connections by route.',
    ['route'],
  ),
  connectionLimit: gauge(
    'websocket_connection_limit',
    'Maximum WebSocket connections by route.',
    ['route'],
  ),
  validatorPendingSetups: gauge(
    'websocket_validator_pending_setups',
    'Validator negotiations awaiting database reads, including disconnected clients.',
  ),
  validatorConnectionLimitPerIp: gauge(
    'websocket_validator_connection_limit_per_ip',
    'Maximum /validators WebSocket connections per client IP.',
  ),
  validatorSubscriptions: gauge(
    'websocket_validator_subscriptions',
    'Active validator subscriptions by domain and canonical/custom policy.',
    ['domain', 'policy'],
  ),
  validatorSetupLimit: gauge(
    'websocket_validator_setup_limit',
    'Maximum unfinished validator setups.',
  ),
  validatorReservedConnections: gauge(
    'websocket_validator_reserved_connections',
    'Validator connection reservations, including closing sockets and unfinished setups.',
  ),
  validatorSharedReaders: gauge(
    'websocket_validator_shared_readers',
    'Active public validator custom Merkle ranges, one per domain.',
  ),
  validatorClientIps: gauge(
    'websocket_validator_client_ips',
    'Current number of distinct validator client IPs.',
  ),
  validatorMaxConnectionsPerIp: gauge(
    'websocket_validator_max_connections_per_ip',
    'Largest current validator connection count for one client IP.',
  ),
  validatorClientMessageLimitBytes: gauge(
    'websocket_validator_client_message_limit_bytes',
    'Maximum inbound validator WebSocket message size.',
  ),
  messageSourceRanges: gauge(
    'websocket_message_source_ranges',
    'Retained custom message source ranges, one per domain.',
  ),
  eventSourceRanges: gauge(
    'websocket_event_source_ranges',
    'Shared custom event ranges, one per domain and event type.',
  ),
  eventSourceRows: gauge(
    'websocket_event_source_rows',
    'Custom event rows retained or being loaded by the shared source.',
  ),
  eventSourceBytes: gauge(
    'websocket_event_source_bytes',
    'Serialized custom event bytes retained or being loaded by the shared source.',
  ),
  validatorSourceRanges: gauge(
    'websocket_validator_source_ranges',
    'Public validator source ranges, isolated from agent retention.',
  ),
  validatorSourceRows: gauge(
    'websocket_validator_source_rows',
    'Public validator source rows, isolated from agent retention.',
  ),
  validatorSourceBytes: gauge(
    'websocket_validator_source_bytes',
    'Public validator source bytes, isolated from agent retention.',
  ),
  queuedBytes: gauge(
    'websocket_queued_bytes',
    'Queued outbound bytes by WebSocket route.',
    ['route'],
  ),
  queuedMessages: gauge(
    'websocket_queued_messages',
    'Queued outbound messages by WebSocket route.',
    ['route'],
  ),
  messageSourceChanges: gauge(
    'websocket_message_source_changes',
    'Retained dispatch, delivery and payment positions.',
  ),
  messageSourceFactBytes: gauge(
    'websocket_message_source_fact_bytes',
    'Serialized size of retained message projection inputs.',
  ),
  messagePendingSetups: gauge(
    'websocket_message_pending_setups',
    'Message negotiations awaiting database reads, including disconnected clients.',
  ),
  messageSetupLimit: gauge(
    'websocket_message_setup_limit',
    'Maximum unfinished /messages setups.',
  ),
  messageSetupLimitPerIp: gauge(
    'websocket_message_setup_limit_per_ip',
    'Maximum unfinished /messages setups per client IP.',
  ),
  messageClientIps: gauge(
    'websocket_message_client_ips',
    'Current number of distinct /messages client IPs.',
  ),
  messageConnectionLimitPerIp: gauge(
    'websocket_message_connection_limit_per_ip',
    'Maximum /messages WebSocket connections per client IP.',
  ),
  messageMaxConnectionsPerIp: gauge(
    'websocket_message_max_connections_per_ip',
    'Largest current /messages connection count for one client IP.',
  ),
  listenerReady: gauge(
    'websocket_listener_ready',
    'Whether the database event listener is ready.',
  ),
  clientMessageLimitPerMinute: gauge(
    'websocket_client_message_limit_per_minute',
    'Maximum agent messages accepted per client per minute.',
  ),
  subscriptions: gauge(
    'websocket_subscriptions',
    'Current live agent subscriptions by event type.',
    ['event_type'],
  ),
  notificationQueue: gauge(
    'websocket_notification_queue',
    'Current queued database notifications by route.',
    ['route'],
  ),
  notificationQueueLimit: gauge(
    'websocket_notification_queue_limit',
    'Maximum queued PostgreSQL notifications before route clients are closed.',
    ['route'],
  ),
  explorerPendingBytes: gauge(
    'websocket_explorer_pending_bytes',
    'Current serialized Explorer bytes queued behind send callbacks.',
  ),
  explorerMaxPendingBytes: gauge(
    'websocket_explorer_max_pending_bytes',
    'Largest current serialized Explorer byte queue for one client.',
  ),
  explorerPendingByteLimit: gauge(
    'websocket_explorer_pending_byte_limit',
    'Maximum serialized Explorer bytes queued behind one client callback.',
  ),
  explorerPendingMessages: gauge(
    'websocket_explorer_pending_messages',
    'Current Explorer messages queued behind per-client send callbacks.',
  ),
  explorerMaxPendingMessages: gauge(
    'websocket_explorer_max_pending_messages',
    'Largest current per-client Explorer message queue.',
  ),
  explorerPendingMessageLimit: gauge(
    'websocket_explorer_pending_message_limit',
    'Maximum Explorer messages queued behind one client send callback.',
  ),
  outboundPendingBytes: gauge(
    'websocket_outbound_pending_bytes',
    'Current bytes awaiting WebSocket send callbacks.',
  ),
  outboundPendingByteLimit: gauge(
    'websocket_outbound_pending_byte_limit',
    'Maximum total bytes awaiting WebSocket send callbacks.',
  ),
  maxClientBufferedBytes: gauge(
    'websocket_max_client_buffered_bytes',
    'Largest current ws bufferedAmount among connected clients.',
  ),
  clientBufferedByteLimit: gauge(
    'websocket_client_buffered_byte_limit',
    'Maximum ws bufferedAmount allowed for one client.',
  ),
};
