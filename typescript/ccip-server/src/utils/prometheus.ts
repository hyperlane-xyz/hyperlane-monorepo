import { Counter, Registry } from 'prom-client';

import type { CcipApp } from '../http.js';

/**
 * Error reasons for unhandled errors
 */
export enum UnhandledErrorReason {
  // Module initialization
  MODULE_INITIALIZATION_FAILED = 'module_initialization_failed',

  // Hyperlane Explorer errors
  EXPLORER_GRAPHQL_500 = 'explorer_graphql_500',
  EXPLORER_GRAPHQL_NO_RESULTS = 'explorer_graphql_no_results',

  // RPC provider errors
  RPC_UNAVAILABLE = 'rpc_unavailable',

  // CCTP errors
  CCTP_MESSAGE_SENT_NOT_FOUND = 'cctp_message_sent_not_found',
  CCTP_UNSUPPORTED_VERSION = 'cctp_unsupported_version',
  CCTP_ATTESTATION_SERVICE_500 = 'cctp_attestation_service_500',
  CCTP_ATTESTATION_SERVICE_UNKNOWN_ERROR = 'cctp_attestation_service_unknown_error',
  CCTP_ATTESTATION_SERVICE_JSON_PARSE_ERROR = 'cctp_attestation_service_json_parse_error',
  CCTP_ATTESTATION_SERVICE_PENDING = 'cctp_attestation_service_pending',

  // Wormhole errors
  WORMHOLE_PUBLICATION_NOT_FOUND = 'wormhole_publication_not_found',
  WORMHOLE_PUBLICATION_AMBIGUOUS = 'wormhole_publication_ambiguous',
  WORMHOLE_VAA_PENDING = 'wormhole_vaa_pending',
  WORMHOLE_VAA_UNAVAILABLE = 'wormhole_vaa_unavailable',
  WORMHOLE_VAA_MISMATCH = 'wormhole_vaa_mismatch',
  WORMHOLE_ROUTE_NOT_CONFIGURED = 'wormhole_route_not_configured',

  // CallCommitments errors
  CALL_COMMITMENTS_DATABASE_ERROR = 'call_commitments_database_error',

  // LayerZero errors
  LAYERZERO_ROUTE_NOT_CONFIGURED = 'layerzero_route_not_configured',
  LAYERZERO_PACKET_NOT_FOUND = 'layerzero_packet_not_found',
  LAYERZERO_PACKET_AMBIGUOUS = 'layerzero_packet_ambiguous',
  LAYERZERO_RECEIVE_NOT_READY = 'layerzero_receive_not_ready',

  // Scroll errors
  SCROLL_ROUTE_NOT_CONFIGURED = 'scroll_route_not_configured',
  SCROLL_PUBLICATION_NOT_FOUND = 'scroll_publication_not_found',
  SCROLL_PUBLICATION_AMBIGUOUS = 'scroll_publication_ambiguous',
  SCROLL_PROOF_PENDING = 'scroll_proof_pending',
  SCROLL_PROOF_UNAVAILABLE = 'scroll_proof_unavailable',
  SCROLL_PROOF_MISMATCH = 'scroll_proof_mismatch',

  // Generic fallback
  UNKNOWN = 'unknown',
}

let requestCounter: Counter<string> | undefined;
let unhandledErrorCounter: Counter<string> | undefined;
let rateLimitedCounter: Counter<string> | undefined;

export const RateLimitedMethod = {
  GET: 'GET',
  POST: 'POST',
  OTHER: 'OTHER',
} as const;

export type RateLimitedMethod =
  (typeof RateLimitedMethod)[keyof typeof RateLimitedMethod];

export const RateLimitedRoute = {
  Calls: '/calls',
  CallsByCommitment: '/calls/:commitment',
  Calldata: '/calldata',
  CalldataByCommitment: '/calldata/:commitment',
  Unknown: 'unknown',
} as const;

export type RateLimitedRoute =
  (typeof RateLimitedRoute)[keyof typeof RateLimitedRoute];

/**
 * Initializes Prometheus metrics with the given registry.
 * Must be called before using PrometheusMetrics.
 */
export function initializeMetrics(register: Registry): void {
  requestCounter = new Counter({
    name: 'hyperlane_offchain_lookup_server_http_requests',
    help: 'Total number of HTTP offchain lookup requests',
    labelNames: ['service', 'status_code'],
    registers: [register],
  });

  unhandledErrorCounter = new Counter({
    name: 'hyperlane_offchain_lookup_server_unhandled_errors',
    help: 'Total number of unhandled errors',
    labelNames: ['service', 'error_reason'],
    registers: [register],
  });

  rateLimitedCounter = new Counter({
    name: 'hyperlane_offchain_lookup_server_rate_limited_requests',
    help: 'Total number of rate-limited requests',
    labelNames: ['method', 'route'],
    registers: [register],
  });
}

export function registerLookupMetrics(
  app: CcipApp,
  enabledModules: readonly string[],
): void {
  app.addHook('onResponse', async (request, reply) => {
    if (request.method === 'OPTIONS') return;
    const path = request.raw.url?.split('?', 1)[0] ?? '';
    const moduleName = enabledModules.find(
      (name) => path === `/${name}` || path.startsWith(`/${name}/`),
    );
    if (moduleName) {
      // TODO: add a success label to the metric, once we properly distinguish unhandled errors from handled errors
      PrometheusMetrics.logLookupRequest(moduleName, reply.statusCode);
    }
  });
}

export const PrometheusMetrics = {
  logLookupRequest(service: string, statusCode: number) {
    if (!requestCounter) {
      throw new Error('Metrics not initialized. Call initializeMetrics first.');
    }
    requestCounter.inc({ service, status_code: statusCode });
  },
  logUnhandledError(service: string, errorReason: UnhandledErrorReason) {
    if (!unhandledErrorCounter) {
      throw new Error('Metrics not initialized. Call initializeMetrics first.');
    }
    unhandledErrorCounter.inc({
      service,
      error_reason: errorReason,
    });
  },
  logRateLimited(method: RateLimitedMethod, route: RateLimitedRoute) {
    if (!rateLimitedCounter) {
      throw new Error('Metrics not initialized. Call initializeMetrics first.');
    }
    rateLimitedCounter.inc({ method, route });
  },
};
