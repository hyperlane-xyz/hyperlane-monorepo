import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { it } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import pg from 'pg';
import type { Gauge } from 'prom-client';
import { rootLogger } from '@hyperlane-xyz/utils';

process.env.DATABASE_URL ??= 'postgresql://scraper-proxy-test';
process.env.DATABASE_READ_REPLICA_URL ??=
  'postgresql://scraper-proxy-replica-test';
process.env.DATABASE_QUERY_TIMEOUT_MS ??= '1000';

const readyEventStreamSchema = {
  scraper_head_exists: true,
  scraper_head_readable: true,
};

void it('keeps replica health from gating primary live queries', async (context) => {
  const saturatedPools = new WeakSet<pg.Pool>();
  const debugLogs: unknown[] = [];
  const queryUrls = new Map<string, string>();
  const warnings: unknown[] = [];
  let connectAttempts = 0;
  let releaseMain: (() => void) | undefined;
  let now = 0;
  const logger = rootLogger.child({ module: 'DbServiceTest' });
  context.mock.method(Date, 'now', () => now);
  context.mock.method(logger, 'debug', (message) => debugLogs.push(message));
  context.mock.method(logger, 'warn', (message) => warnings.push(message));
  context.mock.method(pg.Pool.prototype, 'connect', () => {
    connectAttempts++;
    throw new Error('replica unavailable');
  });
  context.mock.method(
    pg.Pool.prototype,
    'query',
    function (this: pg.Pool, text: string) {
      queryUrls.set(text, this.options.connectionString);
      if (text.includes('has_table_privilege')) {
        return Promise.resolve({ rowCount: 1, rows: [readyEventStreamSchema] });
      }
      if (text === 'SELECT pg_sleep(1)') {
        saturatedPools.add(this);
        return new Promise((resolve) => {
          releaseMain = () => {
            saturatedPools.delete(this);
            resolve({ rowCount: 0, rows: [] });
          };
        });
      }
      if (text === 'SELECT fail')
        return Promise.reject(new Error('query failed'));
      assert(!saturatedPools.has(this));
      if (text === 'SELECT slow') {
        now += 1_000;
        return Promise.resolve({
          rowCount: 2,
          rows: [{ ready: 1 }, { ready: 2 }],
        });
      }
      return Promise.resolve({ rowCount: 0, rows: [{ ready: 1 }] });
    },
  );
  const { DbService } = await import('./db.service.js');
  const child = context.mock.method(rootLogger, 'child', () => logger);
  const db = new DbService();
  child.mock.restore();
  context.after(() => db.close());

  await db.start();
  assert.equal(connectAttempts, 0);
  const saturated = db.query('SELECT pg_sleep(1)');
  assert.deepEqual(await db.queryLive('SELECT 1'), [{ ready: 1 }]);
  assert.deepEqual(await db.queryValidator('SELECT validator'), [{ ready: 1 }]);
  assert.equal(
    queryUrls.get('SELECT pg_sleep(1)'),
    process.env.DATABASE_READ_REPLICA_URL,
  );
  assert.equal(queryUrls.get('SELECT 1'), process.env.DATABASE_URL);
  assert(releaseMain);
  releaseMain();
  await saturated;
  assert.deepEqual(await db.query('SELECT slow'), [{ ready: 1 }, { ready: 2 }]);
  await assert.rejects(db.query('SELECT fail'), /query failed/);
  assert.deepEqual(debugLogs, []);
  assert.equal(warnings.length, 2);
  assert.match(
    String(warnings[0]),
    /slow query.*role=graphql_replica.*durationMs=1000/,
  );
  assert.match(String(warnings[0]), /sql=SELECT slow values=\[\]/);
  assert.match(String(warnings[1]), /query failed.*role=graphql_replica/);
  assert.match(String(warnings[1]), /sql=SELECT fail values=\[\]/);
  const { metricsRegistry } = await import('../metrics.js');
  const metrics = await metricsRegistry.metrics();
  assert.match(
    metrics,
    /database_queries_total\{(?=[^}]*role="graphql_replica")(?=[^}]*outcome="success")[^}]*\} 2/,
  );
  assert.match(
    metrics,
    /database_queries_total\{(?=[^}]*role="graphql_replica")(?=[^}]*outcome="error")[^}]*\} 1/,
  );
  assert.match(
    metrics,
    /database_queries_total\{(?=[^}]*role="live_primary")(?=[^}]*outcome="success")[^}]*\} 2/,
  );
  assert.match(
    metrics,
    /database_query_duration_seconds_count\{(?=[^}]*role="graphql_replica")(?=[^}]*outcome="success")[^}]*\} 2/,
  );
  assert.match(
    metrics,
    /database_queries_total\{(?=[^}]*role="validator_primary")(?=[^}]*outcome="success")[^}]*\} 1/,
  );
  assert.match(metrics, /database_rows_total\{role="graphql_replica"\} 2/);
});

void it('names only allowlisted live SQL, never GraphQL SQL', async (context) => {
  const sent: { name?: string; text: string }[] = [];
  context.mock.method(
    pg.Pool.prototype,
    'query',
    (query: string | pg.QueryConfig) => {
      sent.push(
        typeof query === 'string'
          ? { text: query }
          : { name: query.name, text: query.text },
      );
      return Promise.resolve({ rowCount: 0, rows: [] });
    },
  );
  const { DbService } = await import('./db.service.js');
  const { PREPARED_LIVE_QUERIES } = await import('../live/event-store.js');
  const { EVENT_TYPES } = await import('../live/protocol.js');
  const { LIVE_MESSAGE_FACTS_QUERY } =
    await import('../live/provisional-message.js');
  const db = new DbService();
  context.after(() => db.close());

  await db.queryLive(LIVE_MESSAGE_FACTS_QUERY, [[]]);
  await db.queryValidator(LIVE_MESSAGE_FACTS_QUERY, [[]]);
  await db.queryLive('SELECT 1');
  await db.query(LIVE_MESSAGE_FACTS_QUERY);
  assert.deepEqual(
    sent.map(({ name }) => name),
    ['live_message_facts', 'live_message_facts', undefined, undefined],
  );
  // node-pg rejects one name with two texts; Postgres truncates names at 63 bytes.
  const names = [...PREPARED_LIVE_QUERIES.values()];
  assert.equal(new Set(names).size, names.length);
  // The map is keyed by text, so two builders yielding one text would drop a
  // name: 4 fixed queries plus notified, head and confirmation per event type.
  assert.equal(names.length, 4 + 3 * EVENT_TYPES.length);
  for (const name of names) assert(Buffer.byteLength(name) <= 63, name);
});

void it('times out stalled replica connections', async (context) => {
  context.mock.method(Socket.prototype, 'connect', function () {
    return this;
  });
  const { DbService } = await import('./db.service.js');
  const db = new DbService();
  context.after(() => db.close());

  const started = Date.now();
  await assert.rejects(db.query('SELECT 1'), /connection timeout/i);
  const duration = Date.now() - started;
  assert(duration >= 1_000);
  assert(duration < 3_000);
});

void it('bounds unfinished GraphQL database work independently of HTTP clients', async (context) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  context.mock.method(pg.Pool.prototype, 'query', async () => {
    await held;
    return { rowCount: 0, rows: [] };
  });
  const { DbService, MAX_PENDING_GRAPHQL_QUERIES } =
    await import('./db.service.js');
  const db = new DbService();
  context.after(() => db.close());

  const pending = Array.from({ length: MAX_PENDING_GRAPHQL_QUERIES }, () =>
    db.query('SELECT 1'),
  );
  await assert.rejects(
    db.query('SELECT rejected'),
    /database query capacity exceeded/i,
  );
  release();
  await Promise.all(pending);
  assert.deepEqual(await db.query('SELECT recovered'), []);
});

void it('bounds the validator pool and times out queued acquisition independently of the live pool', async (context) => {
  context.mock.method(Socket.prototype, 'connect', function () {
    return this;
  });
  const { DbService } = await import('./db.service.js');
  const { databaseGauges } = await import('../metrics.js');
  const db = new DbService();
  context.after(() => db.close());
  const queries = Array.from({ length: 6 }, () =>
    db.queryValidator('SELECT 1'),
  );
  db.collectMetrics();
  const value = async (
    gauge: Gauge<string>,
    labels: Record<string, string>,
  ): Promise<number> => {
    const sample = (await gauge.get()).values.find((candidate) =>
      isDeepStrictEqual(candidate.labels, labels),
    );
    assert(sample, JSON.stringify(labels));
    return sample.value;
  };
  const total = async (pool: string) =>
    (await value(databaseGauges.poolConnections, { pool, state: 'active' })) +
    (await value(databaseGauges.poolConnections, { pool, state: 'idle' }));
  assert.equal(
    await value(databaseGauges.poolConnectionLimit, { pool: 'validator' }),
    5,
  );
  assert.equal(
    await value(databaseGauges.poolConnections, {
      pool: 'validator',
      state: 'active',
    }),
    5,
  );
  assert.equal(
    await value(databaseGauges.poolConnections, {
      pool: 'validator',
      state: 'idle',
    }),
    0,
  );
  assert.equal(
    await value(databaseGauges.poolWaitingRequests, { pool: 'validator' }),
    1,
  );
  assert.equal(await total('live'), 0);
  const results = await Promise.allSettled(queries);
  for (const result of results) {
    assert(result.status === 'rejected');
    assert(result.reason instanceof Error);
    assert.match(result.reason.message, /timeout/i);
  }
});

void it('fails startup on false or missing stream schema checks', async (context) => {
  let schema: Record<string, boolean> = {};
  context.mock.method(pg.Pool.prototype, 'query', () =>
    Promise.resolve({ rowCount: 1, rows: [schema] }),
  );
  context.mock.method(pg.Pool.prototype, 'end', () => Promise.resolve());
  const { DbService } = await import('./db.service.js');
  for (const name of Object.keys(readyEventStreamSchema)) {
    for (const missing of [false, true]) {
      schema = { ...readyEventStreamSchema, [name]: false };
      if (missing) delete schema[name];
      const db = new DbService();
      try {
        await assert.rejects(db.start(), new RegExp(name));
      } finally {
        await db.close();
      }
    }
  }
});

void it('closes both pools even when listener shutdown throws', async (context) => {
  const closed: string[] = [];
  context.mock.method(pg.Client.prototype, 'connect', async () => {});
  context.mock.method(pg.Client.prototype, 'query', async () => ({ rows: [] }));
  context.mock.method(pg.Client.prototype, 'end', () => {
    closed.push('listener');
    throw new Error('listener shutdown failed');
  });
  context.mock.method(pg.Pool.prototype, 'query', async () => ({ rows: [] }));
  context.mock.method(pg.Pool.prototype, 'end', async function (this: pg.Pool) {
    closed.push(this.options.connectionString);
  });
  const { DbService } = await import('./db.service.js');
  const db = new DbService();
  await db.listen(['scraper_event'], () => {}, assert.fail);
  await db.query('SELECT 1');
  await db.queryLive('SELECT 1');
  await db.queryValidator('SELECT 1');
  await assert.rejects(db.close(), /listener shutdown failed/);
  assert.deepEqual(closed, [
    'listener',
    process.env.DATABASE_URL,
    process.env.DATABASE_URL,
    process.env.DATABASE_READ_REPLICA_URL,
  ]);
});

void it('issues LISTEN statements one at a time on the listener client', async (context) => {
  const queries: string[] = [];
  let active = 0;
  let maxActive = 0;
  context.mock.method(pg.Client.prototype, 'connect', async () => {});
  context.mock.method(pg.Client.prototype, 'query', async (sql: string) => {
    queries.push(sql);
    maxActive = Math.max(maxActive, ++active);
    await setImmediate();
    active--;
    return { rows: [] };
  });
  context.mock.method(pg.Client.prototype, 'end', async () => {});
  const { DbService } = await import('./db.service.js');
  const db = new DbService();
  const stop = await db.listen(['a', 'b', 'c'], () => {}, assert.fail);
  assert.deepEqual(queries, ['LISTEN "a"', 'LISTEN "b"', 'LISTEN "c"']);
  assert.equal(maxActive, 1);
  await stop();
});

void it('drops a listener whose connection stops answering', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const queries: string[] = [];
  let ended = 0;
  context.mock.method(pg.Client.prototype, 'connect', async () => {});
  context.mock.method(pg.Client.prototype, 'query', async (sql: string) => {
    queries.push(sql);
    if (sql === 'SELECT 1') throw new Error('Query read timeout');
    return { rows: [] };
  });
  context.mock.method(pg.Client.prototype, 'end', async () => {
    ended++;
  });
  const { DbService } = await import('./db.service.js');
  const db = new DbService();
  const disconnects: unknown[] = [];
  await db.listen(
    ['a'],
    () => {},
    (error) => disconnects.push(error),
  );
  context.mock.timers.tick(30_000);
  await setImmediate();
  assert.deepEqual(queries, ['LISTEN "a"', 'SELECT 1']);
  assert.equal(disconnects.length, 1);
  assert.match(String(disconnects[0]), /Query read timeout/);
  assert.equal(ended, 1);
  // A dropped listener is not probed again.
  context.mock.timers.tick(60_000);
  await setImmediate();
  assert.equal(queries.length, 2);
});

void it('rejects a listener whose connection fails during setup', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const queries: string[] = [];
  context.mock.method(pg.Client.prototype, 'connect', async () => {});
  context.mock.method(
    pg.Client.prototype,
    'query',
    async function (this: pg.Client, sql: string) {
      queries.push(sql);
      // The error lands with the last LISTEN's response.
      this.emit('error', new Error('terminating connection'));
      return { rows: [] };
    },
  );
  context.mock.method(pg.Client.prototype, 'end', async () => {});
  const { DbService } = await import('./db.service.js');
  const db = new DbService();
  const disconnects: unknown[] = [];
  await assert.rejects(
    db.listen(
      ['a'],
      () => {},
      (error) => disconnects.push(error),
    ),
    /Listener disconnected during setup/,
  );
  assert.equal(disconnects.length, 1);
  context.mock.timers.tick(60_000);
  await setImmediate();
  assert.deepEqual(queries, ['LISTEN "a"']);
});

void it('drops a listener whose probe never returns', async (context) => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const queries: string[] = [];
  let ended = 0;
  context.mock.method(pg.Client.prototype, 'connect', async () => {});
  context.mock.method(pg.Client.prototype, 'query', (sql: string) => {
    queries.push(sql);
    return sql === 'SELECT 1'
      ? new Promise(() => {})
      : Promise.resolve({ rows: [] });
  });
  context.mock.method(pg.Client.prototype, 'end', async () => {
    ended++;
  });
  const { DbService } = await import('./db.service.js');
  const db = new DbService();
  const disconnects: unknown[] = [];
  await db.listen(
    ['a'],
    () => {},
    (error) => disconnects.push(error),
  );
  context.mock.timers.tick(30_000);
  await setImmediate();
  assert.equal(disconnects.length, 0);
  context.mock.timers.tick(30_000);
  await setImmediate();
  assert.deepEqual(queries, ['LISTEN "a"', 'SELECT 1']);
  assert.equal(disconnects.length, 1);
  assert.match(String(disconnects[0]), /probe timed out/);
  assert.equal(ended, 1);
});
