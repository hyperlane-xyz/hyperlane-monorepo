import {
  type DocumentNode,
  type FragmentDefinitionNode,
  GraphQLError,
  Kind,
  type OperationDefinitionNode,
  type ParseOptions,
  type SelectionSetNode,
  type ValidationContext,
  type ValidationRule,
} from 'graphql';

const LIMITS = { rootFields: 10, fields: 250, aliases: 10, depth: 6 } as const;
type Stat = keyof typeof LIMITS;
type Stats = Record<Stat, number>;
const STAT_NAMES: Stat[] = ['rootFields', 'fields', 'aliases', 'depth'];
const MAX_WORK = 1_000;
// Explorer's default list inlines every mainnet domain ID into the query;
// 10,000 tokens fits about 550 of them (235 mainnet chains today). Dropping
// source locations shrinks what the Mercurius caches retain per query text;
// error responses no longer carry `locations`.
const MAX_GRAPHQL_TOKENS = 10_000;
export const GRAPHQL_PARSE_OPTIONS: ParseOptions = {
  maxTokens: MAX_GRAPHQL_TOKENS,
  noLocation: true,
};
type WalkState = { introspection: boolean; work: number };

// graphql-js validation is quadratic in same-named fields and also visits
// unused fragments, so count every selection before it runs. A valid document
// reaches each of its selections at least once in `walk`, so this never
// rejects one the rule below would accept.
export function documentSizeError(document: DocumentNode): string | undefined {
  let fields = 0;
  let selections = 0;
  const sets: SelectionSetNode[] = [];
  for (const definition of document.definitions)
    if (
      definition.kind === Kind.OPERATION_DEFINITION ||
      definition.kind === Kind.FRAGMENT_DEFINITION
    )
      sets.push(definition.selectionSet);
  for (let set = sets.pop(); set; set = sets.pop()) {
    for (const selection of set.selections) {
      if (++selections > MAX_WORK)
        return `GraphQL query work exceeds maximum of ${MAX_WORK}`;
      if (selection.kind === Kind.FIELD && ++fields > LIMITS.fields)
        return `GraphQL query fields exceeds maximum of ${LIMITS.fields}`;
      if (selection.kind !== Kind.FRAGMENT_SPREAD && selection.selectionSet)
        sets.push(selection.selectionSet);
    }
  }
  return undefined;
}

export const scraperProxyValidationRule: ValidationRule = (context) => ({
  Document: (document) => validate(context, document),
});

function validate(context: ValidationContext, document: DocumentNode): void {
  const operations = document.definitions.filter(
    (node): node is OperationDefinitionNode =>
      node.kind === Kind.OPERATION_DEFINITION,
  );
  if (operations.length > 1) {
    context.reportError(
      new GraphQLError('Only 1 operation per request is allowed'),
    );
    return;
  }
  const fragments = new Map(
    document.definitions
      .filter(
        (node): node is FragmentDefinitionNode =>
          node.kind === Kind.FRAGMENT_DEFINITION,
      )
      .map((node) => [node.name.value, node]),
  );
  for (const operation of operations) {
    if (operation.operation !== 'query') {
      context.reportError(
        new GraphQLError('Only query operations are allowed'),
      );
      continue;
    }
    const stats: Stats = { aliases: 0, depth: 0, fields: 0, rootFields: 0 };
    const state: WalkState = { introspection: false, work: 0 };
    walk(operation.selectionSet, fragments, stats, state, 0, true, new Set());
    for (const name of STAT_NAMES) {
      const max = LIMITS[name];
      if (stats[name] > max) {
        const label = name === 'rootFields' ? 'root fields' : name;
        context.reportError(
          new GraphQLError(`GraphQL query ${label} exceeds maximum of ${max}`),
        );
      }
    }
    if (state.work > MAX_WORK) {
      context.reportError(
        new GraphQLError(`GraphQL query work exceeds maximum of ${MAX_WORK}`),
      );
    }
    if (state.introspection) {
      context.reportError(new GraphQLError('Introspection is not allowed'));
    }
  }
}

function walk(
  set: SelectionSetNode,
  fragments: Map<string, FragmentDefinitionNode>,
  stats: Stats,
  state: WalkState,
  depth: number,
  root: boolean,
  visited: Set<string>,
): void {
  for (const selection of set.selections) {
    if (++state.work > MAX_WORK || overBudget(stats)) return;
    if (selection.kind === Kind.FIELD) {
      if (
        selection.name.value === '__schema' ||
        selection.name.value === '__type'
      ) {
        state.introspection = true;
        continue;
      }
      stats.fields++;
      stats.depth = Math.max(stats.depth, depth + 1);
      if (selection.alias) stats.aliases++;
      if (root) stats.rootFields++;
      if (selection.selectionSet) {
        walk(
          selection.selectionSet,
          fragments,
          stats,
          state,
          depth + 1,
          false,
          visited,
        );
      }
      continue;
    }
    if (selection.kind === Kind.INLINE_FRAGMENT) {
      walk(
        selection.selectionSet,
        fragments,
        stats,
        state,
        depth,
        root,
        visited,
      );
      continue;
    }
    const name = selection.name.value;
    const fragment = fragments.get(name);
    if (!fragment || visited.has(name)) continue;
    visited.add(name);
    walk(fragment.selectionSet, fragments, stats, state, depth, root, visited);
    visited.delete(name);
  }
}

function overBudget(stats: Stats): boolean {
  return STAT_NAMES.some((name) => stats[name] > LIMITS[name]);
}
