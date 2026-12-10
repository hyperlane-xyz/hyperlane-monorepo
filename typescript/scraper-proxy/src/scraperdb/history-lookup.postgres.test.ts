import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

import pg from 'pg';

import { LOOKUP_PLAN_COST, ScraperDbService } from './scraperdb.service.js';
import type { SelectArgs } from './sql.js';

const connectionString = process.env.SCRAPER_TEST_DATABASE_URL;

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Total Cost': number;
  Plans?: PlanNode[];
};
const nodes = (plan: PlanNode): PlanNode[] => [
  plan,
  ...(plan.Plans ?? []).flatMap(nodes),
];

const FRONTIER_DOMAINS = 2_000;

// Lookups skip the EXPLAIN admission and are charged LOOKUP_PLAN_COST, plus one
// per frontier domain on the provisional path. Pin why that is safe: with the
// production indexes, each lookup reaches its rows through an index and its
// estimate stays below that charge.
void it(
  'plans exact identifier lookups through indexes below their charge',
  { skip: !connectionString },
  async () => {
    const db = new pg.Client({ connectionString });
    await db.connect();
    try {
      await db.query(`
        CREATE TEMP TABLE domain(id integer PRIMARY KEY, chain_id bigint, name text);
        CREATE TEMP TABLE scraper_head(domain integer PRIMARY KEY, confirmed_height bigint,
          head_height bigint, indexed_height bigint);
        CREATE TEMP TABLE raw_message_dispatch(id bigint PRIMARY KEY, msg_id bytea, nonce integer,
          origin_domain integer, destination_domain integer, time_created timestamp,
          sender bytea, recipient bytea, origin_mailbox bytea, origin_tx_hash bytea,
          origin_block_hash bytea, origin_block_height bigint, msg_body bytea);
        CREATE TEMP TABLE block(id bigint PRIMARY KEY, domain integer, hash bytea UNIQUE,
          height bigint, timestamp timestamp);
        CREATE TEMP TABLE "transaction"(id bigint PRIMARY KEY, block_id bigint, hash bytea UNIQUE,
          gas_limit numeric, max_priority_fee_per_gas numeric, max_fee_per_gas numeric,
          gas_price numeric, effective_gas_price numeric, nonce bigint, sender bytea,
          recipient bytea, gas_used numeric, cumulative_gas_used numeric);
        CREATE TEMP TABLE message(id bigint PRIMARY KEY, msg_id bytea, nonce integer,
          origin integer, destination integer, time_created timestamp, sender bytea,
          recipient bytea, origin_mailbox bytea, origin_tx_id bigint, msg_body bytea);
        CREATE TEMP TABLE delivered_message(id bigint PRIMARY KEY, msg_id bytea, domain integer,
          time_created timestamp, destination_mailbox bytea, destination_tx_id bigint,
          block_number bigint, block_hash bytea, transaction_hash bytea);
        CREATE TEMP TABLE gas_payment(id bigint PRIMARY KEY, msg_id bytea, domain integer,
          payment numeric, gas_amount numeric, block_number bigint);
        CREATE INDEX ON block USING btree (domain, height);
        CREATE INDEX ON "transaction" USING hash (hash);
        CREATE INDEX ON "transaction" (block_id);
        CREATE INDEX ON "transaction" USING hash (sender);
        CREATE INDEX ON message USING hash (msg_id);
        CREATE INDEX ON message USING hash (origin_tx_id);
        CREATE INDEX ON message USING hash (sender);
        CREATE INDEX ON message USING hash (recipient);
        CREATE INDEX ON delivered_message USING hash (msg_id);
        CREATE INDEX ON delivered_message (destination_tx_id);
        CREATE INDEX ON gas_payment USING hash (msg_id);
        CREATE INDEX ON gas_payment (domain, block_number);
        CREATE INDEX ON delivered_message (domain, block_number);
        CREATE INDEX ON raw_message_dispatch USING hash (msg_id);
        CREATE INDEX ON raw_message_dispatch (origin_domain, origin_block_height);
        CREATE TEMP VIEW confirmed_delivered_message AS SELECT * FROM delivered_message e
          WHERE e.block_number IS NULL OR e.block_number <= COALESCE((SELECT h.confirmed_height
            FROM scraper_head h WHERE h.domain = e.domain), 9223372036854775807);
        CREATE TEMP VIEW confirmed_gas_payment AS SELECT * FROM gas_payment e
          WHERE e.block_number IS NULL OR e.block_number <= COALESCE((SELECT h.confirmed_height
            FROM scraper_head h WHERE h.domain = e.domain), 9223372036854775807);
        INSERT INTO domain SELECT d, d, 'chain' || d FROM generate_series(1, 20) d;
        INSERT INTO scraper_head SELECT d, 1000000, 1000010, 1000010
          FROM generate_series(1, ${FRONTIER_DOMAINS}) d;
        INSERT INTO block SELECT k, k % 20 + 1, sha256(('b' || k)::bytea), k, now()
          FROM generate_series(1, 40000) k;
        INSERT INTO "transaction"(id, block_id, hash, sender)
          SELECT k, k, sha256(('t' || k)::bytea), substring(sha256(('s' || k % 50)::bytea) FROM 1 FOR 20)
          FROM generate_series(1, 40000) k;
        -- Messages 10001-10500 share one origin and one destination
        -- transaction, like a batched dispatch and delivery.
        INSERT INTO message SELECT k, sha256(('m' || k)::bytea), k, k % 20 + 1, (k + 1) % 20 + 1,
          now(), substring(sha256(('s' || k % 50)::bytea) FROM 1 FOR 20),
          substring(sha256(('r' || k % 50)::bytea) FROM 1 FOR 20), NULL,
          CASE WHEN k BETWEEN 10001 AND 10500 THEN 10001 ELSE k END, NULL
          FROM generate_series(1, 20000) k;
        INSERT INTO raw_message_dispatch SELECT k, sha256(('m' || k)::bytea), k, k % 20 + 1,
          (k + 1) % 20 + 1, now(), NULL, NULL, NULL, sha256(('t' || k)::bytea),
          sha256(('b' || k)::bytea), k, NULL FROM generate_series(1, 20000) k;
        INSERT INTO delivered_message SELECT k, sha256(('m' || k)::bytea), (k + 1) % 20 + 1,
          now(), NULL, CASE WHEN k BETWEEN 10001 AND 10500 THEN 30001 ELSE 20000 + k END,
          k, NULL, NULL FROM generate_series(1, 20000) k;
        INSERT INTO gas_payment SELECT k, sha256(('m' || k)::bytea), k % 20 + 1, 1, 1, k
          FROM generate_series(1, 20000) k;
        -- A near-head payment and delivery for one message, inside both
        -- provisional windows: the union projects a row, and the snapshot
        -- lists the message once.
        INSERT INTO gas_payment VALUES (20001, sha256('m777'::bytea), 18, 1, 1, 1000005);
        INSERT INTO delivered_message VALUES (20001, sha256('m777'::bytea), 19, now(), NULL,
          20777, 1000005, NULL, NULL);
      `);
      await db.query(
        readFileSync(
          new URL('../live/fixtures/message-view.sql', import.meta.url),
          'utf8',
        ),
      );
      // PostgreSQL does not auto-analyze temporary tables.
      await db.query(
        'ANALYZE domain, scraper_head, block, "transaction", raw_message_dispatch, message, delivered_message, gas_payment',
      );

      const statements: { sql: string; values: unknown[] }[] = [];
      const explained: string[] = [];
      // Each GraphQL operation gets its own service and planning budget.
      const newService = () =>
        new ScraperDbService({
          async query(sql, values = []) {
            if (sql.startsWith('EXPLAIN')) explained.push(sql);
            else statements.push({ sql, values });
            return (await db.query<Record<string, unknown>>(sql, values)).rows;
          },
        });
      const service = newService();
      const cost = async ({
        sql,
        values,
      }: {
        sql: string;
        values: unknown[];
      }) => {
        const [{ 'QUERY PLAN': document }] = (
          await db.query<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
            `EXPLAIN (FORMAT JSON) ${sql}`,
            values,
          )
        ).rows;
        return document[0].Plan;
      };
      const hash = async (sql: string) =>
        `\\x${(await db.query<{ hex: string }>(`SELECT encode(${sql}, 'hex') AS hex`)).rows[0].hex}`;
      const lookups = {
        id: '777',
        msg_id: await hash(`sha256('m777'::bytea)`),
        origin_tx_hash: await hash(`sha256('t777'::bytea)`),
        destination_tx_hash: await hash(`sha256('t20777'::bytea)`),
      };
      const orders: SelectArgs['order_by'][] = [
        { id: 'desc' },
        { nonce: 'asc' },
      ];
      const cases: [string, string, number][] = [
        ...Object.entries(lookups).map(
          ([column, value]): [string, string, number] => [column, value, 1],
        ),
        ['origin_tx_hash', await hash(`sha256('t10001'::bytea)`), 500],
        ['destination_tx_hash', await hash(`sha256('t30001'::bytea)`), 500],
      ];
      for (const [column, value, expected] of cases) {
        for (const order_by of orders) {
          statements.length = 0;
          const where = {
            [column]: { _eq: value },
            send_occurred_at: { _is_null: false },
          };
          const rows = await service.selectMessages({
            where,
            order_by,
            limit: 500,
          });
          assert.equal(rows.length, expected, column);
          await service.count('message_view', { where });
          assert.deepEqual(explained, [], 'lookups skip the estimate');
          for (const statement of statements) {
            const plan = await cost(statement);
            assert(
              plan['Total Cost'] < LOOKUP_PLAN_COST,
              `${column}: ${plan['Total Cost']}`,
            );
            const scanned = nodes(plan)
              .filter((node) => node['Node Type'] === 'Seq Scan')
              .map((node) => node['Relation Name']);
            assert.deepEqual(
              scanned.filter(
                (name) => name !== 'domain' && name !== 'scraper_head',
              ),
              [],
              column,
            );
          }
        }
      }

      // The provisional union is charged per frontier domain; its snapshot
      // keeps the estimate.
      for (const [column, value] of Object.entries(lookups)) {
        for (const confirmations of [0, 5]) {
          statements.length = 0;
          explained.length = 0;
          const rows = await newService().selectMessages({
            confirmations,
            where: { [column]: { _eq: value } },
            order_by: { id: 'desc' },
            limit: 500,
          });
          assert.deepEqual(
            rows.map((row) => row.is_provisional),
            [true],
            column,
          );
          assert.equal(explained.length, 1);
          assert.match(explained[0], /array_agg\(domain\)/);
          const union = statements[1];
          assert.match(union.sql, /projected_message/);
          const plan = await cost(union);
          assert(
            plan['Total Cost'] < LOOKUP_PLAN_COST + FRONTIER_DOMAINS,
            `provisional ${column}: ${plan['Total Cost']}`,
          );
        }
      }
    } finally {
      await db.end();
    }
  },
);
