const MESSAGE_ID_REGEX = /^[\da-fA-F]{64}$/;
const SIGNED_INTEGER_REGEX = /^-?\d+$/;
const ADDRESS_PREFIX_REGEX = /^(?:0x|\\x)/;
const UNSIGNED_INTEGER_REGEX = /^\d+$/;
const DOMAIN_LIST_REGEX = /^\d+(,\d+)*$/;
const HASH_HEX_REGEX = /^[0-9a-fA-F]{64}$/;
export const MAX_CONFIRMATIONS = 1_000;
// Domains times confirmations, counting zero as one block.
const MAX_CONFIRMATION_BLOCKS = 10_000;
const MAX_EXPLORER_DOMAINS = 512;

export const EVENT_TYPES = [
  'dispatch',
  'delivery',
  'gas_payment',
  'merkle_tree_insertion',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];
export type StreamRequest = {
  /** Also stream live events at zero confirmations. */
  includeZeroConfirmations?: boolean;
  confirmations?: number;
  domains?: Set<number>;
  eventType: EventType;
};
export type ClientMessage =
  | { type: 'ping' }
  | {
      confirmationsByDomain?: Map<number, number>;
      streams: (StreamRequest | BlockStreamRequest)[];
      type: 'subscribe';
    };
export type BlockStreamRequest = {
  eventType: 'blocks';
  includeZeroConfirmations?: never;
  domains?: Set<number>;
  confirmations?: never;
};
export const SUBSCRIPTION_TYPES = [...EVENT_TYPES, 'blocks'];
export type EventNotification = {
  domain: number;
  eventType: EventType;
  id: bigint;
};
type ExplorerNotification = { messageId: string };
export type HeadNotification = {
  confirmedHeight: bigint;
  domain: number;
  headHeight?: bigint;
  indexedHeight?: bigint;
  indexedHash?: string;
  previousIndexedHeight?: bigint;
  previousConfirmedHeight?: bigint;
};

// Shared frontier math and row positions; neither owns a connection or reader.
export type Position = readonly [bigint, number, bigint];
export type ConfirmationRow = {
  position: Position;
  message: Record<string, unknown>;
};
export type ConfirmationHead = {
  head: bigint;
  indexed: bigint;
  confirmed: bigint;
  liveStart?: LiveStartBoundary;
};
export class SubscriptionCapacityError extends Error {}

export class ConfirmationUnavailableError extends Error {
  constructor(domain: number) {
    super(`Custom confirmations unavailable for domain ${domain}`);
  }
}

export function confirmationHeight(
  head: Pick<ConfirmationHead, 'head' | 'indexed'>,
  confirmations: number,
): bigint {
  const height = head.head - BigInt(confirmations);
  return height < head.indexed ? height : head.indexed;
}

export function endOfHeight(height: bigint): Position {
  return [height, 3, 9_223_372_036_854_775_807n];
}

export function parseClientMessage(raw: string): ClientMessage {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error('Invalid JSON message');
  }
  if (!isRecord(value)) throw new Error('Invalid client message');
  if (value.type === 'ping') return { type: 'ping' };
  if (value.type !== 'subscribe' || !Array.isArray(value.streams)) {
    throw new Error('Unsupported client message type');
  }
  if (
    !value.streams.length ||
    value.streams.length > SUBSCRIPTION_TYPES.length
  ) {
    throw new Error(
      `Subscribe to between 1 and ${SUBSCRIPTION_TYPES.length} streams`,
    );
  }

  const streams = value.streams.map(parseStream);
  if (
    new Set(streams.map(({ eventType }) => eventType)).size < streams.length
  ) {
    throw new Error('Duplicate eventType subscription');
  }
  const confirmationsByDomain = parseDomainConfirmations(
    value.confirmationsByDomain,
  );
  if (confirmationsByDomain?.size) {
    const domains = new Set<number>();
    for (const request of streams) {
      if (request.eventType === 'blocks') continue;
      if (!request.domains) {
        throw new Error(
          'confirmationsByDomain requires explicit event stream domains',
        );
      }
      for (const domain of request.domains) domains.add(domain);
    }
    for (const domain of confirmationsByDomain.keys()) {
      if (!domains.has(domain)) {
        throw new Error(`Unused confirmationsByDomain domain ${domain}`);
      }
    }
  }
  const costs = new Map<number, number>();
  for (const stream of streams) {
    if (stream.eventType === 'blocks') continue;
    for (const domain of stream.domains ?? []) {
      const count = confirmationsByDomain?.get(domain) ?? stream.confirmations;
      if (count !== undefined || stream.includeZeroConfirmations)
        costs.set(domain, Math.max(costs.get(domain) ?? 0, count ?? 0, 1));
    }
  }
  if (costs.size > MAX_EXPLORER_DOMAINS)
    throw new SubscriptionCapacityError(
      `custom domains must contain at most ${MAX_EXPLORER_DOMAINS} IDs`,
    );
  if (
    [...costs.values()].reduce((sum, cost) => sum + cost, 0) >
    MAX_CONFIRMATION_BLOCKS
  )
    throw new SubscriptionCapacityError(
      'Confirmation subscription exceeds the domain-block budget',
    );
  return {
    ...(confirmationsByDomain ? { confirmationsByDomain } : {}),
    streams,
    type: 'subscribe',
  };
}

/** Partition each event type once, retaining one canonical domain filter. */
export function splitConfirmationStreams(
  request: StreamRequest,
  confirmationsByDomain?: ReadonlyMap<number, number>,
): StreamRequest[] {
  if (!confirmationsByDomain?.size) return [request];
  if (!request.domains) {
    throw new Error(
      'confirmationsByDomain requires explicit event stream domains',
    );
  }
  const groups = new Map<number | undefined, Set<number>>();
  for (const domain of request.domains) {
    const confirmations =
      confirmationsByDomain.get(domain) ?? request.confirmations;
    let domains = groups.get(confirmations);
    if (!domains) {
      domains = new Set();
      groups.set(confirmations, domains);
    }
    domains.add(domain);
  }
  return [...groups].map(([confirmations, domains]) => ({
    ...request,
    confirmations,
    domains,
  }));
}

function parseDomainConfirmations(
  value: unknown,
): Map<number, number> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value))
    throw new Error(
      'confirmationsByDomain must be a domain-to-confirmations object',
    );
  const confirmations = new Map<number, number>();
  for (const [key, count] of Object.entries(value)) {
    const domain = Number(key);
    if (!isDomain(domain) || String(domain) !== key) {
      throw new Error('confirmationsByDomain keys must be uint32 domain IDs');
    }
    confirmations.set(domain, parseConfirmationCount(count));
  }
  return confirmations;
}

function parseConfirmationCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new Error('confirmations must be a non-negative safe integer');
  if (value > MAX_CONFIRMATIONS)
    throw new Error(`confirmations must not exceed ${MAX_CONFIRMATIONS}`);
  return value;
}

export function parseEventNotification(
  payload: string | undefined,
): EventNotification {
  const value = parseNotification(payload, 'event');
  if (!isEventType(value.eventType)) {
    throw new Error('Invalid scraper event notification');
  }
  return {
    domain: parseDatabaseDomain(
      value.domain,
      'Invalid scraper event notification',
    ),
    eventType: value.eventType,
    id: parseId(value.id),
  };
}

export function parseExplorerNotification(
  payload: string | undefined,
): ExplorerNotification {
  const value = parseNotification(payload, 'Explorer');
  if (
    typeof value.messageId !== 'string' ||
    !MESSAGE_ID_REGEX.test(value.messageId)
  ) {
    throw new Error('Invalid scraper Explorer notification');
  }
  return { messageId: normalizeAddress(value.messageId) };
}

export function parseHeadNotification(
  payload: string | undefined,
): HeadNotification {
  const value = parseNotification(payload, 'head');
  return {
    confirmedHeight: parseId(value.confirmedHeight),
    domain: parseDatabaseDomain(
      value.domain,
      'Invalid scraper head notification',
    ),
    previousConfirmedHeight:
      value.previousConfirmedHeight === null ||
      value.previousConfirmedHeight === undefined
        ? undefined
        : parseId(value.previousConfirmedHeight),
    headHeight:
      value.headHeight == null ? undefined : parseId(value.headHeight),
    indexedHeight:
      value.indexedHeight == null ? undefined : parseId(value.indexedHeight),
    indexedHash: parseOptionalBlockHash(value.indexedHash),
    previousIndexedHeight:
      value.previousIndexedHeight == null
        ? undefined
        : parseId(value.previousIndexedHeight),
  };
}

export function parseId(value: unknown): bigint {
  if (
    (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ||
    (typeof value === 'string' && UNSIGNED_INTEGER_REGEX.test(value))
  )
    return BigInt(value);
  throw new Error('id must be a non-negative integer string');
}

export function isDomain(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 0xffff_ffff
  );
}

export function parseDatabaseDomain(value: unknown, error: string): number {
  const stored =
    typeof value === 'string' && SIGNED_INTEGER_REGEX.test(value)
      ? Number(value)
      : value;
  if (
    typeof stored !== 'number' ||
    !Number.isInteger(stored) ||
    stored < -0x8000_0000 ||
    stored > 0xffff_ffff
  ) {
    throw new Error(error);
  }
  return stored < 0 ? stored + 0x1_0000_0000 : stored;
}

export function normalizeAddress(value: string): string {
  return `\\x${value.replace(ADDRESS_PREFIX_REGEX, '').toLowerCase()}`;
}

export function displayAddress(value: string): string {
  return `0x${normalizeAddress(value).slice(2)}`;
}

function parseStream(value: unknown): StreamRequest | BlockStreamRequest {
  if (
    !isRecord(value) ||
    (!isEventType(value.eventType) && value.eventType !== 'blocks')
  ) {
    throw new Error('Invalid eventType');
  }
  if (
    [
      'cursors',
      'streamCursorVersion',
      'afterId',
      'afterSequence',
      'afterStreamCursor',
      'allowReplay',
    ].some((key) => key in value)
  ) {
    throw new Error(
      'Agent streams are live-only; replay cursors are unsupported. Recover history through RPC.',
    );
  }
  const domains = parseDomains(value.domains);
  if (value.eventType === 'blocks') {
    if (
      value.includeZeroConfirmations !== undefined ||
      value.confirmations !== undefined
    ) {
      throw new Error('blocks supports live heads only, without confirmations');
    }
    return { eventType: 'blocks', domains };
  }
  if (
    value.includeZeroConfirmations !== undefined &&
    typeof value.includeZeroConfirmations !== 'boolean'
  ) {
    throw new Error('includeZeroConfirmations must be a boolean');
  }
  if (value.includeZeroConfirmations && !domains) {
    throw new Error('includeZeroConfirmations requires explicit domains');
  }
  return {
    ...(value.includeZeroConfirmations !== undefined
      ? { includeZeroConfirmations: value.includeZeroConfirmations }
      : {}),
    confirmations: parseConfirmations(value.confirmations, domains),
    domains,
    eventType: value.eventType,
  };
}

function parseConfirmations(
  value: unknown,
  domains?: Set<number>,
): number | undefined {
  if (value === undefined) return undefined;
  const confirmations = parseConfirmationCount(value);
  if (!domains?.size)
    throw new Error('confirmations requires explicit domains');
  return confirmations;
}

export function parseExplorerConfirmations(
  params: URLSearchParams,
): { confirmations: number; domains: Set<number> } | undefined {
  if (!params.has('confirmations') && !params.has('domains')) return undefined;
  const count = params.get('confirmations');
  const domainList = params.get('domains');
  if (
    !count ||
    !UNSIGNED_INTEGER_REGEX.test(count) ||
    !domainList ||
    !DOMAIN_LIST_REGEX.test(domainList)
  )
    throw new Error('Expected confirmations=N&domains=domain,...');
  const domains = new Set(domainList.split(',').map(Number));
  if (![...domains].every(isDomain)) throw new Error('Invalid domains');
  if (domains.size > MAX_EXPLORER_DOMAINS)
    throw new Error(`domains must contain at most ${MAX_EXPLORER_DOMAINS} IDs`);
  const confirmations = parseConfirmations(Number(count), domains);
  if (confirmations === undefined) throw new Error('Missing confirmations');
  if (domains.size * Math.max(1, confirmations) > MAX_CONFIRMATION_BLOCKS)
    throw new Error(
      `Subscription exceeds ${MAX_CONFIRMATION_BLOCKS} domain confirmation blocks`,
    );
  return { confirmations, domains };
}

/** Public validators negotiate one immutable Merkle stream in the URL. */
export function parseValidatorSubscription(params: URLSearchParams): {
  domain: number;
  confirmations?: number;
} {
  for (const key of params.keys()) {
    if (
      (key !== 'domain' && key !== 'confirmations') ||
      params.getAll(key).length !== 1
    )
      throw new Error('Expected one domain and optional confirmations only');
  }
  const rawDomain = params.get('domain');
  const domain = Number(rawDomain);
  if (
    !rawDomain ||
    !UNSIGNED_INTEGER_REGEX.test(rawDomain) ||
    !isDomain(domain)
  )
    throw new Error('Expected one uint32 domain');
  const count = params.get('confirmations');
  if (count === null) return { domain };
  if (!UNSIGNED_INTEGER_REGEX.test(count))
    throw new Error('Expected nonnegative integer confirmations');
  return {
    domain,
    confirmations: parseConfirmationCount(Number(count)),
  };
}

export function parseValidatorPing(raw: string): void {
  const value: unknown = JSON.parse(raw);
  if (
    !isRecord(value) ||
    value.type !== 'ping' ||
    Object.keys(value).length !== 1
  )
    throw new Error(
      'Only ping is allowed; reconnect to change the subscription',
    );
}

export function parseMessageId(value: string): string {
  if (!/^(?:0x|\\x)?[\da-fA-F]{64}$/.test(value))
    throw new Error('Expected a 32-byte message ID');
  return normalizeAddress(value);
}

/** Absent = global feed; empty = block/rollback updates only. */
export function parseExplorerMessageIds(
  params: URLSearchParams,
): Set<string> | undefined {
  const value = params.get('messageIds');
  if (value === null) return undefined;
  if (value === '') return new Set();
  const ids = value.split(',');
  if (ids.length > 50)
    throw new Error('messageIds must contain at most 50 valid message IDs');
  return new Set(ids.map(parseMessageId));
}

export function parseExplorerDiagnostics(
  params: URLSearchParams,
  ids?: Set<string>,
): boolean {
  const flag = params.get('diagnostics');
  if (flag === null || flag === 'false') return false;
  if (flag !== 'true' || !ids?.size)
    throw new Error('Expected diagnostics=true with explicit messageIds');
  return true;
}

export function parseExplorerBlocks(params: URLSearchParams): boolean {
  const value = params.get('blocks');
  if (value === null || value === 'false') return false;
  if (value !== 'true') throw new Error('Expected blocks=true');
  return true;
}

function parseDomains(value: unknown): Set<number> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || !value.every(isDomain)) {
    throw new Error('domains must contain valid domain IDs');
  }
  return new Set(value);
}

export function parseOptionalBlockHash(value: unknown): string | undefined {
  if (typeof value !== 'string' || !HASH_HEX_REGEX.test(value)) {
    return undefined;
  }
  return `0x${value.toLowerCase()}`;
}

export function isEventType(value: unknown): value is EventType {
  return EVENT_TYPES.some((eventType) => eventType === value);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Scraper tables store uint32 domains and leaf indices in signed int4 columns. */
export function signedUint32(value: number): number {
  return value > 0x7fff_ffff ? value - 0x1_0000_0000 : value;
}

function parseNotification(
  payload: string | undefined,
  kind: string,
): Record<string, unknown> {
  if (!payload) throw new Error(`Missing scraper ${kind} notification payload`);
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    throw new Error(`Invalid scraper ${kind} notification JSON`);
  }
  if (!isRecord(value)) throw new Error(`Invalid scraper ${kind} notification`);
  return value;
}

export type LiveStartBoundary = {
  height: string;
  hash: string;
  contracts: Record<EventType, string>;
};
