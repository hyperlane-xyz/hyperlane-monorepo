import { config } from '../config.js';
import type { DbService } from '../db/db.service.js';
import { quoteIdentifier as q, tables } from '../scraperdb/tables.js';
import {
  type ConfirmationHead,
  type ConfirmationRow,
  type Position,
  type LiveStartBoundary,
  type EventType,
  EVENT_TYPES,
  displayAddress,
  endOfHeight,
  parseOptionalBlockHash,
  parseDatabaseDomain,
  parseId,
  signedUint32,
} from './protocol.js';
import { LIVE_MESSAGE_FACTS_QUERY } from './provisional-message.js';
import { collectMessageFacts, type FactRow } from './message-facts.js';

const GAS_PAYMENT_TRANSACTION = 'event_transaction';
const GAS_PAYMENT_BLOCK = 'event_block';
const CANONICAL_MESSAGE_COLUMNS = tables.message_view.columns
  .filter((column) => column !== 'is_provisional')
  .map(q)
  .join(', ');

export type Row = Record<string, unknown>;
type NotifiedRow = Row & { notification_id: number | string };
type Stream = {
  columns: readonly string[];
  domain: string;
  sequence?: string;
  table: string;
};
function stream(
  table: string,
  domain: string,
  columns: readonly string[],
  sequence?: string,
): Stream {
  return {
    columns,
    domain,
    sequence,
    table,
  };
}

export const STREAMS: Record<EventType, Stream> = {
  dispatch: stream(
    'confirmed_raw_message_dispatch',
    'origin_domain',
    tables.raw_message_dispatch.columns,
    'nonce',
  ),
  delivery: stream(
    'confirmed_delivered_message',
    'domain',
    'time_created msg_id domain destination_mailbox destination_tx_id sequence'.split(
      ' ',
    ),
  ),
  gas_payment: stream(
    'confirmed_gas_payment',
    'domain',
    'id time_created domain msg_id payment gas_amount tx_id log_index origin destination interchain_gas_paymaster sequence'.split(
      ' ',
    ),
  ),
  merkle_tree_insertion: stream(
    'confirmed_merkle_tree_insertion',
    'domain',
    'domain merkle_tree_hook leaf_index message_id block_number'.split(' '),
    'leaf_index',
  ),
};

const EVENT_DOMAIN_COLUMNS: Record<EventType, readonly string[]> = {
  delivery: ['domain'],
  dispatch: ['origin_domain', 'destination_domain'],
  gas_payment: ['domain', 'origin', 'destination'],
  merkle_tree_insertion: ['domain'],
};

export type MessageChange = { height: bigint; id: string };

const LIVE_START_COLUMNS = `encode(c.hash, 'hex') AS hash,
  encode(h.mailbox, 'hex') AS mailbox,
  encode(h.merkle_tree_hook, 'hex') AS merkle_tree_hook,
  encode(h.interchain_gas_paymaster, 'hex') AS interchain_gas_paymaster`;

function perEventType(
  build: (eventType: EventType) => string,
): Record<EventType, string> {
  return {
    dispatch: build('dispatch'),
    delivery: build('delivery'),
    gas_payment: build('gas_payment'),
    merkle_tree_insertion: build('merkle_tree_insertion'),
  };
}

function eventHeight(eventType: EventType): string {
  return q(eventType === 'dispatch' ? 'origin_block_height' : 'block_number');
}

const CANONICAL_MESSAGES_QUERY = `SELECT ${CANONICAL_MESSAGE_COLUMNS} FROM "message_view" WHERE "msg_id" = ANY($1::bytea[]) AND "send_occurred_at" IS NOT NULL`;

const NOTIFIED_EVENTS_QUERY = perEventType((eventType) => {
  const { projection, joins } = eventQueryParts(eventType);
  return `SELECT "event_row"."id" AS "notification_id", ${projection} FROM ${q(STREAMS[eventType].table)} AS "event_row"${joins} WHERE "event_row"."id" = ANY($1::bigint[]) ORDER BY "event_row"."id" ASC`;
});

// Custom agent streams take their position and block identity from the same
// snapshot. Checkpoints can be sparse (e.g. skipped slots): start at the last
// retained checkpoint at or below the requested confirmation frontier.
const CONFIRMATION_SNAPSHOTS_QUERY = `SELECT h.domain, h.head_height, h.indexed_height, h.confirmed_height,
                  requested.confirmations, c.height::text AS height, ${LIVE_START_COLUMNS}
           FROM unnest($1::integer[], $2::bigint[]) requested(domain, confirmations)
           JOIN scraper_head h ON h.domain=requested.domain
           LEFT JOIN LATERAL (
             SELECT height, hash FROM scraper_checkpoint
             WHERE domain=h.domain AND height<=LEAST(h.indexed_height,h.head_height-requested.confirmations)
             ORDER BY height DESC LIMIT 1
           ) c ON h.healthy AND NOT h.halted`;

// One page reader serves head (confirmed) and confirmation (provisional)
// events, so each event type has two fixed texts.
function eventPagesQuery(eventType: EventType, confirmed: boolean): string {
  const stream = STREAMS[eventType];
  const table = confirmed
    ? stream.table
    : stream.table.replace('confirmed_', '');
  const height = eventHeight(eventType);
  const { projection, joins } = eventQueryParts(eventType);
  // Provisional Merkle writes need block identity for reconnect/reorg checks.
  // Keep the canonical wire projection compatible with existing validators.
  const blockHash =
    !confirmed && eventType === 'merkle_tree_insertion'
      ? ', event_row.block_hash'
      : '';
  // Head reads start at endOfHeight(after). Without an id in the height
  // index, the row comparison alone also scans every row at `after`.
  const floor = confirmed ? ` AND ${height}>$6::bigint` : '';
  return `/* ${confirmed ? 'head_events' : 'confirmation_events'} */ SELECT ${projection}${blockHash}, event_row.id AS frontier_id, event_row.${height} AS frontier_height
         FROM (SELECT * FROM ${q(table)} WHERE ${q(stream.domain)}=$1
           AND (${height}, id)>($2::bigint,$3::bigint)${floor} AND ${height}<=$4::bigint
           ORDER BY ${height}, id LIMIT $5) event_row${joins}
         ORDER BY event_row.${height}, event_row.id`;
}

const HEAD_EVENTS_QUERY = perEventType((eventType) =>
  eventPagesQuery(eventType, true),
);
const CONFIRMATION_EVENTS_QUERY = perEventType((eventType) =>
  eventPagesQuery(eventType, false),
);

// Each arm applies the cursor and limit itself, so a page reads at most
// three batches instead of every row left in the range.
const MESSAGE_CHANGES_QUERY = `/* confirmation_messages */ SELECT * FROM (
          (SELECT origin_block_height AS height, 0 AS source, id, msg_id FROM raw_message_dispatch
            WHERE origin_domain=$1 AND origin_block_height>=$2::bigint AND origin_block_height<=$5::bigint
              AND (origin_block_height,0,id)>($2::bigint,$3::integer,$4::bigint)
            ORDER BY origin_block_height, id LIMIT $6)
          UNION ALL (SELECT block_number, 1, id, msg_id FROM delivered_message
            WHERE domain=$1 AND block_number>=$2::bigint AND block_number<=$5::bigint
              AND (block_number,1,id)>($2::bigint,$3::integer,$4::bigint)
            ORDER BY block_number, id LIMIT $6)
          UNION ALL (SELECT block_number, 2, id, msg_id FROM gas_payment
            WHERE domain=$1 AND block_number>=$2::bigint AND block_number<=$5::bigint
              AND (block_number,2,id)>($2::bigint,$3::integer,$4::bigint)
            ORDER BY block_number, id LIMIT $6)
        ) changes ORDER BY height, source, id LIMIT $6`;

/**
 * Fixed live SQL texts that run as named prepared statements, keyed by text.
 * A backend then parses each once and may keep a generic plan, which forced
 * generic vs custom checks found no slower on skewed domains and ids. Names
 * are never deallocated (about 3 MB per backend with all of them used), so
 * value-skewed or user-built SQL must stay off this list.
 */
export const PREPARED_LIVE_QUERIES: ReadonlyMap<string, string> = new Map([
  [CANONICAL_MESSAGES_QUERY, 'live_canonical_messages'],
  [CONFIRMATION_SNAPSHOTS_QUERY, 'live_confirmation_snapshots'],
  [LIVE_MESSAGE_FACTS_QUERY, 'live_message_facts'],
  [MESSAGE_CHANGES_QUERY, 'live_message_changes'],
  ...EVENT_TYPES.flatMap((eventType): [string, string][] => [
    [NOTIFIED_EVENTS_QUERY[eventType], `live_notified_${eventType}`],
    [HEAD_EVENTS_QUERY[eventType], `live_head_${eventType}`],
    [
      CONFIRMATION_EVENTS_QUERY[eventType],
      `live_confirmation_events_${eventType}`,
    ],
  ]),
]);

/** Database reads for live event and message publication. */
export class EventStore {
  constructor(private readonly db: Pick<DbService, 'queryLive'>) {}

  async domainExists(domain: number): Promise<boolean> {
    const rows = await this.db.queryLive<{ id: number }>(
      'SELECT id FROM domain WHERE id=$1',
      [signedUint32(domain)],
    );
    return rows.length > 0;
  }

  /** Read all event types' confirmed boundary in one primary-database snapshot. */
  async liveStartBoundaries(
    domains?: Set<number>,
  ): Promise<Map<number, LiveStartBoundary>> {
    const rows = await this.db.queryLive<Row>(
      `SELECT h.domain, c.height::text AS height, ${LIVE_START_COLUMNS}
       FROM scraper_head h JOIN scraper_checkpoint c
         ON c.domain=h.domain AND c.height=h.confirmed_height
       WHERE h.healthy AND NOT h.halted
         ${domains ? 'AND h.domain=ANY($1::integer[])' : ''}`,
      domains ? [[...domains].map(signedUint32)] : [],
    );
    const boundaries = new Map<number, LiveStartBoundary>();
    for (const row of rows) {
      const boundary = liveStartBoundary(row);
      if (boundary)
        boundaries.set(
          parseDatabaseDomain(row.domain, 'Invalid live-start domain'),
          boundary,
        );
    }
    return boundaries;
  }

  canonicalMessages(messageIds: string[]): Promise<Row[]> {
    return this.db.queryLive<Row>(CANONICAL_MESSAGES_QUERY, [messageIds]);
  }

  notifiedEvents(eventType: EventType, ids: string[]): Promise<NotifiedRow[]> {
    return this.db.queryLive<NotifiedRow>(NOTIFIED_EVENTS_QUERY[eventType], [
      ids,
    ]);
  }

  async *headEvents(
    eventType: EventType,
    domain: number,
    after: bigint,
    through: bigint,
  ): AsyncIterable<Row[]> {
    for await (const rows of this.eventPages(
      eventType,
      true,
      domain,
      endOfHeight(after),
      through,
    )) {
      const events = rows.map(
        ({ frontier_id: _id, frontier_height: _height, ...event }) => event,
      );
      events.sort((a, b) => compareRows(eventType, a, b));
      yield events;
    }
  }

  async messageHeads(domains?: Set<number>) {
    const rows = await this.db.queryLive<Row>(
      `SELECT domain, head_height, indexed_height, confirmed_height, encode(indexed_hash, 'hex') AS hash FROM scraper_head${domains ? ' WHERE domain=ANY($1::integer[])' : ''}`,
      domains ? [[...domains].map(signedUint32)] : [],
    );
    return new Map(
      rows.map((row) => [
        rowDomain(row, 'domain'),
        { ...confirmationHead(row), hash: parseOptionalBlockHash(row.hash) },
      ]),
    );
  }

  /** One snapshot for all requested domain/policy pairs, shared across event types. */
  async confirmationSnapshots(
    policies: Map<number, Set<number>>,
  ): Promise<Map<number, Map<number, ConfirmationHead>>> {
    const domains: number[] = [];
    const confirmations: number[] = [];
    const snapshots = new Map<number, Map<number, ConfirmationHead>>();
    for (const [policy, requestedDomains] of policies) {
      snapshots.set(policy, new Map());
      for (const domain of requestedDomains) {
        domains.push(signedUint32(domain));
        confirmations.push(policy);
      }
    }
    if (!domains.length) return snapshots;
    const rows = await this.db.queryLive<Row>(CONFIRMATION_SNAPSHOTS_QUERY, [
      domains,
      confirmations,
    ]);
    for (const row of rows) {
      const heads = snapshots.get(Number(row.confirmations));
      if (!heads) throw new Error('Unexpected confirmation policy');
      heads.set(
        parseDatabaseDomain(row.domain, 'Invalid head domain'),
        confirmationHead(row),
      );
    }
    return snapshots;
  }

  async *confirmationEventRows(
    eventType: EventType,
    domain: number,
    after: Position,
    through: bigint,
  ): AsyncIterable<ConfirmationRow> {
    for await (const rows of this.eventPages(
      eventType,
      false,
      domain,
      after,
      through,
    ))
      for (const { frontier_id, frontier_height, block_hash, ...row } of rows) {
        const height = parseId(frontier_height);
        yield {
          position: [height, 0, parseId(frontier_id)],
          message: {
            ...eventMessage(eventType, row),
            height: height.toString(),
            blockHash: block_hash,
          },
        };
      }
  }

  /** Pages of one domain's events after a (height, id) cursor, confirmed or not. */
  private async *eventPages(
    eventType: EventType,
    confirmed: boolean,
    domain: number,
    after: Position,
    through: bigint,
  ): AsyncIterable<Row[]> {
    const sql = (confirmed ? HEAD_EVENTS_QUERY : CONFIRMATION_EVENTS_QUERY)[
      eventType
    ];
    let [cursorHeight, , cursorId] = after;
    while (true) {
      const rows = await this.db.queryLive<Row>(sql, [
        signedUint32(domain),
        cursorHeight.toString(),
        cursorId.toString(),
        through.toString(),
        config.EVENT_STREAM_BATCH_SIZE,
        ...(confirmed ? [after[0].toString()] : []),
      ]);
      const last = rows.at(-1);
      if (!last) return;
      yield rows;
      if (rows.length < config.EVENT_STREAM_BATCH_SIZE) return;
      cursorHeight = parseId(last.frontier_height);
      cursorId = parseId(last.frontier_id);
    }
  }

  async *messageChanges(
    domain: number,
    after: Position,
    through: bigint,
  ): AsyncIterable<MessageChange[]> {
    let position = after;
    while (true) {
      const changes = await this.db.queryLive<{
        height: string;
        source: number;
        id: string;
        msg_id: string;
      }>(MESSAGE_CHANGES_QUERY, [
        signedUint32(domain),
        position[0].toString(),
        position[1],
        position[2].toString(),
        through.toString(),
        config.EVENT_STREAM_BATCH_SIZE,
      ]);
      if (!changes.length) return;
      const page = changes.map((change) => {
        position = [parseId(change.height), change.source, parseId(change.id)];
        return { height: position[0], id: change.msg_id };
      });
      yield page;
      if (changes.length < config.EVENT_STREAM_BATCH_SIZE) return;
    }
  }

  async messageFacts(ids: string[]) {
    const rows = await this.db.queryLive<FactRow>(LIVE_MESSAGE_FACTS_QUERY, [
      ids,
    ]);
    return collectMessageFacts(rows);
  }
}

function columns(stream: Stream): string {
  return stream.columns.map((column) => `"event_row".${q(column)}`).join(', ');
}

function gasPaymentColumns(stream: Stream): string {
  return [
    columns(stream),
    `COALESCE("event_row"."transaction_hash", ${q(GAS_PAYMENT_TRANSACTION)}."hash") AS "origin_tx_hash"`,
    `COALESCE("event_row"."block_hash", ${q(GAS_PAYMENT_BLOCK)}."hash") AS "origin_block_hash"`,
    `COALESCE("event_row"."block_number", ${q(GAS_PAYMENT_BLOCK)}."height") AS "origin_block_height"`,
  ].join(', ');
}

function gasPaymentMetadataJoins(): string {
  return ` LEFT JOIN "transaction" AS ${q(GAS_PAYMENT_TRANSACTION)} ON ${q(GAS_PAYMENT_TRANSACTION)}."id" = "event_row"."tx_id" LEFT JOIN "block" AS ${q(GAS_PAYMENT_BLOCK)} ON ${q(GAS_PAYMENT_BLOCK)}."id" = ${q(GAS_PAYMENT_TRANSACTION)}."block_id"`;
}

export function rowDomain(row: Row, column: string): number {
  return parseDatabaseDomain(row[column], `Invalid ${column} in event row`);
}

function eventData(eventType: EventType, row: Row): Row {
  let data = row;
  for (const column of EVENT_DOMAIN_COLUMNS[eventType]) {
    const domain = parseDatabaseDomain(
      data[column],
      `Invalid ${column} in event row`,
    );
    if (data[column] !== domain) data = { ...data, [column]: domain };
  }
  return data;
}

function rowSequence(eventType: EventType, row: Row): bigint | undefined {
  const sequence = STREAMS[eventType].sequence;
  return sequence ? parseId(row[sequence]) : undefined;
}

export function eventMessage(
  eventType: EventType,
  row: Row,
): Record<string, unknown> {
  return {
    type: 'event',
    eventType,
    domain: rowDomain(row, STREAMS[eventType].domain),
    data: eventData(eventType, row),
    sequence: rowSequence(eventType, row)?.toString(),
    rowId: eventType === 'gas_payment' ? parseId(row.id).toString() : undefined,
  };
}

export function compareRows(eventType: EventType, a: Row, b: Row): number {
  const left =
    eventType === 'gas_payment' ? parseId(a.id) : rowSequence(eventType, a);
  const right =
    eventType === 'gas_payment' ? parseId(b.id) : rowSequence(eventType, b);
  return left === undefined || right === undefined || left === right
    ? 0
    : left < right
      ? -1
      : 1;
}

function eventQueryParts(eventType: EventType): {
  projection: string;
  joins: string;
} {
  const stream = STREAMS[eventType];
  return eventType === 'gas_payment'
    ? {
        projection: gasPaymentColumns(stream),
        joins: gasPaymentMetadataJoins(),
      }
    : { projection: columns(stream), joins: '' };
}

function confirmationHead(row: Row): ConfirmationHead {
  return {
    head: parseId(row.head_height),
    indexed: parseId(row.indexed_height),
    confirmed: parseId(row.confirmed_height),
    liveStart: liveStartBoundary(row),
  };
}

function liveStartBoundary(row: Row): LiveStartBoundary | undefined {
  const hash = parseOptionalBlockHash(row.hash);
  if (
    !hash ||
    typeof row.height !== 'string' ||
    !/^\d+$/.test(row.height) ||
    typeof row.mailbox !== 'string' ||
    typeof row.merkle_tree_hook !== 'string' ||
    typeof row.interchain_gas_paymaster !== 'string'
  )
    return undefined;
  const contracts = {
    dispatch: displayAddress(row.mailbox),
    delivery: displayAddress(row.mailbox),
    merkle_tree_insertion: displayAddress(row.merkle_tree_hook),
    gas_payment: displayAddress(row.interchain_gas_paymaster),
  };
  if (
    Object.values(contracts).some(
      (address) => !/^0x(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(address),
    )
  )
    return undefined;
  return { height: parseId(row.height).toString(), hash, contracts };
}
