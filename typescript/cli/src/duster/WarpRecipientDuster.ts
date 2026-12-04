import { BigNumber, constants, utils as ethersUtils } from 'ethers';
import fs from 'fs';
import path from 'path';
import { type Logger } from 'pino';

import { TokenRouter__factory } from '@hyperlane-xyz/core';
import { type ChainName, type MultiProvider } from '@hyperlane-xyz/sdk';
import { type Address, rootLogger } from '@hyperlane-xyz/utils';

import {
  type ChainCycleSummary,
  type DustActionRecord,
  type DustCycleSummary,
  type DusterChainTarget,
  type DusterPersistedState,
  DusterPersistedStateSchema,
  type MonitoredRouter,
} from './types.js';

const BYTES32_HEX_REGEX = /^0x[0-9a-fA-F]{64}$/;
const ZERO_UPPER_12_BYTES = '0'.repeat(24);
const DEFAULT_FALLBACK_REORG_BLOCKS = 32;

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
  stateFile?: string;
  logger?: Logger;
  now?: () => number;
}

interface ObservedCandidate {
  router: MonitoredRouter;
  recipient: Address;
  originDomain: number;
  transferAmountBaseUnits: bigint;
  transferTxHash: string;
  blockNumber: number;
  logIndex: number;
}

export class WarpRecipientDuster {
  private readonly logger: Logger;
  private readonly now: () => number;
  private state: DusterPersistedState;
  private running = false;
  private wakeSleep: (() => void) | null = null;

  constructor(
    private readonly multiProvider: MultiProvider,
    private readonly targets: readonly DusterChainTarget[],
    private readonly options: WarpRecipientDusterOptions,
  ) {
    this.logger =
      options.logger ?? rootLogger.child({ module: 'warp-recipient-duster' });
    this.now = options.now ?? (() => Date.now());
    this.state = this.loadState();
  }

  private loadState(): DusterPersistedState {
    const stateFile = this.options.stateFile;
    if (!stateFile || !fs.existsSync(stateFile)) {
      return { lastProcessedBlocks: {}, dustedRecipients: {} };
    }
    const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    return DusterPersistedStateSchema.parse(raw);
  }

  private persistState(): void {
    const stateFile = this.options.stateFile;
    if (!stateFile) {
      return;
    }
    const dir = path.dirname(stateFile);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${stateFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.state, null, 2) + '\n');
    fs.renameSync(tmpPath, stateFile);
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

  stop(): void {
    this.running = false;
    if (this.wakeSleep) {
      this.wakeSleep();
      this.wakeSleep = null;
    }
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;

    const onAbort = () => this.stop();
    if (signal) {
      if (signal.aborted) {
        this.running = false;
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    this.logger.info(
      {
        chains: this.targets.map((t) => t.chainName),
        pollIntervalMs: this.options.pollIntervalMs,
        dryRun: this.options.dryRun,
      },
      'Starting Warp Route recipient duster daemon',
    );

    try {
      while (this.running) {
        try {
          await this.runCycle();
        } catch (error) {
          this.logger.error({ error }, 'Error during warp duster poll cycle');
        }
        if (!this.running) {
          break;
        }
        await this.interruptibleSleep(this.options.pollIntervalMs);
      }
    } finally {
      this.running = false;
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private async interruptibleSleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wakeSleep = null;
        resolve();
      }, ms);
      this.wakeSleep = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  async runCycle(): Promise<DustCycleSummary> {
    const chainSummaries: ChainCycleSummary[] = [];

    for (const target of this.targets) {
      const summary = await this.processChainTarget(target);
      chainSummaries.push(summary);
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

    const persistedCursor = this.state.lastProcessedBlocks[chainName];
    const startBlock =
      persistedCursor !== undefined
        ? persistedCursor + 1
        : Math.max(0, confirmedBlock - target.lookbackBlocks);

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

          const transferAmountBaseUnits = ev.args.amountOrId.toBigInt();
          if (transferAmountBaseUnits < routerInfo.minTransferAmountBaseUnits) {
            continue;
          }

          const decodedRecipient = decodeEvmRecipientBytes32(ev.args.recipient);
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
          if (funderAddress && recipientLower === funderAddress.toLowerCase()) {
            continue;
          }

          rawCandidates.push({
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

      rawCandidates.sort((a, b) =>
        a.blockNumber !== b.blockNumber
          ? a.blockNumber - b.blockNumber
          : a.logIndex - b.logIndex,
      );

      const uniqueChunkCandidates: ObservedCandidate[] = [];
      for (const candidate of rawCandidates) {
        eligibleTransfers += 1;
        const recipientLower = candidate.recipient.toLowerCase();
        if (seenRecipientsInCycle.has(recipientLower)) {
          continue;
        }
        seenRecipientsInCycle.add(recipientLower);
        uniqueChunkCandidates.push(candidate);
      }

      let chunkHalted = false;

      for (const candidate of uniqueChunkCandidates) {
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

        const recipientBalanceWei = (
          await provider.getBalance(candidate.recipient)
        ).toBigInt();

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
        const requiredFunderWei =
          target.minFunderBalanceWei + target.dustAmountWei;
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

        try {
          const txResponse = await signer.sendTransaction({
            to: candidate.recipient,
            value: BigNumber.from(target.dustAmountWei),
          });
          const receipt = await txResponse.wait();
          if (receipt.status === 0) {
            throw new Error(
              `Dust transaction ${receipt.transactionHash} reverted on ${chainName}`,
            );
          }

          dustedCount += 1;
          this.recordDustedTimestamp(chainName, candidate.recipient, nowMs);
          this.persistState();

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
          });
        } catch (error) {
          failedCount += 1;
          chunkHalted = true;
          const message =
            error instanceof Error ? error.message : String(error);
          this.logger.error(
            {
              chain: chainName,
              recipient: candidate.recipient,
              transferTxHash: candidate.transferTxHash,
              error: message,
            },
            'Failed to dust warp route token recipient',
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
        }
      }

      if (chunkHalted) {
        break;
      }

      this.state.lastProcessedBlocks[chainName] = chunkEnd;
      this.persistState();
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
      actions,
    };
  }
}
