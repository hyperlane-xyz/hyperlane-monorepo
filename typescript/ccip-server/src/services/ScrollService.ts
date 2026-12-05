import { BigNumber, ethers } from 'ethers';
import { Logger } from 'pino';
import { z } from 'zod';

import {
  AbstractMessageIdAuthorizedIsm__factory,
  IL1ScrollMessenger__factory,
  IScrollChain__factory,
  IScrollL2ToL1Service__factory,
  ScrollL2ToL1Hook__factory,
  ScrollL2ToL1Ism__factory,
} from '@hyperlane-xyz/core';
import { MultiProvider } from '@hyperlane-xyz/sdk';
import {
  assert,
  parseMessage,
  redactErrorMessage,
  sleep,
} from '@hyperlane-xyz/utils';

import type { CcipApp } from '../http.js';
import {
  ABI_ROUTE_OPTIONS,
  type AbiRoute,
  createAbiHandler,
} from '../utils/abiHandler.js';
import {
  PrometheusMetrics,
  UnhandledErrorReason,
} from '../utils/prometheus.js';
import { RpcUnavailableError, readOnchain } from '../utils/rpcErrors.js';

import {
  BaseService,
  REGISTRY_URI_SCHEMA,
  ServiceConfigWithMultiProvider,
} from './BaseService.js';
import { HyperlaneService } from './HyperlaneService.js';
import {
  type BatchWithdrawRootReader,
  DEFAULT_LOOKUP_DEADLINE_MS,
  ScrollBridgeFetcher,
  ScrollProofPendingError,
  redactScrollApiUrl,
} from './ScrollBridgeFetcher.js';
import {
  type ScrollSentMessagePublication,
  type ScrollWithdrawalProof,
  findMatchingScrollSentMessage,
  verifyScrollWithdrawMerkleProof,
} from './scrollWithdrawalMatcher.js';

const AUTHORIZED_ISM_IFACE =
  AbstractMessageIdAuthorizedIsm__factory.createInterface();

const CommaSeparatedUrls = z
  .string()
  .transform((value) => value.split(',').map((url) => url.trim()))
  .pipe(z.array(z.string().url()).min(1));

const EnvSchema = z.object({
  HYPERLANE_EXPLORER_URL: z.string().url(),
  REGISTRY_URI: REGISTRY_URI_SCHEMA,
  /** Comma-separated Scroll Bridge History API base URLs (e.g. https://mainnet-api-bridge-v2.scroll.io/api). */
  SCROLL_BRIDGE_API_URLS: CommaSeparatedUrls,
  SCROLL_BRIDGE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  SCROLL_BRIDGE_LOOKUP_DEADLINE_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_LOOKUP_DEADLINE_MS),
  SCROLL_BRIDGE_MAX_BYTES: z.coerce.number().int().positive().default(131_072),
  SCROLL_BRIDGE_MAX_PAGES: z.coerce.number().int().positive().default(20),
  SCROLL_BRIDGE_MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  SCROLL_BRIDGE_RETRY_DELAY_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(1_000),
});

const EndpointFailureKind = {
  Pending: 'pending',
  Unavailable: 'unavailable',
  Mismatch: 'mismatch',
  RpcUnavailable: 'rpc_unavailable',
} as const;
type EndpointFailureKind =
  (typeof EndpointFailureKind)[keyof typeof EndpointFailureKind];

class ScrollEndpointError extends Error {
  constructor(
    readonly url: string,
    readonly kind: EndpointFailureKind,
    readonly reason: unknown,
  ) {
    super(
      `${redactScrollApiUrl(url)}: ${
        reason instanceof Error ? reason.message : String(reason)
      }`,
    );
    this.name = 'ScrollEndpointError';
  }
}

type ResolvedScrollRoute =
  | {
      alreadyVerified: true;
      l1Ism: string;
      l2Hook: string;
    }
  | {
      alreadyVerified: false;
      l1Ism: string;
      l1Rollup: string;
      l2Hook: string;
      l2Messenger: string;
    };

export interface OriginTransactionResolver {
  getOriginTransactionHashByMessageId(
    id: string,
    logger: Logger,
  ): Promise<string>;
}

export interface ScrollServiceConfig extends ServiceConfigWithMultiProvider {
  bridgeApiUrls: Array<string>;
  maxAttempts: number;
  baseRetryDelayMs: number;
  lookupDeadlineMs?: number;
  bridgeFetcher: Pick<ScrollBridgeFetcher, 'fetchWithdrawalProof'>;
  hyperlaneService: OriginTransactionResolver;
}

export type ScrollWithdrawalServiceTuple = [
  string,
  string,
  BigNumber,
  BigNumber,
  string,
  { batchIndex: BigNumber; merkleProof: string },
];

/**
 * CCIP-read service resolving finalized Scroll L2 -> L1 withdrawal Merkle proofs
 * for `ScrollL2ToL1Ism`.
 */
export class ScrollService extends BaseService {
  private readonly multiProvider: MultiProvider;
  private readonly bridgeApiUrls: Array<string>;
  private readonly maxAttempts: number;
  private readonly baseRetryDelayMs: number;
  private readonly lookupDeadlineMs: number;
  private readonly bridgeFetcher: Pick<
    ScrollBridgeFetcher,
    'fetchWithdrawalProof'
  >;
  private readonly hyperlaneService: OriginTransactionResolver;

  static async create(serviceName: string): Promise<ScrollService> {
    const env = EnvSchema.parse(process.env);
    const multiProvider = await BaseService.getMultiProvider(env.REGISTRY_URI);

    return new ScrollService({
      serviceName,
      multiProvider,
      bridgeApiUrls: env.SCROLL_BRIDGE_API_URLS,
      maxAttempts: env.SCROLL_BRIDGE_MAX_ATTEMPTS,
      baseRetryDelayMs: env.SCROLL_BRIDGE_RETRY_DELAY_MS,
      lookupDeadlineMs: env.SCROLL_BRIDGE_LOOKUP_DEADLINE_MS,
      bridgeFetcher: new ScrollBridgeFetcher(serviceName, {
        timeoutMs: env.SCROLL_BRIDGE_TIMEOUT_MS,
        lookupDeadlineMs: env.SCROLL_BRIDGE_LOOKUP_DEADLINE_MS,
        maxResponseBytes: env.SCROLL_BRIDGE_MAX_BYTES,
        maxFallbackPages: env.SCROLL_BRIDGE_MAX_PAGES,
      }),
      hyperlaneService: new HyperlaneService(
        serviceName,
        env.HYPERLANE_EXPLORER_URL,
      ),
    });
  }

  constructor(config: ScrollServiceConfig) {
    super(config);
    assert(
      config.bridgeApiUrls.length > 0,
      'At least one Scroll Bridge API URL is required',
    );
    assert(
      config.maxAttempts > 0,
      'At least one Scroll proof lookup attempt is required',
    );
    this.multiProvider = config.multiProvider;
    this.bridgeApiUrls = config.bridgeApiUrls;
    this.maxAttempts = config.maxAttempts;
    this.baseRetryDelayMs = config.baseRetryDelayMs;
    this.lookupDeadlineMs =
      config.lookupDeadlineMs ?? DEFAULT_LOOKUP_DEADLINE_MS;
    this.bridgeFetcher = config.bridgeFetcher;
    this.hyperlaneService = config.hyperlaneService;
  }

  registerRoutes(app: CcipApp, prefix: string): void {
    // CCIP-read spec: GET /getWithdrawalProof/:sender/:callData.json
    app.get<AbiRoute>(
      `${prefix}/getWithdrawalProof/:sender/:callData.json`,
      ABI_ROUTE_OPTIONS,
      async (request, reply) =>
        createAbiHandler(
          IScrollL2ToL1Service__factory,
          'getWithdrawalProof',
          (message: string, logger: Logger) =>
            this.getWithdrawalProof(
              message,
              request.params.sender,
              undefined,
              logger,
            ),
        )(request, reply),
    );

    // CCIP-read spec: POST /getWithdrawalProof
    app.post<AbiRoute>(
      `${prefix}/getWithdrawalProof`,
      ABI_ROUTE_OPTIONS,
      async (request, reply) => {
        const rawTxHash = request.body?.origin_tx_hash;
        const originTxHash =
          typeof rawTxHash === 'string' &&
          ethers.utils.isHexString(rawTxHash, 32)
            ? rawTxHash
            : undefined;
        const requestIsm = request.body?.sender;
        return createAbiHandler(
          IScrollL2ToL1Service__factory,
          'getWithdrawalProof',
          (message: string, logger: Logger) =>
            this.getWithdrawalProof(message, requestIsm, originTxHash, logger),
        )(request, reply);
      },
    );
  }

  async getWithdrawalProof(
    message: string,
    requestIsm: unknown,
    originTxHash: string | undefined,
    logger: Logger,
  ): Promise<ScrollWithdrawalServiceTuple> {
    const deadlineAtMs = Date.now() + this.lookupDeadlineMs;
    const log = this.addLoggerServiceContext(logger);
    const messageId = ethers.utils.keccak256(message);
    const parsed = parseMessage(message);

    log.info(
      {
        messageId,
        origin: parsed.origin,
        destination: parsed.destination,
        nonce: parsed.nonce,
      },
      'Processing Scroll withdrawal proof request',
    );

    const route = await this.resolveRoute(
      parsed.origin,
      parsed.destination,
      requestIsm,
      message,
      log,
    );

    if (route.alreadyVerified) {
      log.info(
        { messageId, l1Ism: route.l1Ism },
        'Scroll withdrawal already verified on L1 ISM; returning fast-path CCIP response',
      );
      return [
        route.l2Hook,
        route.l1Ism,
        BigNumber.from(0),
        BigNumber.from(0),
        AUTHORIZED_ISM_IFACE.encodeFunctionData('preVerifyMessage', [
          messageId,
          BigNumber.from(0),
        ]),
        {
          batchIndex: BigNumber.from(0),
          merkleProof: '0x',
        },
      ];
    }

    const { l1Ism, l1Rollup, l2Hook, l2Messenger } = route;

    const txHash = await this.resolveOriginTxHash(originTxHash, messageId, log);
    let receipt: ethers.providers.TransactionReceipt | null;
    try {
      receipt = await readOnchain(() =>
        this.multiProvider
          .getProvider(parsed.origin)
          .getTransactionReceipt(txHash),
      );
    } catch (error) {
      if (error instanceof RpcUnavailableError) {
        PrometheusMetrics.logUnhandledError(
          this.config.serviceName,
          UnhandledErrorReason.RPC_UNAVAILABLE,
        );
      }
      throw error;
    }
    assert(receipt, `No receipt found for Scroll origin transaction ${txHash}`);
    assert(
      receipt.status === 1,
      `Scroll origin transaction ${txHash} reverted`,
    );

    const publication = this.extractPublication(receipt.logs, {
      l2Messenger,
      l2Hook,
      l1Ism,
      messageId,
    });

    const proof = await this.fetchFinalizedProof(
      parsed.destination,
      l1Rollup,
      txHash,
      publication,
      deadlineAtMs,
      log,
    );

    log.info(
      {
        messageId,
        nonce: publication.nonce.toString(),
        batchIndex: proof.batchIndex.toString(),
      },
      'Resolved finalized Scroll withdrawal proof',
    );

    return [
      publication.from,
      publication.to,
      publication.value,
      publication.nonce,
      publication.data,
      {
        batchIndex: proof.batchIndex,
        merkleProof: proof.merkleProof,
      },
    ];
  }

  private async resolveRoute(
    originDomain: number,
    destinationDomain: number,
    requestIsm: unknown,
    message: string,
    logger: Logger,
  ): Promise<ResolvedScrollRoute> {
    try {
      assert(
        typeof requestIsm === 'string' && ethers.utils.isAddress(requestIsm),
        'Invalid Scroll CCIP ISM sender',
      );
      const l1Ism = ethers.utils.getAddress(requestIsm);

      const originChain = this.multiProvider.tryGetChainName(originDomain);
      const destinationChain =
        this.multiProvider.tryGetChainName(destinationDomain);
      assert(originChain, `Unknown Hyperlane origin domain ${originDomain}`);
      assert(
        destinationChain,
        `Unknown Hyperlane destination domain ${destinationDomain}`,
      );
      assert(
        this.multiProvider.tryGetProvider(originChain) !== null,
        `Hyperlane origin domain ${originDomain} has no configured RPC provider`,
      );
      assert(
        this.multiProvider.tryGetProvider(destinationChain) !== null,
        `Hyperlane destination domain ${destinationDomain} has no configured RPC provider`,
      );

      const destinationProvider =
        this.multiProvider.getProvider(destinationDomain);

      const ismContract = ScrollL2ToL1Ism__factory.connect(
        l1Ism,
        destinationProvider,
      );
      const [authorizedHookBytes32, l1MessengerRaw, alreadyVerified] =
        await readOnchain(() =>
          Promise.all([
            ismContract.authorizedHook(),
            ismContract.l1Messenger(),
            ismContract.isVerified(message),
          ]),
        );
      assert(
        authorizedHookBytes32 !== ethers.constants.HashZero,
        `ScrollL2ToL1Ism ${l1Ism} has no authorizedHook configured`,
      );
      const l2Hook = ethers.utils.getAddress(
        ethers.utils.hexDataSlice(authorizedHookBytes32, 12),
      );
      const l1Messenger = ethers.utils.getAddress(l1MessengerRaw);
      assert(
        l1Messenger !== ethers.constants.AddressZero,
        `ScrollL2ToL1Ism ${l1Ism} has invalid L1 messenger`,
      );

      if (alreadyVerified) {
        return { alreadyVerified: true, l1Ism, l2Hook };
      }

      const originProvider = this.multiProvider.getProvider(originDomain);
      const l1MessengerContract = IL1ScrollMessenger__factory.connect(
        l1Messenger,
        destinationProvider,
      );
      const hookContract = ScrollL2ToL1Hook__factory.connect(
        l2Hook,
        originProvider,
      );
      const [l1RollupRaw, l2MessengerRaw] = await readOnchain(() =>
        Promise.all([l1MessengerContract.rollup(), hookContract.l2Messenger()]),
      );
      const l1Rollup = ethers.utils.getAddress(l1RollupRaw);
      const l2Messenger = ethers.utils.getAddress(l2MessengerRaw);
      assert(
        l1Rollup !== ethers.constants.AddressZero,
        `L1ScrollMessenger ${l1Messenger} reported zero rollup address`,
      );
      assert(
        l2Messenger !== ethers.constants.AddressZero,
        `ScrollL2ToL1Hook ${l2Hook} reported zero L2 messenger address`,
      );

      return {
        alreadyVerified: false,
        l1Ism,
        l1Rollup,
        l2Hook,
        l2Messenger,
      };
    } catch (error) {
      const reason =
        error instanceof RpcUnavailableError
          ? UnhandledErrorReason.RPC_UNAVAILABLE
          : UnhandledErrorReason.SCROLL_ROUTE_NOT_CONFIGURED;
      PrometheusMetrics.logUnhandledError(this.config.serviceName, reason);
      logger.error(
        {
          originDomain,
          destinationDomain,
          requestIsm,
          error_reason: reason,
          error: redactErrorMessage(error),
        },
        'Unable to resolve Scroll L2->L1 route',
      );
      throw error;
    }
  }

  private extractPublication(
    logs: ReadonlyArray<{
      address: string;
      topics: Array<string>;
      data: string;
    }>,
    expected: {
      l2Messenger: string;
      l2Hook: string;
      l1Ism: string;
      messageId: string;
    },
  ): ScrollSentMessagePublication {
    try {
      return findMatchingScrollSentMessage(logs, expected);
    } catch (error) {
      const isAmbiguous =
        error instanceof Error && error.message.includes('Ambiguous');
      PrometheusMetrics.logUnhandledError(
        this.config.serviceName,
        isAmbiguous
          ? UnhandledErrorReason.SCROLL_PUBLICATION_AMBIGUOUS
          : UnhandledErrorReason.SCROLL_PUBLICATION_NOT_FOUND,
      );
      throw error;
    }
  }

  private async fetchFinalizedProof(
    destinationDomain: number,
    l1Rollup: string,
    originTxHash: string,
    publication: ScrollSentMessagePublication,
    deadlineAtMs: number,
    logger: Logger,
  ): Promise<ScrollWithdrawalProof> {
    const destinationProvider =
      this.multiProvider.getProvider(destinationDomain);
    const rollupContract = IScrollChain__factory.connect(
      l1Rollup,
      destinationProvider,
    );

    for (let attempt = 0; ; attempt++) {
      let failures: Array<ScrollEndpointError>;
      try {
        return await Promise.any(
          this.bridgeApiUrls.map((url) =>
            this.fetchFromEndpoint(
              url,
              destinationProvider,
              rollupContract,
              originTxHash,
              publication,
              deadlineAtMs,
              logger,
            ),
          ),
        );
      } catch (error) {
        assert(
          error instanceof AggregateError,
          `Unexpected Scroll proof lookup failure for ${originTxHash}`,
        );
        failures = error.errors.filter(
          (err): err is ScrollEndpointError =>
            err instanceof ScrollEndpointError,
        );
        assert(
          failures.length === this.bridgeApiUrls.length,
          `Unexpected Scroll endpoint error count for ${originTxHash}`,
        );
      }

      const pending = failures.find(
        ({ kind }) => kind === EndpointFailureKind.Pending,
      );
      if (pending && attempt + 1 < this.maxAttempts) {
        const delayMs = this.backoffMs(attempt);
        if (Date.now() + delayMs < deadlineAtMs) {
          await sleep(delayMs);
          continue;
        }
      }

      const rpcFailure = failures.find(
        ({ kind }) => kind === EndpointFailureKind.RpcUnavailable,
      );
      if (
        rpcFailure &&
        failures.every(
          ({ kind }) => kind === EndpointFailureKind.RpcUnavailable,
        )
      ) {
        PrometheusMetrics.logUnhandledError(
          this.config.serviceName,
          UnhandledErrorReason.RPC_UNAVAILABLE,
        );
        throw rpcFailure.reason;
      }

      PrometheusMetrics.logUnhandledError(
        this.config.serviceName,
        failures.every(({ kind }) => kind === EndpointFailureKind.Mismatch)
          ? UnhandledErrorReason.SCROLL_PROOF_MISMATCH
          : UnhandledErrorReason.SCROLL_PROOF_UNAVAILABLE,
      );
      if (pending?.reason instanceof ScrollProofPendingError) {
        throw pending.reason;
      }
      throw new Error(
        `No Scroll endpoint served a finalized proof for ${originTxHash}: ${failures
          .map(({ message }) => message)
          .join('; ')}`,
      );
    }
  }

  private async fetchFromEndpoint(
    url: string,
    destinationProvider: ethers.providers.Provider,
    rollupContract: ReturnType<typeof IScrollChain__factory.connect>,
    originTxHash: string,
    publication: ScrollSentMessagePublication,
    deadlineAtMs: number,
    logger: Logger,
  ): Promise<ScrollWithdrawalProof> {
    try {
      let verifiedAgainstL1 = false;
      const readBatchWithdrawRoot: BatchWithdrawRootReader = async (
        batchIndex: BigNumber,
      ) => {
        const blockTag = await readOnchain(() =>
          destinationProvider.getBlockNumber(),
        );
        const [finalized, withdrawRoot] = await readOnchain(() =>
          Promise.all([
            rollupContract.isBatchFinalized(batchIndex, { blockTag }),
            rollupContract.withdrawRoots(batchIndex, { blockTag }),
          ]),
        );
        verifiedAgainstL1 = true;
        return { finalized, withdrawRoot };
      };

      const proof = await this.bridgeFetcher.fetchWithdrawalProof(
        url,
        originTxHash,
        publication,
        logger,
        readBatchWithdrawRoot,
        deadlineAtMs,
      );

      if (!verifiedAgainstL1) {
        assert(
          proof.batchIndex.gte(0) &&
            proof.batchIndex.lte(ethers.constants.MaxUint256),
          'Scroll claim_info batch_index must be a uint256',
        );
        const { finalized, withdrawRoot } = await readBatchWithdrawRoot(
          proof.batchIndex,
        );
        if (!finalized) {
          throw new ScrollProofPendingError(originTxHash);
        }
        assert(
          verifyScrollWithdrawMerkleProof(
            withdrawRoot,
            publication,
            proof.merkleProof,
          ),
          'Scroll claim_info merkle_proof does not match finalized L1 withdrawRoot',
        );
      }

      return proof;
    } catch (error) {
      if (error instanceof ScrollProofPendingError) {
        throw new ScrollEndpointError(url, EndpointFailureKind.Pending, error);
      }
      if (error instanceof RpcUnavailableError) {
        throw new ScrollEndpointError(
          url,
          EndpointFailureKind.RpcUnavailable,
          error,
        );
      }
      const isMismatch =
        error instanceof Error &&
        error.message.startsWith('Scroll claim_info ');
      const kind = isMismatch
        ? EndpointFailureKind.Mismatch
        : EndpointFailureKind.Unavailable;
      const wrapped = new ScrollEndpointError(url, kind, error);
      logger.warn(
        { originTxHash, error: wrapped.message },
        'Scroll Bridge API endpoint lookup failed',
      );
      throw wrapped;
    }
  }

  private backoffMs(attempt: number): number {
    const base = this.baseRetryDelayMs * 2 ** attempt;
    return base + Math.floor(Math.random() * this.baseRetryDelayMs);
  }

  private async resolveOriginTxHash(
    originTxHash: string | undefined,
    messageId: string,
    logger: Logger,
  ): Promise<string> {
    if (originTxHash) {
      logger.info({ originTxHash, messageId }, 'Using tx hash from relayer');
      return originTxHash;
    }
    logger.info(
      { messageId },
      'No tx hash from relayer, falling back to Explorer lookup',
    );
    const txHash =
      await this.hyperlaneService.getOriginTransactionHashByMessageId(
        messageId,
        logger,
      );
    assert(txHash, `Unable to resolve origin transaction for ${messageId}`);
    return txHash;
  }
}
