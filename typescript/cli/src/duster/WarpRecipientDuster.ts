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
  DEFAULT_SCALE,
  type MultiProvider,
  type NormalizedScale,
  TokenStandard,
  localAmountFromMessage,
} from '@hyperlane-xyz/sdk';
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
} from './types.js';

const BYTES32_HEX_REGEX = /^0x[0-9a-fA-F]{64}$/;
const ZERO_UPPER_12_BYTES = '0'.repeat(24);
const DEFAULT_FALLBACK_REORG_BLOCKS = 32;
const STANDARD_ETH_TRANSFER_GAS = 21_000n;

const LEGACY_SCALE_ABI = ['function scale() view returns (uint256)'];
const SYNTHETIC_REBASE_ABI = [
  'function sharesToAssets(uint256 _shares) view returns (uint256)',
];
const COLLATERAL_VAULT_ROUTER_ABI = ['function vault() view returns (address)'];
const ERC4626_VAULT_ABI = [
  'function convertToAssets(uint256 shares) view returns (uint256)',
];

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

    let resolved: NormalizedScale = DEFAULT_SCALE;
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
      if (numerator > 0n && denominator > 0n) {
        resolved = { numerator, denominator };
      }
    } catch (fractionError) {
      try {
        const legacyRouter = new Contract(
          routerInfo.address,
          LEGACY_SCALE_ABI,
          provider,
        );
        const legacyScaleValue: unknown = await legacyRouter.scale();
        if (BigNumber.isBigNumber(legacyScaleValue)) {
          const numerator = legacyScaleValue.toBigInt();
          if (numerator > 0n) {
            resolved = { numerator, denominator: 1n };
          }
        }
      } catch (legacyError) {
        this.logger.debug(
          {
            chain: chainName,
            router: routerInfo.address,
            fractionError,
            legacyError,
          },
          'Router scale getters unavailable; using 1:1 inbound scale',
        );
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
      try {
        const rebaseRouter = new Contract(
          routerInfo.address,
          SYNTHETIC_REBASE_ABI,
          provider,
        );
        const assetsValue: unknown =
          await rebaseRouter.sharesToAssets(inboundAmount);
        if (BigNumber.isBigNumber(assetsValue)) {
          return assetsValue.toBigInt();
        }
      } catch (error) {
        this.logger.debug(
          { chain: chainName, router: routerInfo.address, error },
          'Failed reading sharesToAssets on synthetic rebase router; using scaled inbound amount',
        );
      }
    } else if (
      routerInfo.standard === TokenStandard.EvmHypRebaseCollateral ||
      routerInfo.standard === TokenStandard.EvmHypOwnerCollateral
    ) {
      try {
        const vaultRouter = new Contract(
          routerInfo.address,
          COLLATERAL_VAULT_ROUTER_ABI,
          provider,
        );
        const vaultAddr: unknown = await vaultRouter.vault();
        if (typeof vaultAddr === 'string' && ethersUtils.isAddress(vaultAddr)) {
          const vault = new Contract(vaultAddr, ERC4626_VAULT_ABI, provider);
          const assetsValue: unknown =
            await vault.convertToAssets(inboundAmount);
          if (BigNumber.isBigNumber(assetsValue)) {
            return assetsValue.toBigInt();
          }
        }
      } catch (error) {
        this.logger.debug(
          { chain: chainName, router: routerInfo.address, error },
          'Failed reading vault convertToAssets on collateral vault router; using scaled inbound amount',
        );
      }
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
          seenRecipientsInCycle.add(recipientLower);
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

        if (dustedCount >= target.maxDustsPerCycle) {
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

        const funderBalanceWei = (
          await provider.getBalance(funderAddress)
        ).toBigInt();
        const baseRequiredWei =
          target.minFunderBalanceWei + target.dustAmountWei;

        if (funderBalanceWei < baseRequiredWei) {
          skippedCount += 1;
          chunkHalted = true;
          this.logger.warn(
            {
              chain: chainName,
              funderAddress,
              funderBalance: ethersUtils.formatUnits(
                funderBalanceWei,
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
        let feeBoundWei: bigint;
        let txFeeOverrides: {
          maxFeePerGas?: BigNumber;
          maxPriorityFeePerGas?: BigNumber;
          gasPrice?: BigNumber;
        } = {};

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

          const feeData = await provider.getFeeData();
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
            feeBoundWei = txGasLimit * boundedMaxFeeWei;
          } else {
            const rawGasPriceWei =
              feeData.gasPrice != null
                ? feeData.gasPrice.toBigInt()
                : (await provider.getGasPrice()).toBigInt();
            const bufferedGasPriceWei = (rawGasPriceWei * 120n + 99n) / 100n;
            txFeeOverrides = {
              gasPrice: BigNumber.from(rawGasPriceWei),
            };
            feeBoundWei = txGasLimit * bufferedGasPriceWei;
          }
        } catch (estimateError) {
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

        const requiredFunderWei = baseRequiredWei + feeBoundWei;
        if (funderBalanceWei < requiredFunderWei) {
          skippedCount += 1;
          chunkHalted = true;
          this.logger.warn(
            {
              chain: chainName,
              funderAddress,
              funderBalance: ethersUtils.formatUnits(
                funderBalanceWei,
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

        let receipt: providers.TransactionReceipt;
        try {
          const txResponse = await signer.sendTransaction({
            to: candidate.recipient,
            value: BigNumber.from(target.dustAmountWei),
            gasLimit: BigNumber.from(txGasLimit),
            ...txFeeOverrides,
          });
          receipt = await txResponse.wait();
          if (receipt.status === 0) {
            throw new Error(
              `Dust transaction ${receipt.transactionHash} reverted on ${chainName}`,
            );
          }
        } catch (sendError) {
          this.handleRecipientSendFailure({
            chainName,
            target,
            candidate,
            recipientBalanceWei,
            error: sendError,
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
        this.clearTransferFailureCount(chainName, candidate.workItemId);

        const persistResult = this.tryPersistState(
          chainName,
          checkpointErrors,
          'Failed to persist checkpoint after confirmed dust transfer; keeping chunk cursor recoverable',
        );
        if (!persistResult.ok) {
          chunkHalted = true;
        }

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
          ...(!persistResult.ok
            ? { checkpointError: persistResult.message }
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
