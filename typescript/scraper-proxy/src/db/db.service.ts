import { rootLogger } from '@hyperlane-xyz/utils';
import { formatError } from '@hyperlane-xyz/utils/errors';
import { assert } from '@hyperlane-xyz/utils/validation';
import pg from 'pg';

import { config } from '../config.js';
import { PREPARED_LIVE_QUERIES } from '../live/event-store.js';
import type { ScraperDbDatabase } from '../scraperdb/database.js';
import {
  databaseQueries,
  DatabaseQueryRole,
  databaseQueryDuration,
  databaseGauges,
  databaseRows,
} from '../metrics.js';
import { quoteIdentifier } from '../scraperdb/tables.js';

const WHITESPACE_REGEX = /\s+/g;

const MIN_POOL_CLIENTS = 5;
const MAX_POOL_CLIENTS = 10;
const MAX_VALIDATOR_POOL_CLIENTS = 5;
const IDLE_TIMEOUT_MS = 300_000;
const SLOW_QUERY_MS = 1_000;
const STATEMENT_TIMEOUT_MS = 15_000;
// A LISTEN-only connection never writes, so it cannot notice a peer that went
// away without a reset (e.g. a zone failover). query_timeout bounds the probe.
const LISTENER_HEALTH_MS = 30_000;
export const MAX_PENDING_GRAPHQL_QUERIES = 25;
// Live and validator reads are short index lookups. A parallel worker is a
// process launch per query (2 workers made the facts query cost 4x the CPU),
// and JIT compilation would dwarf any of them. GraphQL keeps server defaults.
const LIVE_SESSION_SETUP =
  'SET max_parallel_workers_per_gather = 0; SET jit = off';
const LIVE_ROLES = new Set<DatabaseQueryRole>([
  DatabaseQueryRole.LivePrimary,
  DatabaseQueryRole.ValidatorPrimary,
]);
const EVENT_STREAM_SCHEMA_CHECKS = [
  'scraper_head_exists',
  'scraper_head_readable',
];
const EVENT_STREAM_SCHEMA_QUERY = `
  SELECT to_regclass('scraper_head') IS NOT NULL AS scraper_head_exists,
    COALESCE(has_table_privilege(current_user, to_regclass('scraper_head'), 'SELECT'), false) AS scraper_head_readable
`;

[1114, 1186].forEach((oid) =>
  pg.types.setTypeParser(oid, (value: string) => value),
);
pg.types.setTypeParser(17, (value: string) => value);

export class DbService implements ScraperDbDatabase {
  private readonly listeners = new Set<pg.Client>();
  private mainPool?: pg.Pool;
  private readonly mainRole = config.DATABASE_READ_REPLICA_URL
    ? DatabaseQueryRole.GraphqlReplica
    : DatabaseQueryRole.GraphqlPrimary;
  private pendingMainQueries = 0;
  private nextQueryId = 0;
  private livePool?: pg.Pool;
  private validatorPool?: pg.Pool;
  private readonly logger = rootLogger.child({ module: DbService.name });

  // GraphQL connections open lazily, so their health cannot gate websockets.
  async start(): Promise<void> {
    await this.validateEventStreamSchema();
  }

  async close(): Promise<void> {
    const { livePool, mainPool, validatorPool } = this;
    const resources = [...this.listeners, livePool, validatorPool, mainPool];
    this.listeners.clear();
    const results = await Promise.allSettled(
      resources.map(async (resource) => {
        await resource?.end();
      }),
    );
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    failures.forEach((error) =>
      this.logger.error(`database shutdown failed: ${formatError(error)}`),
    );
    if (failures.length) throw failures[0];
  }

  collectMetrics(): void {
    const pools = {
      live: { client: this.livePool, limit: MAX_POOL_CLIENTS },
      main: { client: this.mainPool, limit: MAX_POOL_CLIENTS },
      validator: {
        client: this.validatorPool,
        limit: MAX_VALIDATOR_POOL_CLIENTS,
      },
    };
    const gauges = databaseGauges;
    for (const [pool, { client, limit }] of Object.entries(pools)) {
      const idle = client?.idleCount ?? 0;
      gauges.poolConnections.set(
        { pool, state: 'active' },
        (client?.totalCount ?? 0) - idle,
      );
      gauges.poolConnections.set({ pool, state: 'idle' }, idle);
      gauges.poolConnectionLimit.set({ pool }, limit);
      gauges.poolWaitingRequests.set({ pool }, client?.waitingCount ?? 0);
    }
    gauges.listenerConnections.set(this.listeners.size);
  }

  async query<T extends pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    assert(
      this.pendingMainQueries < MAX_PENDING_GRAPHQL_QUERIES,
      'GraphQL database query capacity exceeded',
    );
    this.pendingMainQueries++;
    try {
      return await this.run(this.pool(), this.mainRole, text, values);
    } finally {
      this.pendingMainQueries--;
    }
  }

  queryLive<T extends pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    return this.run(
      this.live(),
      DatabaseQueryRole.LivePrimary,
      text,
      values,
      PREPARED_LIVE_QUERIES.get(text),
    );
  }

  queryValidator<T extends pg.QueryResultRow>(
    text: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    return this.run(
      this.validator(),
      DatabaseQueryRole.ValidatorPrimary,
      text,
      values,
      PREPARED_LIVE_QUERIES.get(text),
    );
  }

  async listen(
    channels: readonly string[],
    handler: (channel: string, payload: string | undefined) => void,
    onDisconnect: (error?: Error) => void,
  ): Promise<() => Promise<void>> {
    const client = new pg.Client(databaseOptions(config.DATABASE_URL));
    let stopped = false;
    let health: NodeJS.Timeout | undefined;
    const disconnect = (error?: Error): void => {
      if (stopped) return;
      stopped = true;
      clearInterval(health);
      this.listeners.delete(client);
      onDisconnect(error);
    };
    client.on('notification', ({ channel, payload }) =>
      handler(channel, payload),
    );
    client.on('error', disconnect);
    client.on('end', disconnect);
    try {
      await client.connect();
      // One query at a time: pg deprecates queueing on a busy client.
      for (const channel of channels)
        await client.query(`LISTEN ${quoteIdentifier(channel)}`);
      // An error can end the client between the last LISTEN and this line.
      if (stopped) throw new Error('Listener disconnected during setup');
    } catch (error) {
      stopped = true;
      await client.end().catch(() => undefined);
      throw error;
    }
    this.listeners.add(client);
    let probing = false;
    const fail = (error: Error): void => {
      disconnect(error);
      client.end().catch(() => undefined);
    };
    health = setInterval(() => {
      // A probe still pending a full interval later means the peer is gone,
      // whatever DATABASE_QUERY_TIMEOUT_MS allows.
      if (probing) return fail(new Error('Listener probe timed out'));
      probing = true;
      client.query('SELECT 1').then(
        () => {
          probing = false;
        },
        (error: unknown) =>
          fail(
            error instanceof Error ? error : new Error('Listener probe failed'),
          ),
      );
    }, LISTENER_HEALTH_MS).unref();
    this.logger.info(`listening on ${channels.join(', ')}`);
    return async () => {
      stopped = true;
      clearInterval(health);
      this.listeners.delete(client);
      await client.end();
    };
  }

  private pool(): pg.Pool {
    const replicaUrl = config.DATABASE_READ_REPLICA_URL;
    this.mainPool ??= this.createPool(
      replicaUrl ?? config.DATABASE_URL,
      this.mainRole,
      MIN_POOL_CLIENTS,
      replicaUrl ? config.DATABASE_QUERY_TIMEOUT_MS : undefined,
    );
    return this.mainPool;
  }

  private async validateEventStreamSchema(): Promise<void> {
    const [schema] = await this.queryLive<Record<string, boolean>>(
      EVENT_STREAM_SCHEMA_QUERY,
    );
    assert(schema, 'Missing event stream schema result');
    const invalid = EVENT_STREAM_SCHEMA_CHECKS.filter(
      (name) => schema[name] !== true,
    ).sort();
    assert(
      invalid.length === 0,
      `Event stream schema is not ready: ${invalid.join(', ')}`,
    );
  }

  private live(): pg.Pool {
    this.livePool ??= this.createPool(
      config.DATABASE_URL,
      DatabaseQueryRole.LivePrimary,
    );
    return this.livePool;
  }

  private validator(): pg.Pool {
    this.validatorPool ??= this.createPool(
      config.DATABASE_URL,
      DatabaseQueryRole.ValidatorPrimary,
      undefined,
      config.DATABASE_QUERY_TIMEOUT_MS,
      MAX_VALIDATOR_POOL_CLIENTS,
    );
    return this.validatorPool;
  }

  private createPool(
    connectionString: string,
    role: DatabaseQueryRole,
    min?: number,
    connectionTimeoutMillis?: number,
    max = MAX_POOL_CLIENTS,
  ): pg.Pool {
    const pool = new pg.Pool({
      ...databaseOptions(connectionString),
      connectionTimeoutMillis,
      idleTimeoutMillis: IDLE_TIMEOUT_MS,
      max,
      min,
      // pg-pool awaits this before handing a new client to its first query,
      // and discards the client if it rejects.
      onConnect: LIVE_ROLES.has(role)
        ? async (client) => {
            await client.query(LIVE_SESSION_SETUP);
          }
        : undefined,
    });
    pool.on('error', (error) =>
      this.logger.error(
        `idle database connection failed role=${role}: ${error.message}`,
      ),
    );
    return pool;
  }

  private async run<T extends pg.QueryResultRow>(
    pool: pg.Pool,
    role: DatabaseQueryRole,
    text: string,
    values: unknown[],
    name?: string,
  ): Promise<T[]> {
    const id = ++this.nextQueryId;
    const started = Date.now();
    try {
      const result = await (name
        ? pool.query<T>({ name, text, values })
        : pool.query<T>(text, values));
      const duration = Date.now() - started;
      const rows = result.rowCount ?? 0;
      this.record(role, duration, rows);
      if (duration >= SLOW_QUERY_MS) {
        this.logger.warn(
          `slow query id=${id} role=${role} durationMs=${duration} rows=${rows} ${queryDetails(text, values)}`,
        );
      }
      return result.rows;
    } catch (error) {
      const duration = Date.now() - started;
      this.record(role, duration, 0, true);
      this.logger.warn(
        `query failed id=${id} role=${role} durationMs=${duration} error=${formatError(error)} ${queryDetails(text, values)}`,
      );
      throw error;
    }
  }

  private record(
    role: DatabaseQueryRole,
    duration: number,
    rows: number,
    failed = false,
  ): void {
    databaseQueries.inc({ outcome: failed ? 'error' : 'success', role });
    databaseQueryDuration.observe(
      { outcome: failed ? 'error' : 'success', role },
      duration / 1_000,
    );
    databaseRows.inc({ role }, rows);
  }
}

function databaseOptions(connectionString: string): pg.ClientConfig {
  return {
    connectionString,
    query_timeout: config.DATABASE_QUERY_TIMEOUT_MS,
    statement_timeout: STATEMENT_TIMEOUT_MS,
  };
}

function json(value: unknown): string {
  return JSON.stringify(logValue(value));
}

function queryDetails(text: string, values: unknown[]): string {
  return `sql=${text.replaceAll(WHITESPACE_REGEX, ' ').trim()} values=${json(values)}`;
}

function logValue(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string' && value.length > 500)
    return `${value.slice(0, 500)}… (${value.length} chars)`;
  if (Buffer.isBuffer(value)) return logValue(`\\x${value.toString('hex')}`);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    const items = value.map(logValue);
    return items.length <= 10
      ? items
      : { count: items.length, sample: [...items.slice(0, 8), '…'] };
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, logValue(item)]),
    );
  }
  return value;
}
