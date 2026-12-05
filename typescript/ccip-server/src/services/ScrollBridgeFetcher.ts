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
  ScrollClaimInfoSchema,
  type ScrollSentMessagePublication,
  type ScrollWithdrawalProof,
  validateScrollClaimInfo,
} from './scrollWithdrawalMatcher.js';

export interface ScrollBridgeFetcherConfig {
  timeoutMs: number;
  maxResponseBytes: number;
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

export function redactScrollApiUrl(url: string): string {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}`;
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

/**
 * Fetches finalized L2 -> L1 withdrawal proofs from a Scroll Bridge History API
 * endpoint (`POST /txsbyhashes` primary route with `GET /l2/unclaimed/withdrawals`
 * fallback).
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
  ): Promise<ScrollWithdrawalProof> {
    const cleanBase = baseUrl.replace(/\/$/, '');
    const items = await this.queryCandidateItems(
      cleanBase,
      originTxHash,
      publication.from,
      logger,
    );

    const matchingItem = items.find((item) => {
      if (item.hash.toLowerCase() !== originTxHash.toLowerCase()) {
        return false;
      }
      if (!item.claim_info) {
        return true;
      }
      return BigNumber.from(item.claim_info.nonce).eq(publication.nonce);
    });

    if (!matchingItem || !matchingItem.claim_info) {
      PrometheusMetrics.logUnhandledError(
        this.serviceName,
        UnhandledErrorReason.SCROLL_PROOF_PENDING,
      );
      throw new ScrollProofPendingError(originTxHash);
    }

    if (!matchingItem.claim_info.claimable) {
      logger.info(
        {
          originTxHash,
          nonce: publication.nonce.toString(),
          url: redactScrollApiUrl(cleanBase),
        },
        'Scroll withdrawal indexed but batch not yet claimable',
      );
      PrometheusMetrics.logUnhandledError(
        this.serviceName,
        UnhandledErrorReason.SCROLL_PROOF_PENDING,
      );
      throw new ScrollProofPendingError(originTxHash);
    }

    return validateScrollClaimInfo(matchingItem.claim_info, publication);
  }

  private async queryCandidateItems(
    cleanBase: string,
    originTxHash: string,
    checksumSender: string,
    logger: Logger,
  ): Promise<Array<z.infer<typeof ScrollTxItemSchema>>> {
    const byHashRes = await fetch(`${cleanBase}/txsbyhashes`, {
      method: 'POST',
      signal: AbortSignal.timeout(this.config.timeoutMs),
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ txs: [originTxHash] }),
    });

    if (byHashRes.ok) {
      return this.parseScrollResponse(byHashRes, originTxHash);
    }

    if (byHashRes.status !== 404 && byHashRes.status !== 405) {
      assert(
        byHashRes.ok,
        `Scroll API /txsbyhashes returned HTTP ${byHashRes.status}`,
      );
    }

    logger.debug(
      { status: byHashRes.status, url: redactScrollApiUrl(cleanBase) },
      'Falling back to GET /l2/unclaimed/withdrawals',
    );

    const fallbackUrl = `${cleanBase}/l2/unclaimed/withdrawals?address=${encodeURIComponent(checksumSender)}&page=1&page_size=100`;
    const unclaimedRes = await fetch(fallbackUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(this.config.timeoutMs),
      headers: { accept: 'application/json' },
    });
    assert(
      unclaimedRes.ok,
      `Scroll API /l2/unclaimed/withdrawals returned HTTP ${unclaimedRes.status}`,
    );

    return this.parseScrollResponse(unclaimedRes, originTxHash);
  }

  private async parseScrollResponse(
    response: Response,
    identifier: string,
  ): Promise<Array<z.infer<typeof ScrollTxItemSchema>>> {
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
    return envelope.data?.results ?? [];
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
