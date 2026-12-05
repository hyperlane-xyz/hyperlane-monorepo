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

const DEFAULT_MAX_FALLBACK_PAGES = 10;
const DEFAULT_FALLBACK_PAGE_SIZE = 100;

export interface ScrollBridgeFetcherConfig {
  timeoutMs: number;
  maxResponseBytes: number;
  maxFallbackPages?: number;
  fallbackPageSize?: number;
}

export type BatchWithdrawRootReader = (
  batchIndex: BigNumber,
) => Promise<{ finalized: boolean; withdrawRoot: string }>;

/** Signals that Scroll has not finalized the L2 batch on L1 yet; relayers should retry. */
export class ScrollProofPendingError extends LookupPendingError {
  constructor(identifier: string) {
    super(
      `Scroll withdrawal proof for ${identifier} is pending L1 batch finalization`,
    );
    this.name = 'ScrollProofPendingError';
  }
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
 * endpoint (`POST /txsbyhashes` primary route with paginated
 * `GET /l2/unclaimed/withdrawals` fallback).
 */
export class ScrollBridgeFetcher {
  constructor(
    private readonly serviceName: string,
    private readonly config: ScrollBridgeFetcherConfig,
  ) {}

  async fetchWithdrawalProof(
    baseUrl: string,
    originTxHash: string,
    publication: ScrollSentMessagePublication,
    logger: Logger,
    readBatchWithdrawRoot?: BatchWithdrawRootReader,
  ): Promise<ScrollWithdrawalProof> {
    const matchedClaim = await this.queryMatchingClaimInfo(
      baseUrl,
      originTxHash,
      publication,
      logger,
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

    const validated = validateScrollClaimInfo(matchedClaim, publication);
    if (!readBatchWithdrawRoot) {
      return validated;
    }

    const { finalized, withdrawRoot } = await readBatchWithdrawRoot(
      validated.batchIndex,
    );
    if (!finalized) {
      logger.info(
        {
          originTxHash,
          nonce: publication.nonce.toString(),
          batchIndex: validated.batchIndex.toString(),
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
  ): Promise<ScrollClaimInfo | undefined> {
    const byHashUrl = buildScrollEndpointUrl(baseUrl, '/txsbyhashes');
    const byHashRes = await fetch(byHashUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(this.config.timeoutMs),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ txs: [originTxHash] }),
    });

    if (byHashRes.ok) {
      const { results } = await this.parseScrollResponse(
        byHashRes,
        originTxHash,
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

    const maxPages = this.config.maxFallbackPages ?? DEFAULT_MAX_FALLBACK_PAGES;
    const pageSize = this.config.fallbackPageSize ?? DEFAULT_FALLBACK_PAGE_SIZE;
    assert(
      maxPages > 0 && pageSize > 0,
      'Invalid Scroll fallback pagination configuration',
    );

    let scannedCount = 0;
    for (let page = 1; page <= maxPages; page++) {
      const fallbackUrl = buildScrollEndpointUrl(
        baseUrl,
        '/l2/unclaimed/withdrawals',
        {
          address: publication.from,
          page: String(page),
          page_size: String(pageSize),
        },
      );
      const unclaimedRes = await fetch(fallbackUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(this.config.timeoutMs),
        headers: { accept: 'application/json' },
      });
      assert(
        unclaimedRes.ok,
        `Scroll API /l2/unclaimed/withdrawals returned HTTP ${unclaimedRes.status}`,
      );

      const { results, total } = await this.parseScrollResponse(
        unclaimedRes,
        originTxHash,
      );
      const matched = findNonceMatchedClaim(
        results,
        originTxHash,
        publication.nonce,
      );
      if (matched) {
        return matched;
      }

      scannedCount += results.length;
      const exhausted =
        results.length === 0 ||
        (typeof total === 'number'
          ? scannedCount >= total
          : results.length < pageSize);
      if (exhausted) {
        return undefined;
      }
    }

    throw new Error(
      `Scroll API /l2/unclaimed/withdrawals pagination budget (${maxPages} pages) exhausted for ${originTxHash}`,
    );
  }

  private async parseScrollResponse(
    response: Response,
    identifier: string,
  ): Promise<{
    results: Array<z.infer<typeof ScrollTxItemSchema>>;
    total: number | undefined;
  }> {
    const rawBody = await readBoundedBody(
      response,
      this.config.maxResponseBytes,
      identifier,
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
): Promise<string> {
  const reader = response.body?.getReader();
  assert(reader, `Empty response stream for ${identifier}`);

  const chunks: Array<Uint8Array> = [];
  let total = 0;

  while (true) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new Error(
        `Scroll Bridge API response exceeded ${maxBytes} bytes for ${identifier}`,
      );
    }
    chunks.push(step.value);
  }

  return Buffer.concat(chunks, total).toString('utf8');
}
