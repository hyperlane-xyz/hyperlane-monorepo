import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import pg from 'pg';
import {
  GenericContainer,
  type StartedTestContainer,
  Wait,
} from 'testcontainers';

import { assert, retryAsync } from '@hyperlane-xyz/utils';

// Must match the image pre-pulled in .github/workflows/ccip-server-e2e-test.yml.
const POSTGRES_IMAGE = 'postgres:17-alpine';

const POSTGRES_PORT = 5432;
const POSTGRES_USER = 'postgres';
const POSTGRES_PASSWORD = 'postgres';
const POSTGRES_DB = 'ccip_e2e';
// Three attempts with 5 s and 10 s backoff take at most 3 * 45 + 15 = 150 s,
// inside the 180 s hook timeout in .mocharc.e2e.json.
const STARTUP_TIMEOUT_MS = 45_000;
const START_ATTEMPTS = 3;
const START_RETRY_MS = 5_000;
// The image's init script restarts the server once, so the ready line is
// logged twice before the final server accepts connections.
const READY_LOG = /database system is ready to accept connections/;
const READY_LOG_TIMES = 2;

const MIGRATIONS_DIR = new URL('../../prisma/migrations/', import.meta.url);
const MIGRATION_FILE = 'migration.sql';

export interface PostgresContainer {
  container: StartedTestContainer;
  databaseUrl: string;
}

export async function startPostgresContainer(): Promise<PostgresContainer> {
  const container = await retryAsync(
    () =>
      new GenericContainer(POSTGRES_IMAGE)
        .withEnvironment({
          POSTGRES_USER,
          POSTGRES_PASSWORD,
          POSTGRES_DB,
        })
        .withExposedPorts(POSTGRES_PORT)
        .withWaitStrategy(
          Wait.forAll([
            Wait.forLogMessage(READY_LOG, READY_LOG_TIMES),
            Wait.forListeningPorts(),
          ]),
        )
        .withStartupTimeout(STARTUP_TIMEOUT_MS)
        .start(),
    START_ATTEMPTS,
    START_RETRY_MS,
  );
  const host = container.getHost();
  const port = container.getMappedPort(POSTGRES_PORT);
  return {
    container,
    databaseUrl: `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${host}:${port}/${POSTGRES_DB}`,
  };
}

/** Applies the Prisma migration files, in name order, as one transaction. */
export async function applyMigrations(databaseUrl: string): Promise<void> {
  const entries = await readdir(MIGRATIONS_DIR, { withFileTypes: true });
  const migrationNames = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  assert(
    migrationNames.length > 0,
    `No migrations found in ${fileURLToPath(MIGRATIONS_DIR)}`,
  );
  const migrationScripts = await Promise.all(
    migrationNames.map((name) =>
      readFile(new URL(`${name}/${MIGRATION_FILE}`, MIGRATIONS_DIR), 'utf8'),
    ),
  );

  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    // The files are sent as a single multi-statement query, which Postgres
    // runs as one transaction, so either every migration applies or none
    // does; unlike `prisma migrate deploy` (each statement in autocommit), a
    // migration that cannot run inside a transaction (e.g.
    // `CREATE INDEX CONCURRENTLY`) fails here and needs handling.
    await client.query(migrationScripts.join('\n'));
  } finally {
    await client.end();
  }
}
