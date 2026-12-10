import { assert } from '@hyperlane-xyz/utils';

import {
  MAX_CONFIRMATIONS,
  normalizeAddress,
  parseId,
  signedUint32,
} from '../live/protocol.js';
import {
  buildProvisionalMessageAffectedQuery,
  PROJECTED_MESSAGE_QUERY,
  PROVISIONAL_MESSAGE_QUERY,
} from '../live/provisional-message.js';
import { isHistoryLookup } from './history-policy.js';
import { buildByPk, buildCount, buildSelect, type SelectArgs } from './sql.js';
import type { TableName } from './tables.js';
import type { ScraperDbDatabase, ScraperDbRow } from './database.js';

type AggregateResult = {
  aggregate: { args: SelectArgs; table: TableName };
  nodes: ScraperDbRow[];
};

export interface MessageSelectArgs extends Omit<SelectArgs, 'offset'> {
  confirmations?: number | null;
}

export interface MerkleTreeArgs {
  domain: unknown;
  merkle_tree_hook: unknown;
}

export interface MerkleTreePageArgs extends MerkleTreeArgs {
  from_index: unknown;
  limit: number;
}

const MAX_UINT32 = 0xffff_ffff;
const MAX_INT32 = 0x7fff_ffff;
const MERKLE_HOOK_REGEX = /^(?:0x|\\x)(?:[\da-fA-F]{40}|[\da-fA-F]{64})$/;
const MERKLE_COLUMNS = `(domain::bigint & 4294967295) AS domain,
  merkle_tree_hook, (leaf_index::bigint & 4294967295) AS leaf_index,
  message_id, block_number`;
const BRANCH_COLUMNS = Array.from({ length: 32 }, (_, i) => `branch_${i}`).join(
  ', ',
);

// Bound unauthenticated custom-frontier scans; larger history uses canonical queries.
const MAX_AFFECTED_EVENTS = 10_000;

const MAX_STATEMENT_PLAN_COST = 100_000;
// Exact-identifier lookups are index bound, so their estimate is small and
// independent of the bound values. They skip EXPLAIN (planning one costs more
// than running it) and are charged an upper bound instead, so skipping never
// frees budget for other statements. A provisional lookup also joins every
// frontier domain and is charged one more unit per domain (at least 2x the
// planner's slope). history-lookup.postgres.test pins both bounds.
export const LOOKUP_PLAN_COST = 1_000;

// Each GraphQL operation gets its own service. Concurrent aliases share this budget.
export class ScraperDbService {
  private remainingPlanCost = 250_000;

  constructor(private readonly db: ScraperDbDatabase) {}

  private async historyQuery(
    sql: string,
    values: unknown[],
    charge?: number,
  ): Promise<ScraperDbRow[]> {
    const cost = charge ?? (await this.estimate(sql, values));
    assert(
      cost <= MAX_STATEMENT_PLAN_COST,
      'History query exceeds the database planning budget',
    );
    assert(
      cost <= this.remainingPlanCost,
      'GraphQL operation exceeds its database planning budget',
    );
    this.remainingPlanCost -= cost;
    return this.db.query(sql, values);
  }

  // Estimate the actual projection, bound values, joins, sorting and LIMIT.
  // EXPLAIN without ANALYZE does not execute the history query.
  private async estimate(sql: string, values: unknown[]): Promise<number> {
    const [row] = await this.db.query(`EXPLAIN (FORMAT JSON) ${sql}`, values);
    const document = row?.['QUERY PLAN'];
    const cost: unknown = Array.isArray(document)
      ? document[0]?.Plan?.['Total Cost']
      : undefined;
    assert(
      typeof cost === 'number' && Number.isFinite(cost) && cost >= 0,
      'History query exceeds the database planning budget',
    );
    return cost;
  }

  async select(table: TableName, args: SelectArgs): Promise<ScraperDbRow[]> {
    const query = buildSelect(table, args);
    return table === 'domain'
      ? this.db.query(query.sql, query.values)
      : this.historyQuery(query.sql, query.values, lookupCharge(table, args));
  }

  async merkleTreeInsertions(args: MerkleTreePageArgs) {
    const scope = merkleTreeScope(args);
    const from = uint32(args.from_index);
    assert(
      Number.isInteger(args.limit) && args.limit >= 1 && args.limit <= 1000,
      'limit must be between 1 and 1000',
    );
    // Fill the page from the lower unsigned half first. Both ranges use the
    // signed index and share a single PostgreSQL snapshot. Keep a fixed cap
    // on both range scans so the plan estimate stays bounded too.
    const range = (predicate: string) =>
      `SELECT ${MERKLE_COLUMNS} FROM confirmed_merkle_tree_insertion e
       WHERE domain=$1 AND merkle_tree_hook=$2 AND ${predicate}
       ORDER BY e.leaf_index LIMIT $4`;
    const sql =
      from <= MAX_INT32
        ? `WITH lower_half AS MATERIALIZED (${range('e.leaf_index >= $3')})
           SELECT * FROM (
             (SELECT * FROM lower_half)
             UNION ALL
             (${range('e.leaf_index < 0 AND (SELECT count(*) FROM lower_half) < $4')})
           ) AS page ORDER BY page.leaf_index LIMIT $4`
        : range('e.leaf_index >= $3 AND e.leaf_index < 0');
    const rows = await this.historyQuery(sql, [
      ...scope,
      signedUint32(from),
      args.limit + 1,
    ]);
    return {
      insertions: rows.slice(0, args.limit),
      next_index: rows[args.limit]?.leaf_index ?? null,
    };
  }

  async merkleTreeInsertion(args: MerkleTreeArgs & { leaf_index: unknown }) {
    const scope = merkleTreeScope(args);
    const [row] = await this.historyQuery(
      `SELECT ${MERKLE_COLUMNS} FROM confirmed_merkle_tree_insertion
       WHERE domain=$1 AND merkle_tree_hook=$2 AND leaf_index=$3`,
      [...scope, signedUint32(uint32(args.leaf_index))],
    );
    return row ?? null;
  }

  async merkleTreeSnapshot(args: MerkleTreeArgs) {
    const [row] = await this.historyQuery(
      `SELECT (s.domain::bigint & 4294967295) AS domain, s.merkle_tree_hook,
              s.confirmed_height, s.block_hash, s.root, s.leaf_count, s.leaf_index,
              ARRAY[${BRANCH_COLUMNS}]::text[] AS branch
       FROM merkle_tree_snapshot s
       JOIN scraper_head h ON h.domain=s.domain
         AND h.merkle_tree_hook=s.merkle_tree_hook AND h.confirmed_height=s.confirmed_height
       WHERE s.domain=$1 AND s.merkle_tree_hook=$2 AND NOT h.halted
         AND (h.indexed_height<>h.confirmed_height OR h.indexed_hash=s.block_hash)`,
      merkleTreeScope(args),
    );
    return row ?? null;
  }

  async selectMessages(args: MessageSelectArgs): Promise<ScraperDbRow[]> {
    const { confirmations, ...selectArgs } = args;
    if (confirmations == null) return this.select('message_view', selectArgs);
    assert(
      Number.isSafeInteger(confirmations) && confirmations >= 0,
      'confirmations must be a non-negative safe integer',
    );
    assert(
      confirmations <= MAX_CONFIRMATIONS,
      `confirmations exceeds maximum of ${MAX_CONFIRMATIONS}`,
    );
    assert(
      !selectArgs.cursor?.length,
      'cursor is unsupported with confirmations; paginate canonical history separately',
    );
    // Validate filters before either database query, including recursive limits.
    buildSelect('message_view', selectArgs);
    const ids = messageIds(selectArgs.where);
    const [snapshot] = await this.historyQuery(
      `WITH custom_frontier AS (
        SELECT domain, least(indexed_height, head_height-$1::integer) AS height,
          confirmed_height FROM scraper_head
      ), affected AS MATERIALIZED (
        SELECT msg_id FROM (${buildProvisionalMessageAffectedQuery(ids !== undefined, confirmations === 0)}) events
          LIMIT ${MAX_AFFECTED_EVENTS + 1}
      ) SELECT array_agg(domain) AS domains, array_agg(height::text) AS heights,
        CASE WHEN (SELECT count(*) FROM affected)>${MAX_AFFECTED_EVENTS}
          THEN NULL ELSE ARRAY(SELECT DISTINCT msg_id FROM affected) END AS message_ids
        FROM custom_frontier`,
      ids === undefined ? [confirmations] : [confirmations, ids],
    );
    assert(snapshot, 'Missing confirmation snapshot');
    assert(
      snapshot.message_ids !== null,
      `Confirmation snapshot exceeds ${MAX_AFFECTED_EVENTS} affected events; query canonical history or narrow msg_id`,
    );
    // array_agg over an empty scraper_head is NULL.
    const domains = snapshot.domains ?? [];
    assert(
      Array.isArray(snapshot.message_ids) && Array.isArray(domains),
      'Invalid confirmation snapshot',
    );
    // Branches retain every column used by outer filters, ordering, or DISTINCT.
    const branchArgs = { ...selectArgs, columns: undefined };
    const canonicalQuery = buildSelect('message_view', branchArgs, {
      relation: 'canonical_message_view',
      values: [snapshot.message_ids, snapshot.domains, snapshot.heights],
    });
    const projectedQuery = buildSelect('message_view', branchArgs, {
      relation: 'affected_projection',
      values: canonicalQuery.values,
    });
    const query = buildSelect('message_view', selectArgs, {
      relation: 'provisional_message_view',
      values: projectedQuery.values,
    });
    return this.historyQuery(
      `WITH custom_frontier(domain, height) AS (
        SELECT * FROM unnest($2::integer[], $3::bigint[])
      ), projected_message AS (${PROJECTED_MESSAGE_QUERY}),
      affected_projection AS (
        SELECT projection.*, TRUE AS is_provisional
        FROM (${PROVISIONAL_MESSAGE_QUERY}) projection
      ),
      canonical_message_view AS (
        SELECT canonical.*, FALSE AS is_provisional FROM message_view canonical
        WHERE canonical.msg_id NOT IN (SELECT msg_id FROM projected_message
          WHERE msg_id IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM custom_frontier frontier
            WHERE frontier.domain=canonical.origin_domain_id
              AND canonical.origin_block_height>frontier.height)
          AND NOT EXISTS (SELECT 1 FROM raw_message_dispatch dispatch
            JOIN custom_frontier frontier ON frontier.domain=dispatch.origin_domain
            WHERE dispatch.msg_id=canonical.msg_id
              AND dispatch.origin_block_height>frontier.height)
      ), provisional_message_view AS (
        (${canonicalQuery.sql}) UNION ALL (${projectedQuery.sql})
      ) ${query.sql}`,
      query.values,
      // The projection covers the snapshot's message ids; the canonical branch
      // is bound by the lookup.
      snapshot.message_ids.length <= 1
        ? lookupCharge('message_view', selectArgs, domains.length)
        : undefined,
    );
  }

  async byPk(
    table: TableName,
    id: unknown,
    columns?: string[],
  ): Promise<ScraperDbRow | null> {
    const query = buildByPk(table, id, columns);
    const [row] = await this.db.query(query.sql, query.values);
    return row ?? null;
  }

  async aggregate(
    table: TableName,
    args: SelectArgs,
    columns?: string[],
  ): Promise<AggregateResult> {
    const select = columns && buildSelect(table, { ...args, columns });
    return {
      aggregate: { args, table },
      nodes: select
        ? await this.historyQuery(
            select.sql,
            select.values,
            lookupCharge(table, args),
          )
        : [],
    };
  }

  async count(table: TableName, selectArgs: SelectArgs): Promise<number> {
    const query = buildCount(table, selectArgs);
    const [row] = await this.historyQuery(
      query.sql,
      query.values,
      lookupCharge(table, selectArgs),
    );
    assert(typeof row?.count === 'number', 'Invalid database count result');
    return row.count;
  }
}

function lookupCharge(
  table: TableName,
  args: SelectArgs,
  frontierDomains = 0,
): number | undefined {
  return table === 'message_view' && isHistoryLookup(args.where)
    ? LOOKUP_PLAN_COST + frontierDomains
    : undefined;
}

function uint32(value: unknown): number {
  const parsed = parseId(value);
  assert(
    parsed <= BigInt(MAX_UINT32),
    'value must fit in an unsigned 32-bit integer',
  );
  return Number(parsed);
}

function merkleTreeScope(args: MerkleTreeArgs): [number, string] {
  assert(
    typeof args.merkle_tree_hook === 'string' &&
      MERKLE_HOOK_REGEX.test(args.merkle_tree_hook),
    'merkle_tree_hook must be a 20-byte or 32-byte hex address',
  );
  return [
    signedUint32(uint32(args.domain)),
    normalizeAddress(args.merkle_tree_hook),
  ];
}

// Return a necessary msg_id bound, never narrowing an unbounded OR branch.
function messageIds(where: unknown): unknown[] | undefined {
  if (!where || typeof where !== 'object' || Array.isArray(where))
    return undefined;
  if ('msg_id' in where && where.msg_id && typeof where.msg_id === 'object') {
    if ('_eq' in where.msg_id && where.msg_id._eq != null)
      return [where.msg_id._eq];
    if ('_in' in where.msg_id && Array.isArray(where.msg_id._in))
      return where.msg_id._in;
  }
  if ('_and' in where) {
    for (const child of Array.isArray(where._and) ? where._and : [where._and]) {
      const ids = messageIds(child);
      if (ids !== undefined) return ids;
    }
  }
  if ('_or' in where) {
    const children = Array.isArray(where._or) ? where._or : [where._or];
    const bounds = children.map(messageIds);
    if (bounds.every((ids) => ids !== undefined)) return bounds.flat();
  }
  return undefined;
}
