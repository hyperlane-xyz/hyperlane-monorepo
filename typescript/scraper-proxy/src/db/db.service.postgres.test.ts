import assert from 'node:assert/strict';
import { it } from 'node:test';

import pg from 'pg';

const connectionString = process.env.SCRAPER_TEST_DATABASE_URL;

const SESSION_QUERY = `SELECT pg_backend_pid() AS pid,
  current_setting('max_parallel_workers_per_gather') AS workers,
  current_setting('jit') AS jit,
  current_setting('search_path') AS search_path`;

type Session = {
  jit: string;
  pid: number;
  search_path: string;
  workers: string;
};

// Edit only the query string: node-pg accepts URLs that `new URL` rejects.
function withOptions(url: string, options: string): string {
  const split = url.indexOf('?');
  const params = new URLSearchParams(split < 0 ? '' : url.slice(split + 1));
  params.set('options', options);
  return `${split < 0 ? url : url.slice(0, split)}?${params}`;
}

void it(
  'sets live session flags before the first query on each new live client',
  { skip: !connectionString },
  async (context) => {
    assert(connectionString);
    // Startup options turn both flags on whatever the server defaults are, so
    // only the live hook can turn them off. The URL's own search_path must
    // survive alongside the live flags.
    const startup =
      '-c search_path=pg_catalog -c max_parallel_workers_per_gather=1 -c jit=on';
    process.env.DATABASE_URL = withOptions(connectionString, startup);
    process.env.DATABASE_READ_REPLICA_URL = process.env.DATABASE_URL;
    const { DbService } = await import('./db.service.js');

    const db = new DbService();
    context.after(() => db.close());
    // Concurrent first queries each open a fresh client and run as its first
    // query.
    const [live, validator, replica] = await Promise.all(
      [
        db.queryLive.bind(db),
        db.queryValidator.bind(db),
        db.query.bind(db),
      ].map((query) =>
        Promise.all(
          Array.from({ length: 3 }, () => query<Session>(SESSION_QUERY)),
        ),
      ),
    );
    for (const sessions of [live, validator]) {
      const rows = sessions.flat();
      assert.equal(new Set(rows.map(({ pid }) => pid)).size, 3);
      for (const { jit, search_path, workers } of rows)
        assert.deepEqual(
          { jit, search_path, workers },
          { jit: 'off', search_path: 'pg_catalog', workers: '0' },
        );
    }
    const replicaRows = replica.flat();
    assert.equal(new Set(replicaRows.map(({ pid }) => pid)).size, 3);
    for (const { jit, search_path, workers } of replicaRows)
      assert.deepEqual(
        { jit, search_path, workers },
        { jit: 'on', search_path: 'pg_catalog', workers: '1' },
      );
  },
);
