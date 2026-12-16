import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { it } from 'node:test';

import pg from 'pg';

const connectionString = process.env.SCRAPER_TEST_DATABASE_URL;

// Edit only the query string: node-pg accepts URLs that `new URL` rejects.
function withOptions(url: string, options: string): string {
  const split = url.indexOf('?');
  const params = new URLSearchParams(split < 0 ? '' : url.slice(split + 1));
  params.set('options', options);
  return `${split < 0 ? url : url.slice(0, split)}?${params}`;
}

void it(
  'runs every named live statement on PostgreSQL with generic plans',
  { skip: !connectionString },
  async (context) => {
    assert(connectionString);
    const schema = `named_live_${process.pid}`;
    const admin = new pg.Client({ connectionString });
    await admin.connect();
    context.after(async () => {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    });
    // Pool sessions can't see TEMP tables, so the fixture is a scratch schema.
    await admin.query(`
      CREATE SCHEMA ${schema};
      SET search_path = ${schema};
      CREATE TABLE domain(id integer PRIMARY KEY, chain_id bigint, name text);
      CREATE TABLE scraper_head(domain integer PRIMARY KEY, head_height bigint,
        indexed_height bigint, confirmed_height bigint, healthy boolean, halted boolean,
        mailbox bytea, merkle_tree_hook bytea, interchain_gas_paymaster bytea);
      CREATE TABLE scraper_checkpoint(domain integer, height bigint, hash bytea,
        PRIMARY KEY(domain, height));
      CREATE TABLE block(id bigint, domain integer, hash bytea, height bigint, timestamp timestamp);
      CREATE TABLE "transaction"(id bigint, block_id bigint, hash bytea, gas_limit numeric,
        max_priority_fee_per_gas numeric, max_fee_per_gas numeric, gas_price numeric,
        effective_gas_price numeric, nonce bigint, sender bytea, recipient bytea,
        gas_used numeric, cumulative_gas_used numeric);
      CREATE TABLE raw_message_dispatch(id bigint, msg_id bytea, nonce integer,
        origin_domain integer, destination_domain integer, time_created timestamp,
        sender bytea, recipient bytea, origin_mailbox bytea, origin_tx_hash bytea,
        origin_block_hash bytea, origin_block_height bigint, msg_body bytea);
      CREATE TABLE message(id bigint, msg_id bytea, nonce integer, origin integer,
        destination integer, time_created timestamp, sender bytea, recipient bytea,
        origin_mailbox bytea, origin_tx_id bigint, msg_body bytea);
      CREATE TABLE delivered_message(id bigint, msg_id bytea, domain integer,
        time_created timestamp, destination_mailbox bytea, destination_tx_id bigint,
        block_number bigint, block_hash bytea, transaction_hash bytea, sequence bigint);
      CREATE TABLE gas_payment(id bigint, time_created timestamp, msg_id bytea,
        domain integer, payment numeric, gas_amount numeric, tx_id bigint, log_index bigint,
        origin integer, destination integer, interchain_gas_paymaster bytea, sequence bigint,
        block_number bigint, block_hash bytea, transaction_hash bytea);
      CREATE TABLE merkle_tree_insertion(id bigint PRIMARY KEY, domain integer,
        merkle_tree_hook bytea, leaf_index bigint, message_id bytea, block_number bigint,
        block_hash bytea);
      CREATE VIEW confirmed_raw_message_dispatch AS SELECT * FROM raw_message_dispatch;
      CREATE VIEW confirmed_delivered_message AS SELECT * FROM delivered_message;
      CREATE VIEW confirmed_gas_payment AS SELECT * FROM gas_payment;
      CREATE VIEW confirmed_merkle_tree_insertion AS SELECT * FROM merkle_tree_insertion;
      INSERT INTO domain VALUES (1, 1, 'one');
      INSERT INTO scraper_head VALUES (1, 12, 12, 10, true, false,
        decode(repeat('11',20),'hex'), decode(repeat('22',20),'hex'), decode(repeat('33',20),'hex'));
      INSERT INTO scraper_checkpoint VALUES (1, 10, decode(repeat('ab',32),'hex'));
      INSERT INTO merkle_tree_insertion VALUES (1, 1, decode(repeat('22',20),'hex'), 0,
        decode(repeat('aa',32),'hex'), 7, decode(repeat('ab',32),'hex'));
    `);
    await admin.query(
      readFileSync(
        new URL('../live/fixtures/message-view.sql', import.meta.url),
        'utf8',
      ).replaceAll('CREATE TEMP VIEW', 'CREATE VIEW'),
    );

    // Generic plans from the first execution surface parameter type and plan
    // problems that custom plans would hide for the first five calls.
    process.env.DATABASE_URL = withOptions(
      connectionString,
      `-c search_path=${schema} -c plan_cache_mode=force_generic_plan`,
    );
    process.env.DATABASE_READ_REPLICA_URL = process.env.DATABASE_URL;
    const { DbService } = await import('./db.service.js');
    const { EventStore, PREPARED_LIVE_QUERIES } =
      await import('../live/event-store.js');
    const { EVENT_TYPES } = await import('../live/protocol.js');
    // A spy without an implementation still calls the real query.
    const query = context.mock.method(pg.Pool.prototype, 'query');
    const db = new DbService();
    context.after(() => db.close());
    const store = new EventStore(db);
    const drain = async (rows: AsyncIterable<unknown>) => {
      for await (const _ of rows);
    };
    // Twice, so each statement also runs from the backend's cached plan.
    for (let round = 0; round < 2; round++) {
      await store.canonicalMessages([`\\x${'01'.repeat(32)}`]);
      await store.messageFacts([`\\x${'01'.repeat(32)}`]);
      await store.confirmationSnapshots(new Map([[0, new Set([1])]]));
      await drain(store.messageChanges(1, [0n, 0, 0n], 12n));
      for (const eventType of EVENT_TYPES) {
        await store.notifiedEvents(eventType, ['1']);
        await drain(store.headEvents(eventType, 1, 0n, 12n));
        await drain(
          store.confirmationEventRows(eventType, 1, [0n, 0, 0n], 12n),
        );
      }
    }
    const named = new Set(
      query.mock.calls.flatMap(({ arguments: [config] }) =>
        typeof config === 'object' && config && 'name' in config
          ? [String(config.name)]
          : [],
      ),
    );
    assert.deepEqual(
      [...named].sort(),
      [...PREPARED_LIVE_QUERIES.values()].sort(),
    );
  },
);
