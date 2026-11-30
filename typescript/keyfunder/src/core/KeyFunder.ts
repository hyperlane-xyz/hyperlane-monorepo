import { BigNumber, ethers } from 'ethers';
import type { PopulatedTransaction } from 'ethers';
import type { Logger } from 'pino';

import { ERC20__factory } from '@hyperlane-xyz/core';
import {
  ChainTechnicalStack,
  HyperlaneIgp,
  MultiProvider,
} from '@hyperlane-xyz/sdk';
import { addBufferToGasLimit, assert } from '@hyperlane-xyz/utils';

import {
  type ChainConfig,
  hasRepresentablePrecision,
  type KeyFunderConfig,
  type ResolvedKeyConfig,
} from '../config/types.js';
import type { KeyFunderMetrics } from '../metrics/Metrics.js';
import { bridgeKeyFunding, getBridgeDecimals } from './BridgeFunder.js';
import {
  type BridgeStateStore,
  FileBridgeStateStore,
  InMemoryBridgeStateStore,
  type PersistedBridgeAttempt,
  reconcilePendingBridgeAttempt,
  withRecipientBridgeLock,
} from './BridgeStateStore.js';

const MIN_DELTA_NUMERATOR = BigNumber.from(6);
const MIN_DELTA_DENOMINATOR = BigNumber.from(10);

const CHAIN_FUNDING_TIMEOUT_MS = 60_000;

export interface KeyFunderOptions {
  logger: Logger;
  metrics?: KeyFunderMetrics;
  skipIgpClaim?: boolean;
  igp?: HyperlaneIgp;
  bridgeStateFile?: string;
  bridgeStateStore?: BridgeStateStore;
}

export class KeyFunder {
  private readonly validatedGasTokens = new Set<string>();
  private readonly bridgeStateStore: BridgeStateStore;

  constructor(
    private readonly multiProvider: MultiProvider,
    private readonly config: KeyFunderConfig,
    private readonly options: KeyFunderOptions,
  ) {
    const stateFilePath = options.bridgeStateFile ?? config.bridgeStateFile;
    this.bridgeStateStore =
      options.bridgeStateStore ??
      (stateFilePath
        ? new FileBridgeStateStore(stateFilePath, {
            logger: options.logger,
          })
        : new InMemoryBridgeStateStore());
  }

  /**
   * Funds chains independently; rejects only when every attempted chain fails.
   */
  async fundAllChains(): Promise<void> {
    const chainsToSkip = new Set(this.config.chainsToSkip ?? []);
    const chains = Object.keys(this.config.chains).filter(
      (chain) => !chainsToSkip.has(chain),
    );

    const results = await Promise.allSettled(
      chains.map(async (chain) => this.fundChainWithTimeout(chain)),
    );

    results.forEach((result, index) => {
      this.options.metrics?.recordChainFundingSuccess(
        chains[index],
        result.status === 'fulfilled',
      );
    });

    const failures = results
      .map((r, i) => ({ result: r, chain: chains[i] }))
      .filter(
        (entry): entry is { result: PromiseRejectedResult; chain: string } =>
          entry.result.status === 'rejected',
      );

    if (failures.length > 0) {
      const failedChains = failures.map((f) => ({
        chain: f.chain,
        error: f.result.reason?.message ?? String(f.result.reason),
      }));
      this.options.logger.error(
        { failedChains, totalChains: chains.length },
        'Some chains failed to fund',
      );
      if (chains.length > 0 && failures.length === chains.length) {
        throw new Error(
          `${failures.length}/${chains.length} chains failed to fund: ${failedChains.map((f) => f.chain).join(', ')}`,
        );
      }
    }
  }

  private async fundChainWithTimeout(chain: string): Promise<void> {
    const { promise: timeoutPromise, cleanup } = createTimeoutPromise(
      CHAIN_FUNDING_TIMEOUT_MS,
      `Funding timed out for chain ${chain}`,
    );

    try {
      await Promise.race([this.fundChain(chain), timeoutPromise]);
    } catch (error) {
      this.options.logger.error({ chain, error }, 'Chain funding failed');
      throw error;
    } finally {
      cleanup();
    }
  }

  async fundChain(chain: string): Promise<void> {
    if (!Object.prototype.hasOwnProperty.call(this.config.chains, chain)) {
      this.options.logger.warn({ chain }, 'No config for chain, skipping');
      return;
    }
    const chainConfig = this.config.chains[chain];

    const startTime = Date.now();
    const logger = this.options.logger.child({ chain });

    await this.validateGasTokenDecimals(chain);
    this.validateBridgeMetadataPrecision(chain);

    if (!this.options.skipIgpClaim && chainConfig.igp) {
      await this.claimFromIgp(chain, chainConfig);
    }

    try {
      await this.recordFunderBalance(chain);
    } catch (error) {
      logger.warn(
        { error },
        'Failed to record funder balance metric, continuing',
      );
    }

    const resolvedKeys = this.resolveKeysForChain(chain, chainConfig);
    if (resolvedKeys.length > 0) {
      await this.fundKeys(chain, resolvedKeys);
    }

    if (chainConfig.sweep?.enabled) {
      await this.sweepExcessFunds(chain, chainConfig);
    }

    const durationSeconds = (Date.now() - startTime) / 1000;
    this.options.metrics?.recordOperationDuration(
      chain,
      'fund',
      durationSeconds,
    );
    logger.info({ durationSeconds }, 'Chain funding completed');
  }

  private validateBridgeMetadataPrecision(chain: string): void {
    const bridge = this.config.chains[chain].bridge;
    if (!bridge) return;

    const destDecimals = this.getNativeDecimals(chain);
    const bridgeDecimals = getBridgeDecimals(bridge, destDecimals);
    assert(
      hasRepresentablePrecision(bridge.minBridgeThreshold, bridgeDecimals),
      `Bridge minBridgeThreshold ("${bridge.minBridgeThreshold}") on ${chain} exceeds token precision of ${bridgeDecimals} decimals`,
    );
    assert(
      hasRepresentablePrecision(bridge.maxBridgeAmount, bridgeDecimals),
      `Bridge maxBridgeAmount ("${bridge.maxBridgeAmount}") on ${chain} exceeds token precision of ${bridgeDecimals} decimals`,
    );

    const originDecimals =
      this.multiProvider.getChainMetadata(bridge.originChain).nativeToken
        ?.decimals ?? 18;
    assert(
      hasRepresentablePrecision(bridge.originReserveBuffer, originDecimals),
      `Bridge originReserveBuffer ("${bridge.originReserveBuffer}") on ${bridge.originChain} exceeds native precision of ${originDecimals} decimals`,
    );
  }

  private async validateGasTokenDecimals(chain: string): Promise<void> {
    const token = this.config.chains[chain].erc20GasToken;
    if (!token || this.validatedGasTokens.has(chain)) return;

    const decimals = await ERC20__factory.connect(
      token.address,
      this.multiProvider.getProvider(chain),
    ).decimals();
    assert(
      decimals === token.decimals,
      `ERC20 gas token decimals mismatch on ${chain}: configured ${token.decimals}, on-chain ${decimals} (${token.address})`,
    );
    this.validatedGasTokens.add(chain);
  }

  private getNativeDecimals(chain: string): number {
    return (
      this.config.chains[chain].erc20GasToken?.decimals ??
      this.multiProvider.getChainMetadata(chain).nativeToken?.decimals ??
      18
    );
  }

  private async getBalance(chain: string, address: string): Promise<BigNumber> {
    const token = this.config.chains[chain].erc20GasToken;
    const provider = this.multiProvider.getProvider(chain);
    return token
      ? ERC20__factory.connect(token.address, provider).balanceOf(address)
      : provider.getBalance(address);
  }

  private async getFunderBalance(chain: string): Promise<BigNumber> {
    const signer = this.multiProvider.getSigner(chain);
    return this.config.chains[chain].erc20GasToken
      ? this.getBalance(chain, await signer.getAddress())
      : signer.getBalance();
  }

  /** Builds a transfer with headroom for Nitro parent-chain fee changes. */
  private async prepareTransfer(
    chain: string,
    to: string,
    amount: BigNumber,
  ): Promise<PopulatedTransaction> {
    const token = this.config.chains[chain].erc20GasToken;
    const transaction = token
      ? await ERC20__factory.connect(
          token.address,
          this.multiProvider.getProvider(chain),
        ).populateTransaction.transfer(to, amount)
      : { to, value: amount };
    if (
      this.multiProvider.getChainMetadata(chain).technicalStack ===
      ChainTechnicalStack.ArbitrumNitro
    ) {
      // Nitro's parent-chain data fee can change after estimation.
      const estimatedGas = await this.multiProvider.estimateGas(
        chain,
        transaction,
      );
      return {
        ...transaction,
        gasLimit: addBufferToGasLimit(estimatedGas),
      };
    }
    return transaction;
  }

  private async recordFunderBalance(chain: string): Promise<void> {
    const signer = this.multiProvider.getSigner(chain);
    const funderAddress = await signer.getAddress();
    const funderBalance = await this.getFunderBalance(chain);
    const balance = parseFloat(
      ethers.utils.formatUnits(funderBalance, this.getNativeDecimals(chain)),
    );
    this.options.metrics?.recordUnifiedWalletBalance(
      chain,
      funderAddress,
      'key-funder',
      balance,
    );
  }

  private resolveKeysForChain(
    chain: string,
    chainConfig: ChainConfig,
  ): ResolvedKeyConfig[] {
    if (!chainConfig.balances) {
      return [];
    }

    const resolvedKeys: ResolvedKeyConfig[] = [];
    for (const [roleName, desiredBalance] of Object.entries(
      chainConfig.balances,
    )) {
      if (!Object.prototype.hasOwnProperty.call(this.config.roles, roleName)) {
        this.options.logger.warn(
          { chain, role: roleName },
          'Role not found in config, skipping',
        );
        continue;
      }
      const roleConfig = this.config.roles[roleName];

      resolvedKeys.push({
        address: roleConfig.address,
        role: roleName,
        desiredBalance,
      });
    }

    return resolvedKeys;
  }

  private async claimFromIgp(
    chain: string,
    chainConfig: ChainConfig,
  ): Promise<void> {
    const igpConfig = chainConfig.igp;
    if (!igpConfig || !this.options.igp) {
      return;
    }

    const logger = this.options.logger.child({ chain, operation: 'igp-claim' });
    const igpContract =
      this.options.igp.getContracts(chain).interchainGasPaymaster;
    const decimals = this.getNativeDecimals(chain);
    const igpBalance = await this.getBalance(chain, igpContract.address);
    const claimThreshold = ethers.utils.parseUnits(
      igpConfig.claimThreshold,
      decimals,
    );

    this.options.metrics?.recordIgpBalance(
      chain,
      parseFloat(ethers.utils.formatUnits(igpBalance, decimals)),
    );

    logger.info(
      {
        igpBalance: ethers.utils.formatUnits(igpBalance, decimals),
        claimThreshold: ethers.utils.formatUnits(claimThreshold, decimals),
      },
      'Checking IGP balance',
    );

    if (igpBalance.gt(claimThreshold)) {
      logger.info('IGP balance exceeds threshold, claiming');
      await this.multiProvider.sendTransaction(
        chain,
        chainConfig.erc20GasToken
          ? await igpContract.populateTransaction.claimToken(
              chainConfig.erc20GasToken.address,
            )
          : await igpContract.populateTransaction.claim(),
      );
      logger.info('IGP claim completed');
    }
  }

  private async fundKeys(
    chain: string,
    keys: ResolvedKeyConfig[],
  ): Promise<void> {
    const hasBridge = Boolean(this.config.chains[chain].bridge);
    const keyErrors: unknown[] = [];

    for (const key of keys) {
      try {
        await this.fundKey(chain, key);
      } catch (error) {
        if (!hasBridge) {
          throw error;
        }
        this.options.logger.error(
          { chain, role: key.role, address: key.address, error },
          'Failed to fund key on bridged chain; continuing remaining keys',
        );
        keyErrors.push(error);
      }
    }

    if (keyErrors.length > 0) {
      throw keyErrors[0];
    }
  }

  private async fundKey(chain: string, key: ResolvedKeyConfig): Promise<void> {
    const bridgeConfig = this.config.chains[chain].bridge;
    if (bridgeConfig) {
      await withRecipientBridgeLock(chain, key.address, async () =>
        this.fundKeyInternal(chain, key, true),
      );
      return;
    }
    await this.fundKeyInternal(chain, key, false);
  }

  private async fundKeyInternal(
    chain: string,
    key: ResolvedKeyConfig,
    recipientLockHeld: boolean,
  ): Promise<void> {
    const logger = this.options.logger.child({
      chain,
      address: key.address,
      role: key.role,
    });

    const decimals = this.getNativeDecimals(chain);
    const desiredBalance = ethers.utils.parseUnits(
      key.desiredBalance,
      decimals,
    );
    let currentBalance = await this.getBalance(chain, key.address);

    this.options.metrics?.recordWalletBalance(
      chain,
      key.address,
      key.role,
      parseFloat(ethers.utils.formatUnits(currentBalance, decimals)),
    );

    const bridgeConfig = this.config.chains[chain].bridge;
    let pendingAttempt: PersistedBridgeAttempt | undefined;
    if (bridgeConfig) {
      const storedAttempt = await this.bridgeStateStore.get(chain, key.address);
      if (storedAttempt) {
        try {
          pendingAttempt = await reconcilePendingBridgeAttempt({
            multiProvider: this.multiProvider,
            stateStore: this.bridgeStateStore,
            destinationChain: chain,
            recipient: key.address,
            destinationDecimals: decimals,
            bridge: bridgeConfig,
            logger,
          });
        } catch (error) {
          logger.warn(
            {
              error,
              originChain: storedAttempt.originChain,
              depositTxHash: storedAttempt.depositTxHash,
            },
            'Failed to reconcile pending bridge attempt; retaining pending attempt and continuing',
          );
          pendingAttempt = storedAttempt;
        }

        if (!pendingAttempt) {
          // Reconciliation cleared the stored attempt (e.g. deposit just delivered);
          // refresh balance so we neither over-fund from a pre-delivery snapshot
          // nor assume full credit if part of the deposit was already spent.
          currentBalance = await this.getBalance(chain, key.address);
          this.options.metrics?.recordWalletBalance(
            chain,
            key.address,
            key.role,
            parseFloat(ethers.utils.formatUnits(currentBalance, decimals)),
          );
        }
      }
    }

    const rawFundingAmount = this.calculateFundingAmount(
      currentBalance,
      desiredBalance,
    );

    if (rawFundingAmount.eq(0)) {
      logger.debug(
        { currentBalance: ethers.utils.formatUnits(currentBalance, decimals) },
        'Key balance sufficient, skipping',
      );
      return;
    }

    const pendingCredit = pendingAttempt
      ? BigNumber.from(pendingAttempt.bridgedAmount)
      : BigNumber.from(0);
    const fundingAmount = rawFundingAmount.gt(pendingCredit)
      ? rawFundingAmount.sub(pendingCredit)
      : BigNumber.from(0);

    if (fundingAmount.eq(0)) {
      logger.info(
        {
          originChain: pendingAttempt?.originChain,
          depositTxHash: pendingAttempt?.depositTxHash,
          pendingCredit: ethers.utils.formatUnits(pendingCredit, decimals),
        },
        'Pending bridge credit covers current key deficit, skipping duplicate funding',
      );
      return;
    }

    const funderAddress = await this.multiProvider.getSignerAddress(chain);
    const funderBalance = await this.getFunderBalance(chain);

    if (funderBalance.lt(fundingAmount)) {
      if (pendingAttempt) {
        logger.info(
          {
            originChain: pendingAttempt.originChain,
            depositTxHash: pendingAttempt.depositTxHash,
            phase: pendingAttempt.phase,
            pendingCredit: ethers.utils.formatUnits(pendingCredit, decimals),
            uncoveredDeficit: ethers.utils.formatUnits(fundingAmount, decimals),
          },
          'Pending bridge transfer still unsettled and destination funder cannot cover remaining deficit, skipping duplicate bridge',
        );
        return;
      }

      if (bridgeConfig) {
        const bridgeResult = await bridgeKeyFunding({
          multiProvider: this.multiProvider,
          destinationChain: chain,
          bridge: bridgeConfig,
          recipient: key.address,
          shortfallAmount: fundingAmount,
          destinationDecimals: decimals,
          baselineDestinationBalance: currentBalance,
          stateStore: this.bridgeStateStore,
          recipientLockHeld,
          logger,
        });
        if (bridgeResult) {
          this.options.metrics?.recordFundingAmount(
            chain,
            key.address,
            key.role,
            parseFloat(
              ethers.utils.formatUnits(bridgeResult.bridgedAmount, decimals),
            ),
          );
          return;
        }
        const activeAfterBridge = await this.bridgeStateStore.get(
          chain,
          key.address,
        );
        if (activeAfterBridge) {
          return;
        }
        throw new Error(
          `Insufficient funder balance on ${chain} (has ${ethers.utils.formatUnits(funderBalance, decimals)}, needs ${ethers.utils.formatUnits(fundingAmount, decimals)}) and cross-chain bridge declined to fund ${key.role} (${key.address})`,
        );
      }

      logger.error(
        {
          funderBalance: ethers.utils.formatUnits(funderBalance, decimals),
          requiredAmount: ethers.utils.formatUnits(fundingAmount, decimals),
        },
        'Funder balance insufficient to cover funding amount',
      );
      throw new Error(
        `Insufficient funder balance on ${chain}: has ${ethers.utils.formatUnits(funderBalance, decimals)}, needs ${ethers.utils.formatUnits(fundingAmount, decimals)}`,
      );
    }

    logger.info(
      {
        amount: ethers.utils.formatUnits(fundingAmount, decimals),
        currentBalance: ethers.utils.formatUnits(currentBalance, decimals),
        desiredBalance: ethers.utils.formatUnits(desiredBalance, decimals),
        funderAddress,
        funderBalance: ethers.utils.formatUnits(funderBalance, decimals),
      },
      'Funding key',
    );

    const tx = await this.multiProvider.sendTransaction(
      chain,
      await this.prepareTransfer(chain, key.address, fundingAmount),
    );

    this.options.metrics?.recordFundingAmount(
      chain,
      key.address,
      key.role,
      parseFloat(ethers.utils.formatUnits(fundingAmount, decimals)),
    );

    logger.info(
      {
        txHash: tx.transactionHash,
        txUrl: this.multiProvider.tryGetExplorerTxUrl(chain, {
          hash: tx.transactionHash,
        }),
      },
      'Funding transaction completed',
    );
  }

  private calculateFundingAmount(
    currentBalance: BigNumber,
    desiredBalance: BigNumber,
  ): BigNumber {
    if (currentBalance.gte(desiredBalance)) {
      return BigNumber.from(0);
    }
    const delta = desiredBalance.sub(currentBalance);
    const minDelta = desiredBalance
      .mul(MIN_DELTA_NUMERATOR)
      .div(MIN_DELTA_DENOMINATOR);
    return delta.gt(minDelta) ? delta : BigNumber.from(0);
  }

  private async sweepExcessFunds(
    chain: string,
    chainConfig: ChainConfig,
  ): Promise<void> {
    const sweepConfig = chainConfig.sweep;
    if (!sweepConfig?.enabled) {
      return;
    }

    const logger = this.options.logger.child({ chain, operation: 'sweep' });

    if (!sweepConfig.address || !sweepConfig.threshold) {
      throw new Error(
        `Sweep config is invalid for chain ${chain}: address and threshold are required when sweep is enabled`,
      );
    }

    const decimals = this.getNativeDecimals(chain);
    const threshold = ethers.utils.parseUnits(sweepConfig.threshold, decimals);
    const targetBalance = calculateMultipliedBalance(
      threshold,
      sweepConfig.targetMultiplier,
    );
    const triggerThreshold = calculateMultipliedBalance(
      threshold,
      sweepConfig.triggerMultiplier,
    );

    const funderBalance = await this.getFunderBalance(chain);

    logger.info(
      {
        funderBalance: ethers.utils.formatUnits(funderBalance, decimals),
        triggerThreshold: ethers.utils.formatUnits(triggerThreshold, decimals),
        targetBalance: ethers.utils.formatUnits(targetBalance, decimals),
      },
      'Checking sweep conditions',
    );

    if (funderBalance.gt(triggerThreshold)) {
      let sweepAmount = funderBalance.sub(targetBalance);
      const transfer = await this.prepareTransfer(
        chain,
        sweepConfig.address,
        sweepAmount,
      );
      let transaction = transfer;
      if (
        !chainConfig.erc20GasToken &&
        this.multiProvider.getChainMetadata(chain).technicalStack ===
          ChainTechnicalStack.ArbitrumNitro
      ) {
        // Reserve the same buffered limit and fee cap that will be submitted.
        const populated = await this.multiProvider
          .getSigner(chain)
          .populateTransaction(
            await this.multiProvider.prepareTx(chain, transfer),
          );
        const gasPrice = populated.maxFeePerGas ?? populated.gasPrice;
        assert(populated.gasLimit && gasPrice, 'Missing sweep gas parameters');
        const gasLimit = BigNumber.from(populated.gasLimit);
        const gasCost = gasLimit.mul(gasPrice);
        if (sweepAmount.lte(gasCost)) {
          logger.info('Sweep surplus cannot cover buffered gas cost, skipping');
          return;
        }
        sweepAmount = sweepAmount.sub(gasCost);
        transaction = {
          ...transfer,
          value: sweepAmount,
          gasLimit,
          type: populated.type,
          gasPrice:
            populated.gasPrice == null
              ? undefined
              : BigNumber.from(populated.gasPrice),
          maxFeePerGas:
            populated.maxFeePerGas == null
              ? undefined
              : BigNumber.from(populated.maxFeePerGas),
          maxPriorityFeePerGas:
            populated.maxPriorityFeePerGas == null
              ? undefined
              : BigNumber.from(populated.maxPriorityFeePerGas),
        };
      }

      logger.info(
        {
          sweepAmount: ethers.utils.formatUnits(sweepAmount, decimals),
          sweepAddress: sweepConfig.address,
        },
        'Sweeping excess funds',
      );

      const tx = await this.multiProvider.sendTransaction(chain, transaction);

      this.options.metrics?.recordSweepAmount(
        chain,
        parseFloat(ethers.utils.formatUnits(sweepAmount, decimals)),
      );

      logger.info(
        {
          txHash: tx.transactionHash,
          txUrl: this.multiProvider.tryGetExplorerTxUrl(chain, {
            hash: tx.transactionHash,
          }),
        },
        'Sweep completed',
      );
    } else {
      logger.debug('Funder balance below trigger threshold, no sweep needed');
    }
  }
}

/**
 * Multiplies a BigNumber by a decimal multiplier with 2 decimal precision (floored).
 * e.g., 1 ETH * 1.555 = 1.55 ETH (not 1.56 ETH)
 */
export function calculateMultipliedBalance(
  base: BigNumber,
  multiplier: number,
): BigNumber {
  return base.mul(Math.floor(multiplier * 100)).div(100);
}

function createTimeoutPromise(
  timeoutMs: number,
  errorMessage: string,
): { promise: Promise<never>; cleanup: () => void } {
  let timeoutId: NodeJS.Timeout;
  const promise = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error(errorMessage));
    }, timeoutMs);
  });
  return {
    promise,
    cleanup: () => {
      clearTimeout(timeoutId);
    },
  };
}
