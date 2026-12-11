import {
  BigNumber,
  Contract,
  constants,
  type providers,
  utils as ethersUtils,
} from 'ethers';
import fs from 'fs';
import path from 'path';
import { type Logger } from 'pino';

import { TokenRouter__factory } from '@hyperlane-xyz/core';
import {
  type ChainName,
  ChainTechnicalStack,
  DEFAULT_SCALE,
  type MultiProvider,
  type NormalizedScale,
  TokenStandard,
  localAmountFromMessage,
} from '@hyperlane-xyz/sdk';
import { isMissingSelectorCallException } from '@hyperlane-xyz/sdk/utils/contract';
import { type Address, rootLogger } from '@hyperlane-xyz/utils';

import {
  type ChainCycleSummary,
  DEFAULT_MAX_TRANSFER_ATTEMPTS,
  type DustActionRecord,
  type DustCycleSummary,
  type DusterChainTarget,
  type DusterPersistedState,
  DusterPersistedStateSchema,
  MAX_TIMER_DELAY_MS,
  type MonitoredRouter,
  type PendingDustSubmission,
} from './types.js';

const BYTES32_HEX_REGEX = /^0x[0-9a-fA-F]{64}$/;
const ZERO_UPPER_12_BYTES = '0'.repeat(24);
const DEFAULT_FALLBACK_REORG_BLOCKS = 32;
const STANDARD_ETH_TRANSFER_GAS = 21_000n;
const MAX_RECONCILE_BLOCK_SCAN = 2_000;
const OP_STACK_GAS_PRICE_ORACLE = '0x420000000000000000000000000000000000000F';
const EXECUTION_REVERT_MESSAGE_REGEX =
  /\brevert(ed)?\b|\bout of gas\b|\binvalid opcode\b/i;

const LEGACY_SCALE_ABI = ['function scale() view returns (uint256)'];
const SYNTHETIC_REBASE_ABI = [
  'function sharesToAssets(uint256 _shares) view returns (uint256)',
];
const COLLATERAL_VAULT_ROUTER_ABI = ['function vault() view returns (address)'];
const ERC4626_VAULT_ABI = [
  'function convertToAssets(uint256 shares) view returns (uint256)',
];
const OP_STACK_ORACLE_ABI = [
  'function getL1Fee(bytes _data) view returns (uint256)',
  'function getOperatorFee(uint256 _gasLimit) view returns (uint256)',
];

class DefiniteDustTxFailureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DefiniteDustTxFailureError';
  }
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isTransactionReceiptLike(
  value: unknown,
): value is providers.TransactionReceipt {
  return (
    isObjectRecord(value) &&
    typeof value.transactionHash === 'string' &&
    typeof value.blockNumber === 'number'
  );
}

function isRecipientExecutionRevert(error: unknown): boolean {
  if (!isObjectRecord(error)) {
    return false;
  }
  const nested = isObjectRecord(error.error)
    ? error.error
    : isObjectRecord(error.cause)
      ? error.cause
      : undefined;
  if (nested && (nested.code === 3 || nested.code === -32015)) {
    return true;
  }
  const candidateTexts = [
    error.reason,
    error.message,
    nested?.reason,
    nested?.message,
    nested?.data,
  ];
  return candidateTexts.some(
    (entry) =>
      typeof entry === 'string' && EXECUTION_REVERT_MESSAGE_REGEX.test(entry),
  );
}

/**
 * Decodes a 32-byte Hyperlane message recipient into a checksummed EVM address.
 * Returns null if the bytes32 value is malformed, represents the zero address,
 * or has non-zero upper 12 bytes (which indicates a non-EVM 32-byte address).
 */
export function decodeEvmRecipientBytes32(bytes32: string): Address | null {
  if (typeof bytes32 !== 'string' || !BYTES32_HEX_REGEX.test(bytes32)) {
    return null;
  }
  if (bytes32.slice(2, 26) !== ZERO_UPPER_12_BYTES) {
    return null;
  }
  const address = ethersUtils.getAddress('0x' + bytes32.slice(26));
  if (address === constants.AddressZero) {
    return null;
  }
  return address;
}

/**
 * Resolves the highest confirmed block height for an EVM chain.
 * Supports explicit numeric confirmation depths as well as chain metadata
 * `blocks.reorgPeriod` (both numeric offsets and named tags like `finalized`).
 */
export async function resolveConfirmedBlockNumber(
  multiProvider: MultiProvider,
  chainName: ChainName,
  explicitConfirmations?: number,
  logger?: Logger,
): Promise<number> {
  const provider = multiProvider.getProvider(chainName);

  if (explicitConfirmations !== undefined) {
    const latest = await provider.getBlockNumber();
    return Math.max(0, latest - Math.max(0, explicitConfirmations));
  }

  const metadata = multiProvider.tryGetChainMetadata(chainName);
  const reorgPeriod = metadata?.blocks?.reorgPeriod ?? 0;

  if (typeof reorgPeriod === 'string') {
    if (reorgPeriod === 'latest' || reorgPeriod === 'pending') {
      return provider.getBlockNumber();
    }
    try {
      const taggedBlock = await provider.getBlock(reorgPeriod);
      if (
        taggedBlock &&
        Number.isSafeInteger(taggedBlock.number) &&
        taggedBlock.number >= 0
      ) {
        return taggedBlock.number;
      }
      logger?.warn(
        { chain: chainName, blockTag: reorgPeriod },
        `Provider returned empty block for '${reorgPeriod}'; falling back to numeric confirmation depth`,
      );
    } catch (error) {
      logger?.warn(
        { chain: chainName, blockTag: reorgPeriod, error },
        `Provider failed resolving '${reorgPeriod}' block; falling back to numeric confirmation depth`,
      );
    }
    const latest = await provider.getBlockNumber();
    return Math.max(0, latest - DEFAULT_FALLBACK_REORG_BLOCKS);
  }

  const latest = await provider.getBlockNumber();
  return Math.max(0, latest - Math.max(0, reorgPeriod));
}

export interface WarpRecipientDusterOptions {
  pollIntervalMs: number;
  recipientCooldownMs: number;
  dryRun: boolean;
  maxTransferAttempts?: number;
  stateFile?: string;
  logger?: Logger;
  now?: () => number;
}

interface ObservedCandidate {
  workItemId: string;
  router: MonitoredRouter;
  recipient: Address;
  originDomain: number;
  transferAmountBaseUnits: bigint;
  transferTxHash: string;
  blockNumber: number;
  logIndex: number;
}

function buildWorkItemId(
  routerAddress: Address,
  txHash: string,
  logIndex: number,
): string {
  return `${routerAddress.toLowerCase()}:${txHash.toLowerCase()}:${logIndex}`;
}

export class WarpRecipientDuster {
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly maxTransferAttempts: number;
  private readonly routerScaleCache = new Map<string, NormalizedScale>();
  private state: DusterPersistedState;
  private running = false;
  private runGeneration = 0;
  private activeLoopPromise: Promise<void> | null = null;
  private wakeSleep: (() => void) | null = null;

  constructor(
    private readonly multiProvider: MultiProvider,
    private readonly targets: readonly DusterChainTarget[],
    private readonly options: WarpRecipientDusterOptions,
  ) {
    this.logger =
      options.logger ?? rootLogger.child({ module: 'warp-recipient-duster' });
    this.now = options.now ?? (() => Date.now());
    this.maxTransferAttempts = Math.max(
      1,
      options.maxTransferAttempts ?? DEFAULT_MAX_TRANSFER_ATTEMPTS,
    );
    this.state = this.loadState();
  }

  private loadState(): DusterPersistedState {
    const stateFile = this.options.stateFile;
    if (!stateFile || !fs.existsSync(stateFile)) {
      return DusterPersistedStateSchema.parse({});
    }
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return DusterPersistedStateSchema.parse(raw);
  }

  private persistState(): void {
    const stateFile = this.options.stateFile;
    if (!stateFile || this.options.dryRun) {
      return;
    }
    const dir = path.dirname(stateFile);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${stateFile}.tmp.${process.pid}`;
    const payload = JSON.stringify(this.state, null, 2) + '\n';

    try {
      const tmpFd = fs.openSync(tmpPath, 'w', 0o600);
      try {
        fs.writeFileSync(tmpFd, payload, 'utf8');
        fs.fsyncSync(tmpFd);
      } finally {
        fs.closeSync(tmpFd);
      }
    } catch (error) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch (cleanupError) {
        this.logger.debug(
          { tmpPath, error: cleanupError },
          'Failed to clean up temporary checkpoint file after write failure',
        );
      }
      throw error;
    }

    fs.renameSync(tmpPath, stateFile);
    const dirFd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dirFd);
    } finally {
      fs.closeSync(dirFd);
    }
  }

  private tryPersistState(
    chainName: ChainName,
    checkpointErrors: string[],
    contextMessage: string,
  ): { ok: true } | { ok: false; message: string } {
    if (!this.options.stateFile || this.options.dryRun) {
      return { ok: true };
    }
    try {
      this.persistState();
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      checkpointErrors.push(message);
      this.logger.error(
        {
          chain: chainName,
          stateFile: this.options.stateFile,
          error: message,
        },
        contextMessage,
      );
      return { ok: false, message };
    }
  }

  private getLastDustedTimestamp(
    chainName: ChainName,
    recipient: Address,
  ): number | undefined {
    return this.state.dustedRecipients[chainName]?.[recipient.toLowerCase()];
  }

  private recordDustedTimestamp(
    chainName: ChainName,
    recipient: Address,
    timestampMs: number,
  ): void {
    if (!this.state.dustedRecipients[chainName]) {
      this.state.dustedRecipients[chainName] = {};
    }
    this.state.dustedRecipients[chainName][recipient.toLowerCase()] =
      timestampMs;
  }

  private isTransferCompleted(
    chainName: ChainName,
    workItemId: string,
  ): boolean {
    return this.state.completedTransfers[chainName]?.[workItemId] !== undefined;
  }

  private markTransferCompleted(
    chainName: ChainName,
    workItemId: string,
    blockNumber: number,
  ): void {
    if (!this.state.completedTransfers[chainName]) {
      this.state.completedTransfers[chainName] = {};
    }
    this.state.completedTransfers[chainName][workItemId] = blockNumber;
  }

  private pruneCompletedTransfersThrough(
    chainName: ChainName,
    completedBlock: number,
  ): void {
    const chainMap = this.state.completedTransfers[chainName];
    if (!chainMap) {
      return;
    }
    for (const [workItemId, blockNumber] of Object.entries(chainMap)) {
      if (blockNumber <= completedBlock) {
        delete chainMap[workItemId];
      }
    }
    if (Object.keys(chainMap).length === 0) {
      delete this.state.completedTransfers[chainName];
    }
  }

  private incrementTransferFailureCount(
    chainName: ChainName,
    workItemId: string,
  ): number {
    if (!this.state.transferFailureCounts[chainName]) {
      this.state.transferFailureCounts[chainName] = {};
    }
    const next =
      (this.state.transferFailureCounts[chainName][workItemId] ?? 0) + 1;
    this.state.transferFailureCounts[chainName][workItemId] = next;
    return next;
  }

  private clearTransferFailureCount(
    chainName: ChainName,
    workItemId: string,
  ): void {
    const chainMap = this.state.transferFailureCounts[chainName];
    if (!chainMap) {
      return;
    }
    delete chainMap[workItemId];
    if (Object.keys(chainMap).length === 0) {
      delete this.state.transferFailureCounts[chainName];
    }
  }

  private getPendingSubmission(
    chainName: ChainName,
    workItemId: string,
  ): PendingDustSubmission | undefined {
    return this.state.pendingSubmissions[chainName]?.[workItemId];
  }

  private setPendingSubmission(
    chainName: ChainName,
    workItemId: string,
    submission: PendingDustSubmission,
  ): void {
    if (!this.state.pendingSubmissions[chainName]) {
      this.state.pendingSubmissions[chainName] = {};
    }
    this.state.pendingSubmissions[chainName][workItemId] = submission;
  }

  private clearPendingSubmission(
    chainName: ChainName,
    workItemId: string,
  ): void {
    const chainMap = this.state.pendingSubmissions[chainName];
    if (!chainMap) {
      return;
    }
    delete chainMap[workItemId];
    if (Object.keys(chainMap).length === 0) {
      delete this.state.pendingSubmissions[chainName];
    }
  }

  private getKnownResumeBlock(chainName: ChainName): number {
    const cursor = this.state.lastProcessedBlocks[chainName];
    if (cursor !== undefined) {
      return cursor + 1;
    }
    return this.state.pendingStartBlocks[chainName] ?? 0;
  }

  private async resolveRouterScale(
    chainName: ChainName,
    provider: providers.Provider,
    routerInfo: MonitoredRouter,
  ): Promise<NormalizedScale> {
    if (routerInfo.scale !== undefined) {
      return routerInfo.scale;
    }
    const cacheKey = `${chainName}:${routerInfo.address.toLowerCase()}`;
    const cached = this.routerScaleCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    let resolved: NormalizedScale;
    const routerContract = TokenRouter__factory.connect(
      routerInfo.address,
      provider,
    );
    try {
      const [numeratorBn, denominatorBn] = await Promise.all([
        routerContract.scaleNumerator(),
        routerContract.scaleDenominator(),
      ]);
      const numerator = numeratorBn.toBigInt();
      const denominator = denominatorBn.toBigInt();
      if (numerator <= 0n || denominator <= 0n) {
        throw new Error(
          `Router ${routerInfo.address} on ${chainName} returned non-positive scale ${numerator}/${denominator}`,
        );
      }
      resolved = { numerator, denominator };
    } catch (fractionError) {
      if (!isMissingSelectorCallException(fractionError)) {
        throw fractionError;
      }
      try {
        const legacyRouter = new Contract(
          routerInfo.address,
          LEGACY_SCALE_ABI,
          provider,
        );
        const legacyScaleValue: unknown = await legacyRouter.scale();
        if (!BigNumber.isBigNumber(legacyScaleValue)) {
          throw new Error(
            `Unexpected scale() return value from router ${routerInfo.address} on ${chainName}`,
          );
        }
        const numerator = legacyScaleValue.toBigInt();
        if (numerator <= 0n) {
          throw new Error(
            `Router ${routerInfo.address} on ${chainName} returned non-positive legacy scale ${numerator}`,
          );
        }
        resolved = { numerator, denominator: 1n };
      } catch (legacyError) {
        if (!isMissingSelectorCallException(legacyError)) {
          throw legacyError;
        }
        this.logger.debug(
          {
            chain: chainName,
            router: routerInfo.address,
          },
          'Router does not implement scale getters; caching 1:1 inbound scale',
        );
        resolved = DEFAULT_SCALE;
      }
    }

    this.routerScaleCache.set(cacheKey, resolved);
    return resolved;
  }

  private async resolveCreditedTransferAmount(
    chainName: ChainName,
    provider: providers.Provider,
    routerInfo: MonitoredRouter,
    rawMessageAmount: bigint,
  ): Promise<bigint> {
    if (rawMessageAmount === 0n) {
      return 0n;
    }
    if (
      routerInfo.scale === undefined &&
      routerInfo.minTransferAmountBaseUnits === 0n
    ) {
      return rawMessageAmount;
    }

    const scale = await this.resolveRouterScale(
      chainName,
      provider,
      routerInfo,
    );
    const inboundAmount = localAmountFromMessage(rawMessageAmount, scale);
    if (inboundAmount === 0n || routerInfo.minTransferAmountBaseUnits === 0n) {
      return inboundAmount;
    }

    if (routerInfo.standard === TokenStandard.EvmHypSyntheticRebase) {
      const rebaseRouter = new Contract(
        routerInfo.address,
        SYNTHETIC_REBASE_ABI,
        provider,
      );
      const assetsValue: unknown =
        await rebaseRouter.sharesToAssets(inboundAmount);
      if (!BigNumber.isBigNumber(assetsValue)) {
        throw new Error(
          `Unexpected sharesToAssets return value from rebase router ${routerInfo.address} on ${chainName}`,
        );
      }
      return assetsValue.toBigInt();
    }

    if (
      routerInfo.standard === TokenStandard.EvmHypRebaseCollateral ||
      routerInfo.standard === TokenStandard.EvmHypOwnerCollateral
    ) {
      const vaultRouter = new Contract(
        routerInfo.address,
        COLLATERAL_VAULT_ROUTER_ABI,
        provider,
      );
      const vaultAddr: unknown = await vaultRouter.vault();
      if (
        typeof vaultAddr !== 'string' ||
        !ethersUtils.isAddress(vaultAddr) ||
        vaultAddr === constants.AddressZero
      ) {
        throw new Error(
          `Invalid vault address returned by collateral vault router ${routerInfo.address} on ${chainName}`,
        );
      }
      const vault = new Contract(vaultAddr, ERC4626_VAULT_ABI, provider);
      const assetsValue: unknown = await vault.convertToAssets(inboundAmount);
      if (!BigNumber.isBigNumber(assetsValue)) {
        throw new Error(
          `Unexpected convertToAssets return value from vault ${vaultAddr} on ${chainName}`,
        );
      }
      return assetsValue.toBigInt();
    }

    return inboundAmount;
  }

  stop(): void {
    this.running = false;
    this.runGeneration += 1;
    if (this.wakeSleep) {
      const wake = this.wakeSleep;
      this.wakeSleep = null;
      wake();
    }
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.running) {
      return;
    }
    if (signal?.aborted) {
      return;
    }

    const myGeneration = ++this.runGeneration;
    this.running = true;

    const onAbort = () => {
      if (this.runGeneration === myGeneration) {
        this.stop();
      }
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const previousLoop = this.activeLoopPromise;
    let currentLoop: Promise<void> | null = null;
    currentLoop = (async () => {
      try {
        if (previousLoop) {
          await previousLoop;
        }
        if (!this.running || this.runGeneration !== myGeneration) {
          return;
        }

        this.logger.info(
          {
            chains: this.targets.map((t) => t.chainName),
            pollIntervalMs: this.options.pollIntervalMs,
            dryRun: this.options.dryRun,
          },
          'Starting Warp Route recipient duster daemon',
        );

        while (this.running && this.runGeneration === myGeneration) {
          try {
            await this.runCycle();
          } catch (error) {
            this.logger.error({ error }, 'Error during warp duster poll cycle');
          }
          if (!this.running || this.runGeneration !== myGeneration) {
            break;
          }
          await this.interruptibleSleep(
            this.options.pollIntervalMs,
            myGeneration,
          );
        }
      } finally {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        if (this.runGeneration === myGeneration) {
          this.running = false;
        }
        if (this.activeLoopPromise === currentLoop) {
          this.activeLoopPromise = null;
        }
      }
    })();

    this.activeLoopPromise = currentLoop;
    await currentLoop;
  }

  private async interruptibleSleep(
    ms: number,
    generation: number,
  ): Promise<void> {
    let remaining = ms;
    while (remaining > 0 && this.running && this.runGeneration === generation) {
      const slice = Math.min(remaining, MAX_TIMER_DELAY_MS);
      const startedAt = Date.now();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.wakeSleep = null;
          resolve();
        }, slice);
        this.wakeSleep = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      remaining -= Math.max(1, Date.now() - startedAt);
    }
  }

  async runCycle(): Promise<DustCycleSummary> {
    const chainSummaries: ChainCycleSummary[] = [];

    for (const target of this.targets) {
      try {
        const summary = await this.processChainTarget(target);
        chainSummaries.push(summary);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(
          { chain: target.chainName, error: message },
          'Failed to scan chain target during warp duster cycle; preserving cursor for retry',
        );
        const resumeBlock = this.getKnownResumeBlock(target.chainName);
        chainSummaries.push({
          chainName: target.chainName,
          fromBlock: resumeBlock,
          toBlock: resumeBlock,
          eventsObserved: 0,
          eligibleTransfers: 0,
          dustedCount: 0,
          dryRunCount: 0,
          skippedCount: 0,
          failedCount: 1,
          terminalFailedCount: 0,
          checkpointErrors: [],
          chainError: message,
          actions: [],
        });
      }
    }

    return {
      chains: chainSummaries,
      totalEventsObserved: chainSummaries.reduce(
        (acc, s) => acc + s.eventsObserved,
        0,
      ),
      totalDusted: chainSummaries.reduce((acc, s) => acc + s.dustedCount, 0),
      totalDryRun: chainSummaries.reduce((acc, s) => acc + s.dryRunCount, 0),
      totalSkipped: chainSummaries.reduce((acc, s) => acc + s.skippedCount, 0),
      totalFailed: chainSummaries.reduce((acc, s) => acc + s.failedCount, 0),
      totalTerminalFailed: chainSummaries.reduce(
        (acc, s) => acc + s.terminalFailedCount,
        0,
      ),
      totalCheckpointErrors: chainSummaries.reduce(
        (acc, s) => acc + s.checkpointErrors.length,
        0,
      ),
    };
  }

  private async processChainTarget(
    target: DusterChainTarget,
  ): Promise<ChainCycleSummary> {
    const { chainName } = target;
    const provider = this.multiProvider.getProvider(chainName);
    const confirmedBlock = await resolveConfirmedBlockNumber(
      this.multiProvider,
      chainName,
      target.confirmations,
      this.logger,
    );

    const checkpointErrors: string[] = [];
    const persistedCursor = this.state.lastProcessedBlocks[chainName];
    let startBlock: number;

    if (persistedCursor !== undefined) {
      startBlock = persistedCursor + 1;
    } else if (this.state.pendingStartBlocks[chainName] !== undefined) {
      startBlock = this.state.pendingStartBlocks[chainName];
    } else {
      startBlock = Math.max(0, confirmedBlock - target.lookbackBlocks);
      this.state.pendingStartBlocks[chainName] = startBlock;
      this.tryPersistState(
        chainName,
        checkpointErrors,
        'Failed to persist initial warp duster scan boundary',
      );
    }

    const actions: DustActionRecord[] = [];
    if (startBlock > confirmedBlock) {
      return {
        chainName,
        fromBlock: startBlock,
        toBlock: confirmedBlock,
        eventsObserved: 0,
        eligibleTransfers: 0,
        dustedCount: 0,
        dryRunCount: 0,
        skippedCount: 0,
        failedCount: 0,
        terminalFailedCount: 0,
        checkpointErrors,
        actions,
      };
    }

    const signer = this.options.dryRun
      ? undefined
      : this.multiProvider.getSigner(chainName);
    const funderAddress = signer
      ? ethersUtils.getAddress(await signer.getAddress())
      : undefined;

    const routerAddressLowerSet = new Set(
      target.routers.map((r) => r.address.toLowerCase()),
    );
    const seenRecipientsInCycle = new Set<string>();

    let eventsObserved = 0;
    let eligibleTransfers = 0;
    let dustedCount = 0;
    let broadcastCount = 0;
    let dryRunCount = 0;
    let skippedCount = 0;
    let failedCount = 0;
    let terminalFailedCount = 0;
    let chainError: string | undefined;

    for (
      let chunkStart = startBlock;
      chunkStart <= confirmedBlock;
      chunkStart += target.maxBlockRange
    ) {
      const chunkEnd = Math.min(
        confirmedBlock,
        chunkStart + target.maxBlockRange - 1,
      );

      const rawCandidates: ObservedCandidate[] = [];

      try {
        for (const routerInfo of target.routers) {
          const routerContract = TokenRouter__factory.connect(
            routerInfo.address,
            provider,
          );
          const events = await routerContract.queryFilter(
            routerContract.filters.ReceivedTransferRemote(),
            chunkStart,
            chunkEnd,
          );
          eventsObserved += events.length;

          for (const ev of events) {
            const originDomain = ev.args.origin;
            if (
              target.allowedOriginDomains &&
              !target.allowedOriginDomains.has(originDomain)
            ) {
              continue;
            }

            const rawMessageAmount = ev.args.amountOrId.toBigInt();
            const transferAmountBaseUnits =
              await this.resolveCreditedTransferAmount(
                chainName,
                provider,
                routerInfo,
                rawMessageAmount,
              );
            if (
              transferAmountBaseUnits < routerInfo.minTransferAmountBaseUnits
            ) {
              continue;
            }

            const decodedRecipient = decodeEvmRecipientBytes32(
              ev.args.recipient,
            );
            if (!decodedRecipient) {
              this.logger.debug(
                {
                  chain: chainName,
                  router: routerInfo.address,
                  rawRecipient: ev.args.recipient,
                  txHash: ev.transactionHash,
                },
                'Skipping transfer with non-EVM or zero recipient bytes32',
              );
              continue;
            }

            const recipientLower = decodedRecipient.toLowerCase();
            if (routerAddressLowerSet.has(recipientLower)) {
              continue;
            }
            if (
              funderAddress &&
              recipientLower === funderAddress.toLowerCase()
            ) {
              continue;
            }

            rawCandidates.push({
              workItemId: buildWorkItemId(
                routerInfo.address,
                ev.transactionHash,
                ev.logIndex,
              ),
              router: routerInfo,
              recipient: decodedRecipient,
              originDomain,
              transferAmountBaseUnits,
              transferTxHash: ev.transactionHash,
              blockNumber: ev.blockNumber,
              logIndex: ev.logIndex,
            });
          }
        }
      } catch (queryError) {
        const message =
          queryError instanceof Error ? queryError.message : String(queryError);
        failedCount += 1;
        chainError = message;
        this.logger.error(
          {
            chain: chainName,
            chunkStart,
            chunkEnd,
            error: message,
          },
          'Failed querying warp router events for block chunk; preserving cursor for retry',
        );
        break;
      }

      rawCandidates.sort((a, b) =>
        a.blockNumber !== b.blockNumber
          ? a.blockNumber - b.blockNumber
          : a.logIndex - b.logIndex,
      );

      const pendingCandidates: ObservedCandidate[] = [];
      const completedReplayByRecipient = new Map<string, ObservedCandidate>();

      for (const candidate of rawCandidates) {
        eligibleTransfers += 1;
        const recipientLower = candidate.recipient.toLowerCase();
        if (this.isTransferCompleted(chainName, candidate.workItemId)) {
          if (!completedReplayByRecipient.has(recipientLower)) {
            completedReplayByRecipient.set(recipientLower, candidate);
          }
          continue;
        }
        if (seenRecipientsInCycle.has(recipientLower)) {
          continue;
        }
        seenRecipientsInCycle.add(recipientLower);
        pendingCandidates.push(candidate);
      }

      for (const [
        recipientLower,
        completedCandidate,
      ] of completedReplayByRecipient.entries()) {
        if (seenRecipientsInCycle.has(recipientLower)) {
          continue;
        }
        const nowMs = this.now();
        const lastDustedAt = this.getLastDustedTimestamp(
          chainName,
          completedCandidate.recipient,
        );
        if (
          lastDustedAt !== undefined &&
          this.options.recipientCooldownMs > 0 &&
          nowMs - lastDustedAt < this.options.recipientCooldownMs
        ) {
          skippedCount += 1;
          actions.push({
            chainName,
            routerAddress: completedCandidate.router.address,
            recipient: completedCandidate.recipient,
            originDomain: completedCandidate.originDomain,
            transferAmountBaseUnits: completedCandidate.transferAmountBaseUnits,
            transferTxHash: completedCandidate.transferTxHash,
            blockNumber: completedCandidate.blockNumber,
            recipientBalanceWei: 0n,
            dustAmountWei: target.dustAmountWei,
            status: 'skipped-cooldown',
          });
        }
      }

      let chunkHalted = false;

      for (const candidate of pendingCandidates) {
        if (!this.options.dryRun) {
          const existingPending = this.getPendingSubmission(
            chainName,
            candidate.workItemId,
          );
          if (existingPending) {
            try {
              const reconciled = await this.reconcilePendingSubmission(
                provider,
                existingPending,
              );
              if (reconciled.outcome === 'confirmed') {
                dustedCount += 1;
                const confirmedAtMs = this.now();
                this.recordDustedTimestamp(
                  chainName,
                  candidate.recipient,
                  confirmedAtMs,
                );
                this.markTransferCompleted(
                  chainName,
                  candidate.workItemId,
                  candidate.blockNumber,
                );
                this.clearPendingSubmission(chainName, candidate.workItemId);
                this.clearTransferFailureCount(chainName, candidate.workItemId);
                const persistReconciled = this.tryPersistState(
                  chainName,
                  checkpointErrors,
                  'Failed to persist reconciled dust transfer checkpoint; keeping chunk cursor recoverable',
                );
                if (!persistReconciled.ok) {
                  chunkHalted = true;
                }
                actions.push({
                  chainName,
                  routerAddress: candidate.router.address,
                  recipient: candidate.recipient,
                  originDomain: candidate.originDomain,
                  transferAmountBaseUnits: candidate.transferAmountBaseUnits,
                  transferTxHash: candidate.transferTxHash,
                  blockNumber: candidate.blockNumber,
                  recipientBalanceWei: 0n,
                  dustAmountWei: target.dustAmountWei,
                  status: 'dusted',
                  dustTxHash: reconciled.txHash,
                  ...(!persistReconciled.ok
                    ? { checkpointError: persistReconciled.message }
                    : {}),
                });
                continue;
              }
              if (reconciled.outcome === 'still-pending') {
                failedCount += 1;
                chunkHalted = true;
                chainError = reconciled.reason;
                actions.push({
                  chainName,
                  routerAddress: candidate.router.address,
                  recipient: candidate.recipient,
                  originDomain: candidate.originDomain,
                  transferAmountBaseUnits: candidate.transferAmountBaseUnits,
                  transferTxHash: candidate.transferTxHash,
                  blockNumber: candidate.blockNumber,
                  recipientBalanceWei: 0n,
                  dustAmountWei: target.dustAmountWei,
                  status: 'failed',
                  error: reconciled.reason,
                });
                continue;
              }
              if (reconciled.outcome === 'reverted') {
                this.clearPendingSubmission(chainName, candidate.workItemId);
                this.handleRecipientSendFailure({
                  chainName,
                  target,
                  candidate,
                  recipientBalanceWei: 0n,
                  error: new Error(
                    `Previously submitted dust transaction ${reconciled.txHash} reverted on ${chainName}`,
                  ),
                  actions,
                  checkpointErrors,
                  onCounts: (isTerminal, checkpointFailed) => {
                    failedCount += 1;
                    if (isTerminal) {
                      terminalFailedCount += 1;
                    }
                    if (!isTerminal || checkpointFailed) {
                      chunkHalted = true;
                    }
                  },
                });
                continue;
              }
              this.clearPendingSubmission(chainName, candidate.workItemId);
              const persistCleared = this.tryPersistState(
                chainName,
                checkpointErrors,
                'Failed to clear abandoned pending dust submission',
              );
              if (!persistCleared.ok) {
                chunkHalted = true;
                failedCount += 1;
                actions.push({
                  chainName,
                  routerAddress: candidate.router.address,
                  recipient: candidate.recipient,
                  originDomain: candidate.originDomain,
                  transferAmountBaseUnits: candidate.transferAmountBaseUnits,
                  transferTxHash: candidate.transferTxHash,
                  blockNumber: candidate.blockNumber,
                  recipientBalanceWei: 0n,
                  dustAmountWei: target.dustAmountWei,
                  status: 'failed',
                  error: persistCleared.message,
                  checkpointError: persistCleared.message,
                });
                continue;
              }
            } catch (reconcileError) {
              const message =
                reconcileError instanceof Error
                  ? reconcileError.message
                  : String(reconcileError);
              failedCount += 1;
              chunkHalted = true;
              chainError = message;
              this.logger.error(
                {
                  chain: chainName,
                  recipient: candidate.recipient,
                  error: message,
                },
                'Failed reconciling pending dust submission; preserving chunk cursor for retry',
              );
              actions.push({
                chainName,
                routerAddress: candidate.router.address,
                recipient: candidate.recipient,
                originDomain: candidate.originDomain,
                transferAmountBaseUnits: candidate.transferAmountBaseUnits,
                transferTxHash: candidate.transferTxHash,
                blockNumber: candidate.blockNumber,
                recipientBalanceWei: 0n,
                dustAmountWei: target.dustAmountWei,
                status: 'failed',
                error: message,
              });
              continue;
            }
          }
        }

        const nowMs = this.now();
        const lastDustedAt = this.getLastDustedTimestamp(
          chainName,
          candidate.recipient,
        );

        if (
          lastDustedAt !== undefined &&
          this.options.recipientCooldownMs > 0 &&
          nowMs - lastDustedAt < this.options.recipientCooldownMs
        ) {
          skippedCount += 1;
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei: 0n,
            dustAmountWei: target.dustAmountWei,
            status: 'skipped-cooldown',
          });
          continue;
        }

        let recipientBalanceWei: bigint;
        try {
          recipientBalanceWei = (
            await provider.getBalance(candidate.recipient)
          ).toBigInt();
        } catch (balanceError) {
          const message =
            balanceError instanceof Error
              ? balanceError.message
              : String(balanceError);
          failedCount += 1;
          chunkHalted = true;
          chainError = message;
          this.logger.error(
            {
              chain: chainName,
              recipient: candidate.recipient,
              error: message,
            },
            'Failed querying recipient balance; preserving chunk cursor for retry',
          );
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei: 0n,
            dustAmountWei: target.dustAmountWei,
            status: 'failed',
            error: message,
          });
          continue;
        }

        if (recipientBalanceWei > target.maxRecipientBalanceWei) {
          skippedCount += 1;
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei,
            dustAmountWei: target.dustAmountWei,
            status: 'skipped-balance',
          });
          continue;
        }

        if (this.options.dryRun) {
          dryRunCount += 1;
          this.logger.info(
            {
              chain: chainName,
              recipient: candidate.recipient,
              dustAmount: ethersUtils.formatUnits(
                target.dustAmountWei,
                target.nativeDecimals,
              ),
              nativeSymbol: target.nativeSymbol,
              transferTxHash: candidate.transferTxHash,
            },
            '[dry-run] Would dust warp route token recipient',
          );
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei,
            dustAmountWei: target.dustAmountWei,
            status: 'dry-run',
          });
          continue;
        }

        if (broadcastCount >= target.maxDustsPerCycle) {
          skippedCount += 1;
          chunkHalted = true;
          this.logger.warn(
            {
              chain: chainName,
              maxDustsPerCycle: target.maxDustsPerCycle,
              recipient: candidate.recipient,
            },
            'Reached maxDustsPerCycle cap; deferring remaining recipients to next cycle',
          );
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei,
            dustAmountWei: target.dustAmountWei,
            status: 'skipped-cap',
          });
          continue;
        }

        if (!signer || !funderAddress) {
          throw new Error(`Missing EVM signer for chain "${chainName}"`);
        }

        const baseRequiredWei =
          target.minFunderBalanceWei + target.dustAmountWei;
        let initialFunderBalanceWei: bigint;
        try {
          initialFunderBalanceWei = (
            await provider.getBalance(funderAddress)
          ).toBigInt();
        } catch (funderBalanceErr) {
          const message =
            funderBalanceErr instanceof Error
              ? funderBalanceErr.message
              : String(funderBalanceErr);
          failedCount += 1;
          chunkHalted = true;
          chainError = message;
          this.logger.error(
            { chain: chainName, funderAddress, error: message },
            'Failed querying funder balance; preserving chunk cursor for retry',
          );
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei,
            dustAmountWei: target.dustAmountWei,
            status: 'failed',
            error: message,
          });
          break;
        }

        if (initialFunderBalanceWei < baseRequiredWei) {
          skippedCount += 1;
          chunkHalted = true;
          this.logger.warn(
            {
              chain: chainName,
              funderAddress,
              funderBalance: ethersUtils.formatUnits(
                initialFunderBalanceWei,
                target.nativeDecimals,
              ),
              requiredBalance: ethersUtils.formatUnits(
                baseRequiredWei,
                target.nativeDecimals,
              ),
              nativeSymbol: target.nativeSymbol,
            },
            'Duster wallet balance is below minFunderBalance + dustAmount; deferring dust transfer',
          );
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei,
            dustAmountWei: target.dustAmountWei,
            status: 'skipped-funder-balance',
          });
          continue;
        }

        let txGasLimit: bigint;
        try {
          const estimatedGas = (
            await provider.estimateGas({
              from: funderAddress,
              to: candidate.recipient,
              value: BigNumber.from(target.dustAmountWei),
            })
          ).toBigInt();
          txGasLimit =
            estimatedGas > STANDARD_ETH_TRANSFER_GAS
              ? (estimatedGas * 120n + 99n) / 100n
              : STANDARD_ETH_TRANSFER_GAS;
        } catch (estimateError) {
          if (isRecipientExecutionRevert(estimateError)) {
            this.handleRecipientSendFailure({
              chainName,
              target,
              candidate,
              recipientBalanceWei,
              error: estimateError,
              actions,
              checkpointErrors,
              onCounts: (isTerminal, checkpointFailed) => {
                failedCount += 1;
                if (isTerminal) {
                  terminalFailedCount += 1;
                }
                if (!isTerminal || checkpointFailed) {
                  chunkHalted = true;
                }
              },
            });
            continue;
          }
          const message =
            estimateError instanceof Error
              ? estimateError.message
              : String(estimateError);
          failedCount += 1;
          chunkHalted = true;
          chainError = message;
          this.logger.error(
            {
              chain: chainName,
              recipient: candidate.recipient,
              error: message,
            },
            'Failed estimating gas due to RPC error; preserving chunk cursor without consuming recipient retries',
          );
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei,
            dustAmountWei: target.dustAmountWei,
            status: 'failed',
            error: message,
          });
          break;
        }

        let feeBoundWei: bigint;
        let txNonce: number;
        let submittedHeadBlock: number;
        let refreshedFunderBalanceWei: bigint;
        let txFeeOverrides: {
          maxFeePerGas?: BigNumber;
          maxPriorityFeePerGas?: BigNumber;
          gasPrice?: BigNumber;
        } = {};

        try {
          const [feeData, pendingNonce, latestHeadBlock] = await Promise.all([
            provider.getFeeData(),
            provider.getTransactionCount(funderAddress, 'pending'),
            provider.getBlockNumber(),
          ]);
          txNonce = pendingNonce;
          submittedHeadBlock = latestHeadBlock;

          let executionFeeBoundWei: bigint;
          if (feeData.maxFeePerGas != null) {
            const rawMaxFeeWei = feeData.maxFeePerGas.toBigInt();
            const priorityFeeWei =
              feeData.maxPriorityFeePerGas != null
                ? feeData.maxPriorityFeePerGas.toBigInt()
                : 0n;
            const boundedMaxFeeWei =
              rawMaxFeeWei >= priorityFeeWei ? rawMaxFeeWei : priorityFeeWei;
            txFeeOverrides = {
              maxFeePerGas: BigNumber.from(boundedMaxFeeWei),
              ...(feeData.maxPriorityFeePerGas != null
                ? { maxPriorityFeePerGas: BigNumber.from(priorityFeeWei) }
                : {}),
            };
            executionFeeBoundWei = txGasLimit * boundedMaxFeeWei;
          } else {
            const rawGasPriceWei =
              feeData.gasPrice != null
                ? feeData.gasPrice.toBigInt()
                : (await provider.getGasPrice()).toBigInt();
            const bufferedGasPriceWei = (rawGasPriceWei * 120n + 99n) / 100n;
            txFeeOverrides = {
              gasPrice: BigNumber.from(rawGasPriceWei),
            };
            executionFeeBoundWei = txGasLimit * bufferedGasPriceWei;
          }

          const additionalChainFeeWei = await this.quoteAdditionalChainFees({
            chainName,
            provider,
            recipient: candidate.recipient,
            dustAmountWei: target.dustAmountWei,
            txGasLimit,
            nonce: txNonce,
            txFeeOverrides,
          });
          feeBoundWei = executionFeeBoundWei + additionalChainFeeWei;
          refreshedFunderBalanceWei = (
            await provider.getBalance(funderAddress)
          ).toBigInt();
        } catch (feeError) {
          const message =
            feeError instanceof Error ? feeError.message : String(feeError);
          failedCount += 1;
          chunkHalted = true;
          chainError = message;
          this.logger.error(
            {
              chain: chainName,
              recipient: candidate.recipient,
              error: message,
            },
            'Failed quoting chain fee data or refreshing funder balance; preserving chunk cursor without consuming recipient retries',
          );
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei,
            dustAmountWei: target.dustAmountWei,
            status: 'failed',
            error: message,
          });
          break;
        }

        // Note: client-side reserve checks require a dedicated funder key or
        // serialized spending across writers on the funder account.
        const requiredFunderWei = baseRequiredWei + feeBoundWei;
        if (refreshedFunderBalanceWei < requiredFunderWei) {
          skippedCount += 1;
          chunkHalted = true;
          this.logger.warn(
            {
              chain: chainName,
              funderAddress,
              funderBalance: ethersUtils.formatUnits(
                refreshedFunderBalanceWei,
                target.nativeDecimals,
              ),
              requiredBalance: ethersUtils.formatUnits(
                requiredFunderWei,
                target.nativeDecimals,
              ),
              estimatedFeeBound: ethersUtils.formatUnits(
                feeBoundWei,
                target.nativeDecimals,
              ),
              nativeSymbol: target.nativeSymbol,
            },
            'Duster wallet balance is below minFunderBalance + dustAmount + estimatedFeeBound; deferring dust transfer',
          );
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei,
            dustAmountWei: target.dustAmountWei,
            status: 'skipped-funder-balance',
          });
          continue;
        }

        const pendingSubmission: PendingDustSubmission = {
          recipient: candidate.recipient,
          funder: funderAddress,
          nonce: txNonce,
          valueWei: target.dustAmountWei.toString(),
          blockNumber: candidate.blockNumber,
          submittedHeadBlock,
          submittedAtMs: this.now(),
        };
        this.setPendingSubmission(
          chainName,
          candidate.workItemId,
          pendingSubmission,
        );
        const preSendPersist = this.tryPersistState(
          chainName,
          checkpointErrors,
          'Failed to persist pending dust submission before sending; aborting send',
        );
        if (!preSendPersist.ok) {
          this.clearPendingSubmission(chainName, candidate.workItemId);
          failedCount += 1;
          chunkHalted = true;
          chainError = preSendPersist.message;
          actions.push({
            chainName,
            routerAddress: candidate.router.address,
            recipient: candidate.recipient,
            originDomain: candidate.originDomain,
            transferAmountBaseUnits: candidate.transferAmountBaseUnits,
            transferTxHash: candidate.transferTxHash,
            blockNumber: candidate.blockNumber,
            recipientBalanceWei,
            dustAmountWei: target.dustAmountWei,
            status: 'failed',
            error: preSendPersist.message,
            checkpointError: preSendPersist.message,
          });
          break;
        }

        let txResponse: providers.TransactionResponse;
        try {
          txResponse = await signer.sendTransaction({
            to: candidate.recipient,
            value: BigNumber.from(target.dustAmountWei),
            gasLimit: BigNumber.from(txGasLimit),
            nonce: txNonce,
            ...txFeeOverrides,
          });
        } catch (broadcastError) {
          let confirmedNotBroadcast = false;
          try {
            const currentPendingNonce = await provider.getTransactionCount(
              funderAddress,
              'pending',
            );
            confirmedNotBroadcast = currentPendingNonce <= txNonce;
          } catch (nonceCheckError) {
            this.logger.debug(
              { chain: chainName, funderAddress, error: nonceCheckError },
              'Unable to verify pending nonce after sendTransaction failure; retaining pending submission record for replay reconciliation',
            );
          }

          if (confirmedNotBroadcast) {
            this.clearPendingSubmission(chainName, candidate.workItemId);
            this.handleRecipientSendFailure({
              chainName,
              target,
              candidate,
              recipientBalanceWei,
              error: broadcastError,
              actions,
              checkpointErrors,
              onCounts: (isTerminal, checkpointFailed) => {
                failedCount += 1;
                if (isTerminal) {
                  terminalFailedCount += 1;
                }
                if (!isTerminal || checkpointFailed) {
                  chunkHalted = true;
                }
              },
            });
          } else {
            const message =
              broadcastError instanceof Error
                ? broadcastError.message
                : String(broadcastError);
            failedCount += 1;
            chunkHalted = true;
            chainError = message;
            actions.push({
              chainName,
              routerAddress: candidate.router.address,
              recipient: candidate.recipient,
              originDomain: candidate.originDomain,
              transferAmountBaseUnits: candidate.transferAmountBaseUnits,
              transferTxHash: candidate.transferTxHash,
              blockNumber: candidate.blockNumber,
              recipientBalanceWei,
              dustAmountWei: target.dustAmountWei,
              status: 'failed',
              error: message,
            });
          }
          continue;
        }

        broadcastCount += 1;
        pendingSubmission.txHash = txResponse.hash;
        const preWaitPersist = this.tryPersistState(
          chainName,
          checkpointErrors,
          'Failed to persist broadcast dust transaction hash before waiting for confirmation',
        );
        if (!preWaitPersist.ok) {
          chunkHalted = true;
        }

        let receipt: providers.TransactionReceipt;
        try {
          receipt = await this.waitForDustReceipt({
            chainName,
            provider,
            txResponse,
            expectedFunder: funderAddress,
            expectedRecipient: candidate.recipient,
            expectedValueWei: target.dustAmountWei,
          });
        } catch (waitError) {
          if (waitError instanceof DefiniteDustTxFailureError) {
            this.clearPendingSubmission(chainName, candidate.workItemId);
            this.handleRecipientSendFailure({
              chainName,
              target,
              candidate,
              recipientBalanceWei,
              error: waitError,
              actions,
              checkpointErrors,
              onCounts: (isTerminal, checkpointFailed) => {
                failedCount += 1;
                if (isTerminal) {
                  terminalFailedCount += 1;
                }
                if (!isTerminal || checkpointFailed) {
                  chunkHalted = true;
                }
              },
            });
          } else {
            const message =
              waitError instanceof Error
                ? waitError.message
                : String(waitError);
            failedCount += 1;
            chunkHalted = true;
            chainError = message;
            this.logger.error(
              {
                chain: chainName,
                recipient: candidate.recipient,
                txHash: txResponse.hash,
                error: message,
              },
              'Failed waiting for dust transaction confirmation; retaining pending submission for replay reconciliation',
            );
            actions.push({
              chainName,
              routerAddress: candidate.router.address,
              recipient: candidate.recipient,
              originDomain: candidate.originDomain,
              transferAmountBaseUnits: candidate.transferAmountBaseUnits,
              transferTxHash: candidate.transferTxHash,
              blockNumber: candidate.blockNumber,
              recipientBalanceWei,
              dustAmountWei: target.dustAmountWei,
              status: 'failed',
              error: message,
              ...(!preWaitPersist.ok
                ? { checkpointError: preWaitPersist.message }
                : {}),
            });
          }
          continue;
        }

        dustedCount += 1;
        const confirmedAtMs = this.now();
        this.recordDustedTimestamp(
          chainName,
          candidate.recipient,
          confirmedAtMs,
        );
        this.markTransferCompleted(
          chainName,
          candidate.workItemId,
          candidate.blockNumber,
        );
        this.clearPendingSubmission(chainName, candidate.workItemId);
        this.clearTransferFailureCount(chainName, candidate.workItemId);

        const persistResult = this.tryPersistState(
          chainName,
          checkpointErrors,
          'Failed to persist checkpoint after confirmed dust transfer; keeping chunk cursor recoverable',
        );
        if (!persistResult.ok) {
          chunkHalted = true;
        }
        const effectiveCheckpointError = !persistResult.ok
          ? persistResult.message
          : !preWaitPersist.ok
            ? preWaitPersist.message
            : undefined;

        this.logger.info(
          {
            chain: chainName,
            recipient: candidate.recipient,
            dustAmount: ethersUtils.formatUnits(
              target.dustAmountWei,
              target.nativeDecimals,
            ),
            nativeSymbol: target.nativeSymbol,
            dustTxHash: receipt.transactionHash,
            transferTxHash: candidate.transferTxHash,
          },
          'Dusted warp route token recipient with native gas tokens',
        );

        actions.push({
          chainName,
          routerAddress: candidate.router.address,
          recipient: candidate.recipient,
          originDomain: candidate.originDomain,
          transferAmountBaseUnits: candidate.transferAmountBaseUnits,
          transferTxHash: candidate.transferTxHash,
          blockNumber: candidate.blockNumber,
          recipientBalanceWei,
          dustAmountWei: target.dustAmountWei,
          status: 'dusted',
          dustTxHash: receipt.transactionHash,
          ...(effectiveCheckpointError !== undefined
            ? { checkpointError: effectiveCheckpointError }
            : {}),
        });
      }

      if (chunkHalted) {
        break;
      }

      const previousCursor = this.state.lastProcessedBlocks[chainName];
      const previousPending = this.state.pendingStartBlocks[chainName];
      this.state.lastProcessedBlocks[chainName] = chunkEnd;
      delete this.state.pendingStartBlocks[chainName];

      if (!this.options.dryRun) {
        const persistChunkResult = this.tryPersistState(
          chainName,
          checkpointErrors,
          'Failed to persist completed chunk cursor; retaining previous checkpoint cursor',
        );
        if (!persistChunkResult.ok) {
          if (previousCursor !== undefined) {
            this.state.lastProcessedBlocks[chainName] = previousCursor;
          } else {
            delete this.state.lastProcessedBlocks[chainName];
          }
          if (previousPending !== undefined) {
            this.state.pendingStartBlocks[chainName] = previousPending;
          }
          break;
        }
        this.pruneCompletedTransfersThrough(chainName, chunkEnd);
      }
    }

    return {
      chainName,
      fromBlock: startBlock,
      toBlock: confirmedBlock,
      eventsObserved,
      eligibleTransfers,
      dustedCount,
      dryRunCount,
      skippedCount,
      failedCount,
      terminalFailedCount,
      checkpointErrors,
      ...(chainError !== undefined ? { chainError } : {}),
      actions,
    };
  }

  private async quoteAdditionalChainFees(params: {
    chainName: ChainName;
    provider: providers.Provider;
    recipient: Address;
    dustAmountWei: bigint;
    txGasLimit: bigint;
    nonce: number;
    txFeeOverrides: {
      maxFeePerGas?: BigNumber;
      maxPriorityFeePerGas?: BigNumber;
      gasPrice?: BigNumber;
    };
  }): Promise<bigint> {
    const {
      chainName,
      provider,
      recipient,
      dustAmountWei,
      txGasLimit,
      nonce,
      txFeeOverrides,
    } = params;
    const metadata = this.multiProvider.tryGetChainMetadata(chainName);
    const isOpStack =
      metadata?.technicalStack === ChainTechnicalStack.OpStack ||
      metadata?.chainId === 10 ||
      chainName === 'optimism';
    if (!isOpStack) {
      return 0n;
    }

    const rawChainId =
      typeof metadata?.chainId === 'number'
        ? metadata.chainId
        : (await provider.getNetwork()).chainId;
    const unsignedTx: ethersUtils.UnsignedTransaction =
      txFeeOverrides.maxFeePerGas !== undefined
        ? {
            type: 2,
            chainId: rawChainId,
            nonce,
            to: recipient,
            value: BigNumber.from(dustAmountWei),
            gasLimit: BigNumber.from(txGasLimit),
            maxFeePerGas: txFeeOverrides.maxFeePerGas,
            maxPriorityFeePerGas:
              txFeeOverrides.maxPriorityFeePerGas ?? BigNumber.from(0),
            data: '0x',
          }
        : {
            chainId: rawChainId,
            nonce,
            to: recipient,
            value: BigNumber.from(dustAmountWei),
            gasLimit: BigNumber.from(txGasLimit),
            gasPrice: txFeeOverrides.gasPrice,
            data: '0x',
          };

    const dummySigWord = '0x' + '7f'.repeat(32);
    const serializedTx = ethersUtils.serializeTransaction(unsignedTx, {
      r: dummySigWord,
      s: dummySigWord,
      v: 27,
    });

    const oracle = new Contract(
      OP_STACK_GAS_PRICE_ORACLE,
      OP_STACK_ORACLE_ABI,
      provider,
    );
    const l1FeeValue: unknown = await oracle.getL1Fee(serializedTx);
    if (!BigNumber.isBigNumber(l1FeeValue)) {
      throw new Error(
        `Unexpected getL1Fee return value from OP Stack GasPriceOracle on ${chainName}`,
      );
    }
    const bufferedL1FeeWei = (l1FeeValue.toBigInt() * 120n + 99n) / 100n;

    let operatorFeeWei = 0n;
    try {
      const opFeeValue: unknown = await oracle.getOperatorFee(
        BigNumber.from(txGasLimit),
      );
      if (!BigNumber.isBigNumber(opFeeValue)) {
        throw new Error(
          `Unexpected getOperatorFee return value from OP Stack GasPriceOracle on ${chainName}`,
        );
      }
      operatorFeeWei = opFeeValue.toBigInt();
    } catch (opFeeError) {
      if (!isMissingSelectorCallException(opFeeError)) {
        throw opFeeError;
      }
    }

    return bufferedL1FeeWei + operatorFeeWei;
  }

  private async waitForDustReceipt(params: {
    chainName: ChainName;
    provider: providers.Provider;
    txResponse: providers.TransactionResponse;
    expectedFunder: Address;
    expectedRecipient: Address;
    expectedValueWei: bigint;
  }): Promise<providers.TransactionReceipt> {
    const {
      chainName,
      provider,
      txResponse,
      expectedFunder,
      expectedRecipient,
      expectedValueWei,
    } = params;
    try {
      const receipt = await txResponse.wait();
      if (receipt.status === 0) {
        throw new DefiniteDustTxFailureError(
          `Dust transaction ${receipt.transactionHash} reverted on ${chainName}`,
        );
      }
      return receipt;
    } catch (waitError) {
      if (waitError instanceof DefiniteDustTxFailureError) {
        throw waitError;
      }
      if (
        isObjectRecord(waitError) &&
        waitError.code === 'TRANSACTION_REPLACED'
      ) {
        if (waitError.cancelled === true || waitError.reason === 'cancelled') {
          throw new DefiniteDustTxFailureError(
            `Dust transaction ${txResponse.hash} was cancelled on ${chainName}`,
          );
        }
        const replacementReceipt = waitError.receipt;
        if (!isTransactionReceiptLike(replacementReceipt)) {
          throw waitError;
        }
        if (replacementReceipt.status === 0) {
          throw new DefiniteDustTxFailureError(
            `Replacement dust transaction ${replacementReceipt.transactionHash} reverted on ${chainName}`,
          );
        }
        if (replacementReceipt.status === 1) {
          const inlineReplacement = isObjectRecord(waitError.replacement)
            ? waitError.replacement
            : undefined;
          let txTo =
            typeof inlineReplacement?.to === 'string'
              ? inlineReplacement.to
              : undefined;
          let txFrom =
            typeof inlineReplacement?.from === 'string'
              ? inlineReplacement.from
              : undefined;
          let txValue = BigNumber.isBigNumber(inlineReplacement?.value)
            ? inlineReplacement.value
            : undefined;
          let txData =
            typeof inlineReplacement?.data === 'string'
              ? inlineReplacement.data
              : undefined;

          if (txTo === undefined || txValue === undefined) {
            const fetchedTx = await provider.getTransaction(
              replacementReceipt.transactionHash,
            );
            if (fetchedTx) {
              txTo = txTo ?? fetchedTx.to;
              txFrom = txFrom ?? fetchedTx.from;
              txValue = txValue ?? fetchedTx.value;
              txData = txData ?? fetchedTx.data;
            }
          }

          const preservesRecipient =
            typeof txTo === 'string' &&
            txTo.toLowerCase() === expectedRecipient.toLowerCase();
          const preservesFunder =
            typeof txFrom !== 'string' ||
            txFrom.toLowerCase() === expectedFunder.toLowerCase();
          const preservesValue =
            txValue !== undefined && txValue.toBigInt() === expectedValueWei;
          const preservesEmptyCalldata =
            txData === undefined || txData === '0x' || txData === '';

          if (
            preservesRecipient &&
            preservesFunder &&
            preservesValue &&
            preservesEmptyCalldata
          ) {
            return replacementReceipt;
          }
          throw new DefiniteDustTxFailureError(
            `Replacement transaction ${replacementReceipt.transactionHash} on ${chainName} did not preserve intended dust payment to ${expectedRecipient}`,
          );
        }
      }
      throw waitError;
    }
  }

  private async reconcilePendingSubmission(
    provider: providers.Provider,
    pending: PendingDustSubmission,
  ): Promise<
    | { outcome: 'confirmed'; txHash: string }
    | { outcome: 'reverted'; txHash: string }
    | { outcome: 'still-pending'; reason: string }
    | { outcome: 'not-sent-or-abandoned' }
  > {
    if (pending.txHash) {
      const directReceipt = await provider.getTransactionReceipt(
        pending.txHash,
      );
      if (directReceipt) {
        if (directReceipt.status === 1) {
          return {
            outcome: 'confirmed',
            txHash: directReceipt.transactionHash,
          };
        }
        if (directReceipt.status === 0) {
          return { outcome: 'reverted', txHash: directReceipt.transactionHash };
        }
      }
    }

    const minedNonce = await provider.getTransactionCount(
      pending.funder,
      'latest',
    );
    if (minedNonce > pending.nonce) {
      const latestBlock = await provider.getBlockNumber();
      if (latestBlock - pending.submittedHeadBlock > MAX_RECONCILE_BLOCK_SCAN) {
        return {
          outcome: 'still-pending',
          reason: `Cannot safely verify unindexed dust submission at nonce ${pending.nonce} across ${latestBlock - pending.submittedHeadBlock} blocks`,
        };
      }
      const expectedValueWei = BigInt(pending.valueWei);
      const funderLower = pending.funder.toLowerCase();
      const recipientLower = pending.recipient.toLowerCase();

      for (
        let blockNum = pending.submittedHeadBlock;
        blockNum <= latestBlock;
        blockNum += 1
      ) {
        const block = await provider.getBlockWithTransactions(blockNum);
        if (!block) {
          continue;
        }
        const matchedTx = block.transactions.find(
          (tx) =>
            tx.from.toLowerCase() === funderLower && tx.nonce === pending.nonce,
        );
        if (!matchedTx) {
          continue;
        }
        const isIntendedPayment =
          typeof matchedTx.to === 'string' &&
          matchedTx.to.toLowerCase() === recipientLower &&
          matchedTx.value.toBigInt() === expectedValueWei &&
          (matchedTx.data === undefined ||
            matchedTx.data === '0x' ||
            matchedTx.data === '');
        if (!isIntendedPayment) {
          return { outcome: 'not-sent-or-abandoned' };
        }
        const matchedReceipt = await provider.getTransactionReceipt(
          matchedTx.hash,
        );
        if (matchedReceipt?.status === 1) {
          return { outcome: 'confirmed', txHash: matchedTx.hash };
        }
        if (matchedReceipt?.status === 0) {
          return { outcome: 'reverted', txHash: matchedTx.hash };
        }
        return {
          outcome: 'still-pending',
          reason: `Mined transaction ${matchedTx.hash} at nonce ${pending.nonce} has no finalized receipt status yet`,
        };
      }

      return { outcome: 'not-sent-or-abandoned' };
    }

    const pendingNonce = await provider.getTransactionCount(
      pending.funder,
      'pending',
    );
    const mempoolTx = pending.txHash
      ? await provider.getTransaction(pending.txHash)
      : null;
    if (pendingNonce > pending.nonce || mempoolTx) {
      return {
        outcome: 'still-pending',
        reason: `Pending dust submission for ${pending.recipient} (nonce ${pending.nonce}) has not mined yet`,
      };
    }

    return { outcome: 'not-sent-or-abandoned' };
  }

  private handleRecipientSendFailure(params: {
    chainName: ChainName;
    target: DusterChainTarget;
    candidate: ObservedCandidate;
    recipientBalanceWei: bigint;
    error: unknown;
    actions: DustActionRecord[];
    checkpointErrors: string[];
    onCounts: (isTerminal: boolean, checkpointFailed: boolean) => void;
  }): void {
    const {
      chainName,
      target,
      candidate,
      recipientBalanceWei,
      error,
      actions,
      checkpointErrors,
      onCounts,
    } = params;
    const message = error instanceof Error ? error.message : String(error);
    const attempt = this.incrementTransferFailureCount(
      chainName,
      candidate.workItemId,
    );
    const isTerminal = attempt >= this.maxTransferAttempts;

    if (isTerminal) {
      this.markTransferCompleted(
        chainName,
        candidate.workItemId,
        candidate.blockNumber,
      );
      this.clearTransferFailureCount(chainName, candidate.workItemId);
      this.logger.error(
        {
          chain: chainName,
          recipient: candidate.recipient,
          transferTxHash: candidate.transferTxHash,
          attempt,
          maxTransferAttempts: this.maxTransferAttempts,
          error: message,
        },
        'Dust transfer reached max retry attempts; marking work item as terminal failure',
      );
    } else {
      this.logger.error(
        {
          chain: chainName,
          recipient: candidate.recipient,
          transferTxHash: candidate.transferTxHash,
          attempt,
          maxTransferAttempts: this.maxTransferAttempts,
          error: message,
        },
        'Failed to dust warp route token recipient',
      );
    }

    const persistResult = this.tryPersistState(
      chainName,
      checkpointErrors,
      'Failed to persist transfer retry state',
    );

    onCounts(isTerminal, !persistResult.ok);

    actions.push({
      chainName,
      routerAddress: candidate.router.address,
      recipient: candidate.recipient,
      originDomain: candidate.originDomain,
      transferAmountBaseUnits: candidate.transferAmountBaseUnits,
      transferTxHash: candidate.transferTxHash,
      blockNumber: candidate.blockNumber,
      recipientBalanceWei,
      dustAmountWei: target.dustAmountWei,
      status: isTerminal ? 'failed-terminal' : 'failed',
      error: message,
      attempt,
      ...(!persistResult.ok ? { checkpointError: persistResult.message } : {}),
    });
  }
}
