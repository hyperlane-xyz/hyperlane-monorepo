import { BigNumber } from 'ethers';
import { Logger } from 'pino';
import { z } from 'zod';

import { assert } from '@hyperlane-xyz/utils';

import { LookupPendingError } from '../utils/errors.js';
import {
  PrometheusMetrics,
  UnhandledErrorReason,
} from '../utils/prometheus.js';

import {
  type ScrollClaimInfo,
  ScrollClaimInfoSchema,
  type ScrollSentMessagePublication,
  type ScrollWithdrawalProof,
  validateScrollClaimInfo,
} from './scrollWithdrawalMatcher.js';

export const DEFAULT_MAX_FALLBACK_PAGES = 20;
// 25 claims with deep Merkle proofs stay comfortably below the 128 KiB default body limit.
export const DEFAULT_FALLBACK_PAGE_SIZE = 25;
export const DEFAULT_LOOKUP_DEADLINE_MS = 20_000;

const CURSOR_TTL_MS = 10 * 60 * 1_000;
const MAX_CURSOR_ENTRIES = 1_024;

export interface ScrollBridgeFetcherConfig {
  timeoutMs: number;
  maxResponseBytes: number;
  lookupDeadlineMs?: number;
  maxFallbackPages?: number;
  fallbackPageSize?: number;
}

export type BatchWithdrawRootReader = (
  batchIndex: BigNumber,
) => Promise<{ finalized: boolean; withdrawRoot: string }>;

interface FallbackCursorEntry {
  offset: number;
  pageSize: number;
  expiresAt: number;
}

/** Signals that Scroll has not finalized the L2 batch on L1 yet; relayers should retry. */
export class ScrollProofPendingError extends LookupPendingError {
  constructor(identifier: string) {
    super(
      `Scroll withdrawal proof for ${identifier} is pending L1 batch finalization`,
    );
    this.name = 'ScrollProofPendingError';
  }
}

/** Signals that the shared CCIP-Read lookup deadline expired before scanning finished. */
export class ScrollLookupDeadlineError extends Error {
  constructor(identifier: string, cause?: unknown) {
    super(
      `Scroll withdrawal proof lookup deadline exceeded for ${identifier}`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = 'ScrollLookupDeadlineError';
  }
}

class ScrollResponseTooLargeError extends Error {
  constructor(maxBytes: number, identifier: string) {
    super(
      `Scroll Bridge API response exceeded ${maxBytes} bytes for ${identifier}`,
    );
    this.name = 'ScrollResponseTooLargeError';
  }
}

function isAbortOrTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === 'TimeoutError' || error.name === 'AbortError')
  );
}

export function redactScrollApiUrl(url: string): string {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
}

export function buildScrollEndpointUrl(
  baseUrl: string,
  routePath: string,
  extraParams?: Record<string, string>,
): string {
  const parsed = new URL(baseUrl);
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const subPath = routePath.replace(/^\/+/, '');
  parsed.pathname = `${basePath}/${subPath}`;
  if (extraParams) {
    for (const [key, value] of Object.entries(extraParams)) {
      parsed.searchParams.set(key, value);
    }
  }
  return parsed.toString();
}

const ScrollTxItemSchema = z.object({
  hash: z.string(),
  claim_info: ScrollClaimInfoSchema.nullable().optional(),
});

const ScrollApiResponseSchema = z.object({
  errcode: z.number(),
  errmsg: z.string().optional(),
  data: z
    .object({
      results: z.array(ScrollTxItemSchema).nullable().optional(),
      total: z.number().optional(),
    })
    .nullable()
    .optional(),
});

function findNonceMatchedClaim(
  items: ReadonlyArray<z.infer<typeof ScrollTxItemSchema>>,
  originTxHash: string,
  targetNonce: BigNumber,
): ScrollClaimInfo | undefined {
  const targetHash = originTxHash.toLowerCase();
  for (const item of items) {
    if (item.hash.toLowerCase() !== targetHash || !item.claim_info) {
      continue;
    }
    try {
      if (BigNumber.from(item.claim_info.nonce).eq(targetNonce)) {
        return item.claim_info;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * Fetches finalized L2 -> L1 withdrawal proofs from a Scroll Bridge History API
 * endpoint (`POST /txsbyhashes` primary route with deadline-bounded, resumable
 * `GET /l2/unclaimed/withdrawals` fallback) and verifies them against L1 rollup state.
 */
export class ScrollBridgeFetcher {
  private readonly fallbackCursors = new Map<string, FallbackCursorEntry>();

  constructor(
    private readonly serviceName: string,
    private readonly config: ScrollBridgeFetcherConfig,
  ) {}

  async fetchWithdrawalProof(
    baseUrl: string,
    originTxHash: string,
    publication: ScrollSentMessagePublication,
    logger: Logger,
    readBatchWithdrawRoot: BatchWithdrawRootReader,
    deadlineAtMs?: number,
  ): Promise<ScrollWithdrawalProof> {
    const effectiveDeadline =
      deadlineAtMs ??
      Date.now() + (this.config.lookupDeadlineMs ?? DEFAULT_LOOKUP_DEADLINE_MS);

    const matchedClaim = await this.queryMatchingClaimInfo(
      baseUrl,
      originTxHash,
      publication,
      logger,
      effectiveDeadline,
    );

    if (!matchedClaim) {
      PrometheusMetrics.logUnhandledError(
        this.serviceName,
        UnhandledErrorReason.SCROLL_PROOF_PENDING,
      );
      throw new ScrollProofPendingError(originTxHash);
    }

    if (!matchedClaim.claimable) {
      logger.info(
        {
          originTxHash,
          nonce: publication.nonce.toString(),
          url: redactScrollApiUrl(baseUrl),
        },
        'Scroll withdrawal indexed but batch not yet claimable',
      );
      PrometheusMetrics.logUnhandledError(
        this.serviceName,
        UnhandledErrorReason.SCROLL_PROOF_PENDING,
      );
      throw new ScrollProofPendingError(originTxHash);
    }

    const candidate = validateScrollClaimInfo(matchedClaim, publication);
    const { finalized, withdrawRoot } = await readBatchWithdrawRoot(
      candidate.batchIndex,
    );
    if (!finalized) {
      logger.info(
        {
          originTxHash,
          nonce: publication.nonce.toString(),
          batchIndex: candidate.batchIndex.toString(),
          url: redactScrollApiUrl(baseUrl),
        },
        'Scroll withdrawal batch not yet finalized on L1',
      );
      PrometheusMetrics.logUnhandledError(
        this.serviceName,
        UnhandledErrorReason.SCROLL_PROOF_PENDING,
      );
      throw new ScrollProofPendingError(originTxHash);
    }

    return validateScrollClaimInfo(matchedClaim, publication, withdrawRoot);
  }

  private async queryMatchingClaimInfo(
    baseUrl: string,
    originTxHash: string,
    publication: ScrollSentMessagePublication,
    logger: Logger,
    deadlineAtMs: number,
  ): Promise<ScrollClaimInfo | undefined> {
    const byHashUrl = buildScrollEndpointUrl(baseUrl, '/txsbyhashes');
    const byHashRes = await this.fetchWithDeadline(
      byHashUrl,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ txs: [originTxHash] }),
      },
      originTxHash,
      deadlineAtMs,
    );

    if (byHashRes.ok) {
      const { results } = await this.parseScrollResponse(
        byHashRes,
        originTxHash,
        deadlineAtMs,
      );
      return findNonceMatchedClaim(results, originTxHash, publication.nonce);
    }

    if (byHashRes.status !== 404 && byHashRes.status !== 405) {
      assert(
        byHashRes.ok,
        `Scroll API /txsbyhashes returned HTTP ${byHashRes.status}`,
      );
    }

    logger.debug(
      { status: byHashRes.status, url: redactScrollApiUrl(baseUrl) },
      'Falling back to paginated GET /l2/unclaimed/withdrawals',
    );

    return this.scanUnclaimedWithdrawals(
      baseUrl,
      originTxHash,
      publication,
      deadlineAtMs,
    );
  }

  private async scanUnclaimedWithdrawals(
    baseUrl: string,
    originTxHash: string,
    publication: ScrollSentMessagePublication,
    deadlineAtMs: number,
  ): Promise<ScrollClaimInfo | undefined> {
    const maxPages = this.config.maxFallbackPages ?? DEFAULT_MAX_FALLBACK_PAGES;
    const configuredPageSize =
      this.config.fallbackPageSize ?? DEFAULT_FALLBACK_PAGE_SIZE;
    assert(
      maxPages > 0 && configuredPageSize > 0,
      'Invalid Scroll fallback pagination configuration',
    );

    const cursorKey = this.cursorKey(baseUrl, originTxHash, publication);
    const savedCursor = this.getFallbackCursor(cursorKey);
    const startOffset = savedCursor?.offset ?? 0;
    let currentPageSize = savedCursor?.pageSize ?? configuredPageSize;
    let offset = startOffset;
    let wrappedAround = startOffset === 0;
    let pagesFetched = 0;

    while (pagesFetched < maxPages) {
      const page = Math.floor(offset / currentPageSize) + 1;
      const effectiveOffset = (page - 1) * currentPageSize;

      if (Date.now() >= deadlineAtMs) {
        this.setFallbackCursor(cursorKey, effectiveOffset, currentPageSize);
        throw new ScrollLookupDeadlineError(originTxHash);
      }

      const fallbackUrl = buildScrollEndpointUrl(
        baseUrl,
        '/l2/unclaimed/withdrawals',
        {
          address: publication.from,
          page: String(page),
          page_size: String(currentPageSize),
        },
      );

      let results: Array<z.infer<typeof ScrollTxItemSchema>>;
      let total: number | undefined;
      try {
        const unclaimedRes = await this.fetchWithDeadline(
          fallbackUrl,
          {
            method: 'GET',
            headers: { accept: 'application/json' },
          },
          originTxHash,
          deadlineAtMs,
        );
        assert(
          unclaimedRes.ok,
          `Scroll API /l2/unclaimed/withdrawals returned HTTP ${unclaimedRes.status}`,
        );
        ({ results, total } = await this.parseScrollResponse(
          unclaimedRes,
          originTxHash,
          deadlineAtMs,
        ));
      } catch (error) {
        if (
          error instanceof ScrollResponseTooLargeError &&
          currentPageSize > 1
        ) {
          currentPageSize = Math.max(1, Math.floor(currentPageSize / 2));
          offset = effectiveOffset;
          this.setFallbackCursor(cursorKey, offset, currentPageSize);
          continue;
        }
        this.setFallbackCursor(cursorKey, effectiveOffset, currentPageSize);
        throw error;
      }

      pagesFetched += 1;
      const matched = findNonceMatchedClaim(
        results,
        originTxHash,
        publication.nonce,
      );
      if (matched) {
        this.fallbackCursors.delete(cursorKey);
        return matched;
      }

      offset = effectiveOffset + results.length;
      this.setFallbackCursor(cursorKey, offset, currentPageSize);

      const reachedEnd =
        results.length === 0 ||
        (typeof total === 'number'
          ? offset >= total
          : results.length < currentPageSize);

      if (reachedEnd) {
        if (wrappedAround) {
          this.fallbackCursors.delete(cursorKey);
          return undefined;
        }
        wrappedAround = true;
        offset = 0;
        this.setFallbackCursor(cursorKey, 0, currentPageSize);
        continue;
      }

      if (wrappedAround && startOffset > 0 && offset >= startOffset) {
        this.fallbackCursors.delete(cursorKey);
        return undefined;
      }
    }

    throw new Error(
      `Scroll API /l2/unclaimed/withdrawals pagination budget (${maxPages} pages) exhausted for ${originTxHash}`,
    );
  }

  private async fetchWithDeadline(
    url: string,
    init: Omit<RequestInit, 'signal'>,
    identifier: string,
    deadlineAtMs: number,
  ): Promise<Response> {
    const remainingMs = deadlineAtMs - Date.now();
    if (remainingMs <= 0) {
      throw new ScrollLookupDeadlineError(identifier);
    }
    const requestTimeoutMs = Math.min(this.config.timeoutMs, remainingMs);
    try {
      return await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(requestTimeoutMs),
      });
    } catch (error) {
      if (isAbortOrTimeoutError(error) && Date.now() >= deadlineAtMs) {
        throw new ScrollLookupDeadlineError(identifier, error);
      }
      throw error;
    }
  }

  private cursorKey(
    baseUrl: string,
    originTxHash: string,
    publication: ScrollSentMessagePublication,
  ): string {
    return [
      redactScrollApiUrl(baseUrl),
      publication.from.toLowerCase(),
      originTxHash.toLowerCase(),
      publication.nonce.toString(),
    ].join('|');
  }

  private getFallbackCursor(key: string): FallbackCursorEntry | undefined {
    const entry = this.fallbackCursors.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.fallbackCursors.delete(key);
      return undefined;
    }
    return entry;
  }

  private setFallbackCursor(
    key: string,
    offset: number,
    pageSize: number,
  ): void {
    const now = Date.now();
    if (
      !this.fallbackCursors.has(key) &&
      this.fallbackCursors.size >= MAX_CURSOR_ENTRIES
    ) {
      for (const [k, v] of this.fallbackCursors) {
        if (now >= v.expiresAt) {
          this.fallbackCursors.delete(k);
        }
      }
      if (this.fallbackCursors.size >= MAX_CURSOR_ENTRIES) {
        const oldestKey = this.fallbackCursors.keys().next().value;
        if (oldestKey !== undefined) {
          this.fallbackCursors.delete(oldestKey);
        }
      }
    }
    this.fallbackCursors.set(key, {
      offset,
      pageSize,
      expiresAt: now + CURSOR_TTL_MS,
    });
  }

  private async parseScrollResponse(
    response: Response,
    identifier: string,
    deadlineAtMs: number,
  ): Promise<{
    results: Array<z.infer<typeof ScrollTxItemSchema>>;
    total: number | undefined;
  }> {
    const rawBody = await readBoundedBody(
      response,
      this.config.maxResponseBytes,
      identifier,
      deadlineAtMs,
    );
    const parsedJson: unknown = JSON.parse(rawBody);
    const envelope = ScrollApiResponseSchema.parse(parsedJson);
    assert(
      envelope.errcode === 0,
      `Scroll Bridge API returned errcode ${envelope.errcode}: ${envelope.errmsg ?? 'unknown'}`,
    );
    return {
      results: envelope.data?.results ?? [],
      total: envelope.data?.total,
    };
  }
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  identifier: string,
  deadlineAtMs: number,
): Promise<string> {
  const reader = response.body?.getReader();
  assert(reader, `Empty response stream for ${identifier}`);

  const chunks: Array<Uint8Array> = [];
  let total = 0;

  while (true) {
    if (Date.now() >= deadlineAtMs) {
      await reader.cancel();
      throw new ScrollLookupDeadlineError(identifier);
    }
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ScrollResponseTooLargeError(maxBytes, identifier);
    }
    chunks.push(step.value);
  }

  return Buffer.concat(chunks, total).toString('utf8');
}
