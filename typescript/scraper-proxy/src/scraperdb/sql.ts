import { assert } from '@hyperlane-xyz/utils/validation';

import { isRecord } from '../live/protocol.js';
import {
  assertColumn,
  quoteIdentifier as q,
  tables,
  type TableName,
} from './tables.js';

type Direction =
  | 'asc'
  | 'asc_nulls_first'
  | 'asc_nulls_last'
  | 'desc'
  | 'desc_nulls_first'
  | 'desc_nulls_last';
type Order = Record<string, Direction | null | undefined>;
type Cursor = {
  initial_value: Record<string, unknown>;
  ordering?: 'ASC' | 'DESC';
};
type BoolExp = Record<string, unknown>;
type Sql = { sql: string; values: unknown[] };

export interface SelectArgs {
  columns?: string[];
  cursor?: Cursor[];
  distinct_on?: string[] | null;
  limit?: number | null;
  offset?: number | null;
  order_by?: Order | Order[] | null;
  where?: BoolExp | null;
}

export const MAX_SELECT_LIMIT = 500;

const MAX = {
  boolDepth: 8,
  boolPredicates: 100,
  distinctColumns: 3,
  inItems: 200,
  offset: 5_000,
  orderColumns: 3,
};

export function buildSelect(table: TableName, args: SelectArgs = {}): Sql {
  const values: unknown[] = [];
  const { select, tail } = selectClauses(table, args, values);
  return {
    sql: `${select}${columns(table, args.columns)} FROM ${relation(table)}${tail}`,
    values,
  };
}

export function buildProvisionalSelect(args: SelectArgs): Sql {
  // Reserve $1-$3 for the confirmation snapshot before binding filters once.
  const values = Array.from({ length: 3 });
  const { select, tail } = selectClauses('message_view', args, values);
  // Both branches must expose every column used by outer filters and ordering.
  const branch = `${select}${columns('message_view')}`;
  return {
    sql: `provisional_message_view AS (
        (${branch} FROM "canonical_message_view"${tail}) UNION ALL (${branch} FROM "affected_projection"${tail})
      ) ${select}${columns('message_view', args.columns)} FROM "provisional_message_view"${tail}`,
    values: values.slice(3),
  };
}

function selectClauses(table: TableName, args: SelectArgs, values: unknown[]) {
  const { cursor, orders } = validate(table, args);
  const filters = [
    where(table, args.where, values),
    cursorWhere(cursor, values),
  ].filter(Boolean);
  const select = `SELECT ${distinct(table, args.distinct_on)}`;
  const tail = `${filters.length ? ` WHERE ${filters.join(' AND ')}` : ''}${orderBy(table, orders, cursor)}${limit(args.limit ?? MAX_SELECT_LIMIT, values)}${offset(args.offset, values)}`;
  return { select, tail };
}

export function buildCount(
  table: TableName,
  args: Pick<SelectArgs, 'limit' | 'order_by' | 'where'> = {},
): Sql {
  // Ordering is validated but not applied: a limited count is min(rows, limit)
  // in any order.
  validate(table, args);
  const values: unknown[] = [];
  const filter = where(table, args.where, values);
  const source = `${relation(table)}${filter ? ` WHERE ${filter}` : ''}`;
  const limitClause = limit(args.limit, values);
  return {
    sql: limitClause
      ? `SELECT COUNT(*)::int AS count FROM (SELECT 1 FROM ${source}${limitClause}) AS rows`
      : `SELECT COUNT(*)::int AS count FROM ${source}`,
    values,
  };
}

export function buildByPk(
  table: TableName,
  id: unknown,
  selected?: string[],
): Sql {
  const primaryKey = tables[table].primaryKey;
  assert(primaryKey, `${table} does not expose a primary-key query`);
  return {
    sql: `SELECT ${columns(table, selected)} FROM ${q(tables[table].relation ?? table)} WHERE ${q(primaryKey)} = $1 LIMIT 1`,
    values: [id],
  };
}

function columns(table: TableName, selected = tables[table].columns): string {
  const allowed = [...new Set(selected)].filter((column) =>
    tables[table].columnSet.has(column),
  );
  return (
    allowed.length
      ? allowed
      : [tables[table].primaryKey ?? tables[table].columns[0]]
  )
    .map(q)
    .join(', ');
}

function relation(table: TableName): string {
  // Provisional state is query metadata, not a stored message_view column.
  if (table === 'message_view') {
    return '(SELECT *, FALSE AS is_provisional FROM "message_view") AS "message_view"';
  }
  return q(tables[table].relation ?? table);
}

function distinct(table: TableName, selected?: string[] | null): string {
  if (!selected?.length) return '';
  selected.forEach((column) => assertColumn(table, column));
  return `DISTINCT ON (${selected.map(q).join(', ')}) `;
}

function where(
  table: TableName,
  expression: BoolExp | null | undefined,
  values: unknown[],
): string {
  let predicates = 0;
  return render(expression, 0);

  function render(
    expression: BoolExp | null | undefined,
    depth: number,
  ): string {
    if (!expression) return '';
    assert(
      depth <= MAX.boolDepth,
      `where exceeds maximum depth of ${MAX.boolDepth}`,
    );
    const rendered = Object.entries(expression)
      .map(([key, value]) => {
        predicates +=
          (key === '_and' || key === '_or') && Array.isArray(value)
            ? value.length
            : 1;
        assert(
          predicates <= MAX.boolPredicates,
          `where exceeds maximum of ${MAX.boolPredicates} predicates`,
        );
        return bool(key, value, depth);
      })
      .filter(Boolean);
    return rendered.length ? `(${rendered.join(' AND ')})` : '';
  }

  function bool(key: string, value: unknown, depth: number): string {
    if (value === null || value === undefined) return '';
    if (key === '_and' || key === '_or') {
      const children = Array.isArray(value) ? value : [value];
      if (key === '_or' && !children.length) return 'FALSE';
      const valueCount = values.length;
      const rendered = children
        .map((item) => render(boolExpression(item), depth + 1))
        .filter(Boolean);
      if (key === '_or' && rendered.length < children.length) {
        values.length = valueCount;
        return '';
      }
      return rendered.length
        ? `(${rendered.join(key === '_and' ? ' AND ' : ' OR ')})`
        : '';
    }
    if (key === '_not') {
      const rendered = render(boolExpression(value), depth + 1);
      return rendered ? `NOT ${rendered}` : 'FALSE';
    }
    assertColumn(table, key);
    const rendered = Object.entries(boolExpression(value) ?? {})
      .map(([operator, operand]) =>
        comparison(q(key), operator, operand, values),
      )
      .filter(Boolean);
    return rendered.length ? `(${rendered.join(' AND ')})` : '';
  }
}

function comparison(
  column: string,
  operator: string,
  value: unknown,
  values: unknown[],
): string {
  if (value === null || value === undefined) return '';
  if (operator === '_is_null') return `${column} IS ${value ? '' : 'NOT '}NULL`;
  const sqlOperator = OPERATORS[operator];
  assert(sqlOperator, `Unsupported comparison operator ${operator}`);
  if (operator === '_in' || operator === '_nin') {
    const items = Array.isArray(value) ? value : [];
    assert(
      items.length <= MAX.inItems,
      `${operator} exceeds maximum of ${MAX.inItems} items`,
    );
    if (!items.length) return operator === '_in' ? 'FALSE' : 'TRUE';
    return `${column} ${operator === '_in' ? '= ANY' : '<> ALL'}(${bind(items, values)})`;
  }
  return `${column} ${sqlOperator} ${bind(value, values)}`;
}

const OPERATORS: Record<string, string> = {
  _eq: '=',
  _gt: '>',
  _gte: '>=',
  _in: 'IN',
  _lt: '<',
  _lte: '<=',
  _neq: '<>',
  _nin: 'NOT IN',
};

function boolExpression(value: unknown): BoolExp | undefined {
  return isRecord(value) ? value : undefined;
}

function cursorWhere(cursor: Cursor | undefined, values: unknown[]): string {
  return cursor
    ? `("id" ${cursor.ordering === 'DESC' ? '<' : '>'} ${bind(cursor.initial_value.id, values)})`
    : '';
}

function orderBy(
  table: TableName,
  columns: [string, Direction][],
  cursor?: Cursor,
): string {
  if (!columns.length && cursor)
    return ` ORDER BY "id" ${cursor.ordering === 'DESC' ? 'DESC' : 'ASC'}`;
  const rendered = columns.map(([column, direction]) =>
    order(table, column, direction),
  );
  return rendered.length ? ` ORDER BY ${rendered.join(', ')}` : '';
}

function order(table: TableName, column: string, direction: Direction): string {
  assertColumn(table, column);
  const [sort, , nulls] = direction.split('_');
  return `${q(column)} ${sort.toUpperCase()}${nulls ? ` NULLS ${nulls.toUpperCase()}` : ''}`;
}

function limit(value: number | null | undefined, values: unknown[]): string {
  return value == null ? '' : ` LIMIT ${bind(value, values)}`;
}

function offset(value: number | null | undefined, values: unknown[]): string {
  return value == null ? '' : ` OFFSET ${bind(value, values)}`;
}

function bind(value: unknown, values: unknown[]): string {
  values.push(value);
  return `$${values.length}`;
}

function validate(table: TableName, args: SelectArgs) {
  boundedInteger(args.limit, 'limit', MAX_SELECT_LIMIT);
  boundedInteger(args.offset, 'offset', MAX.offset);
  boundedColumns(args.distinct_on?.length, 'distinct_on', MAX.distinctColumns);
  const orders = Array.isArray(args.order_by)
    ? args.order_by
    : args.order_by
      ? [args.order_by]
      : [];
  const orderColumns = orders
    .flatMap(Object.entries)
    .filter((entry): entry is [string, Direction] => entry[1] != null);
  boundedColumns(orderColumns.length, 'order_by', MAX.orderColumns);
  const cursor = validateCursor(table, args.cursor, orderColumns);
  validateDistinctOrder(
    args.distinct_on,
    orderColumns.length
      ? orderColumns.map(([column]) => column)
      : cursor
        ? ['id']
        : [],
  );
  return { cursor, orders: orderColumns };
}

function validateCursor(
  table: TableName,
  cursors: Cursor[] | undefined,
  orderColumns: [string, Direction][],
): Cursor | undefined {
  if (!cursors?.length) return undefined;
  assert(table === 'message_view', 'Only message_view supports cursors');
  const cursor = cursors[0];
  assert(
    cursors.length === 1 && Object.keys(cursor.initial_value).length === 1,
    'message_view cursor must contain one column',
  );
  const [cursorColumn, cursorValue] = Object.entries(cursor.initial_value)[0];
  assert(cursorColumn === 'id', 'message_view cursor column must be id');
  assert(cursorValue != null, 'message_view cursor value must be non-null');
  if (!orderColumns.length) return cursor;

  const [orderColumn, orderDirection] = orderColumns[0] ?? [];
  assert(
    orderColumns.length === 1 &&
      cursorColumn === orderColumn &&
      (cursor.ordering === 'DESC') === orderDirection?.startsWith('desc'),
    'cursor columns and directions must match order_by',
  );
  return cursor;
}

function validateDistinctOrder(
  distinctColumns: string[] | null | undefined,
  orderColumns: string[],
): void {
  if (!distinctColumns?.length || !orderColumns.length) return;
  assert(
    !distinctColumns.some((column, index) => orderColumns[index] !== column),
    'distinct_on columns must match the leftmost order_by columns',
  );
}

function boundedInteger(
  value: number | null | undefined,
  name: string,
  max: number,
): void {
  if (value == null) return;
  assert(
    Number.isInteger(value) && value >= 0,
    `${name} must be a non-negative integer`,
  );
  assert(value <= max, `${name} exceeds maximum of ${max}`);
}

function boundedColumns(
  value: number | undefined,
  name: string,
  max: number,
): void {
  assert(!value || value <= max, `${name} exceeds maximum of ${max} columns`);
}
