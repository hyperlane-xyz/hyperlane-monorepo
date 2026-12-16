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

import type {
  ChainConfig,
  KeyFunderConfig,
  ResolvedKeyConfig,
} from '../config/types.js';
import {
  isCosmosProtocol,
  type CosmosChainClient,
} from '../cosmos/CosmosChainClient.js';
import type { KeyFunderMetrics } from '../metrics/Metrics.js';

const MIN_DELTA_NUMERATOR = BigNumber.from(6);
const MIN_DELTA_DENOMINATOR = BigNumber.from(10);

const CHAIN_FUNDING_TIMEOUT_MS = 60_000;

export interface KeyFunderOptions {
  logger: Logger;
  metrics?: KeyFunderMetrics;
  skipIgpClaim?: boolean;
  igp?: HyperlaneIgp;
  cosmosClients?: Record<string, CosmosChainClient>;
  cosmosClientErrors?: Record<string, Error>;
}

export class KeyFunder {
  private readonly validatedGasTokens = new Set<string>();

  constructor(
    private readonly multiProvider: MultiProvider,
    private readonly config: KeyFunderConfig,
    private readonly options: KeyFunderOptions,
  ) {}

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
    this.validateChainAmounts(chain, chainConfig);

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

  private getCosmosClient(chain: string): CosmosChainClient | undefined {
    const connectionError = this.options.cosmosClientErrors?.[chain];
    if (connectionError) {
      throw connectionError;
    }
    const configuredClient = this.options.cosmosClients?.[chain];
    const metadata = this.multiProvider.tryGetChainMetadata(chain);
    if (isCosmosProtocol(metadata?.protocol)) {
      assert(
        configuredClient,
        `Missing CosmosChainClient for Cosmos chain: ${chain}`,
      );
      return configuredClient;
    }
    return configuredClient;
  }

  private validateChainAmounts(chain: string, chainConfig: ChainConfig): void {
    const decimals = this.getNativeDecimals(chain);

    if (chainConfig.igp) {
      parseAmountForDecimals(
        chainConfig.igp.claimThreshold,
        decimals,
        'igp.claimThreshold',
        chain,
      );
    }

    if (chainConfig.balances) {
      for (const [roleName, desiredBalance] of Object.entries(
        chainConfig.balances,
      )) {
        parseAmountForDecimals(
          desiredBalance,
          decimals,
          `balances.${roleName}`,
          chain,
        );
      }
    }

    if (chainConfig.sweep?.enabled) {
      const sweepConfig = chainConfig.sweep;
      if (!sweepConfig.address || !sweepConfig.threshold) {
        throw new Error(
          `Sweep config is invalid for chain ${chain}: address and threshold are required when sweep is enabled`,
        );
      }
      const threshold = parseAmountForDecimals(
        sweepConfig.threshold,
        decimals,
        'sweep.threshold',
        chain,
      );
      calculateMultipliedBalance(threshold, sweepConfig.targetMultiplier);
      calculateMultipliedBalance(threshold, sweepConfig.triggerMultiplier);
    }
  }

  private async validateGasTokenDecimals(chain: string): Promise<void> {
    const token = this.config.chains[chain].erc20GasToken;
    if (!token || this.validatedGasTokens.has(chain)) return;

    assert(
      !this.getCosmosClient(chain),
      `erc20GasToken is not supported on Cosmos chain ${chain}`,
    );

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
    const cosmosClient = this.getCosmosClient(chain);
    const metadata = this.multiProvider.tryGetChainMetadata(chain);
    const nativeToken =
      metadata?.nativeToken ??
      (
        this.multiProvider.getChainMetadata(chain) as
          | { nativeToken?: { decimals?: number } }
          | undefined
      )?.nativeToken;
    return (
      this.config.chains[chain].erc20GasToken?.decimals ??
      nativeToken?.decimals ??
      (cosmosClient ? 6 : 18)
    );
  }

  private async getBalance(chain: string, address: string): Promise<BigNumber> {
    const cosmosClient = this.getCosmosClient(chain);
    if (cosmosClient) {
      return cosmosClient.getBalance(address);
    }
    const token = this.config.chains[chain].erc20GasToken;
    const provider = this.multiProvider.getProvider(chain);
    return token
      ? ERC20__factory.connect(token.address, provider).balanceOf(address)
      : provider.getBalance(address);
  }

  private async getFunderAddress(chain: string): Promise<string> {
    const cosmosClient = this.getCosmosClient(chain);
    if (cosmosClient) {
      return cosmosClient.getFunderAddress();
    }
    return this.multiProvider.getSignerAddress(chain);
  }

  private async getFunderBalance(chain: string): Promise<BigNumber> {
    const cosmosClient = this.getCosmosClient(chain);
    if (cosmosClient) {
      return cosmosClient.getBalance(cosmosClient.getFunderAddress());
    }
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
    const cosmosClient = this.getCosmosClient(chain);
    const funderAddress = cosmosClient
      ? cosmosClient.getFunderAddress()
      : await this.multiProvider.getSigner(chain).getAddress();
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
      const address = roleConfig.chainAddresses?.[chain] ?? roleConfig.address;
      if (!address) {
        this.options.logger.warn(
          { chain, role: roleName },
          'Role has no address configured for chain, skipping',
        );
        continue;
      }

      resolvedKeys.push({
        address,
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
    if (!igpConfig) {
      return;
    }

    const cosmosClient = this.getCosmosClient(chain);
    if (!cosmosClient && !this.options.igp) {
      return;
    }

    const logger = this.options.logger.child({ chain, operation: 'igp-claim' });
    const decimals = this.getNativeDecimals(chain);
    const claimThreshold = parseAmountForDecimals(
      igpConfig.claimThreshold,
      decimals,
      'igp.claimThreshold',
      chain,
    );

    if (cosmosClient) {
      const igpBalance = await cosmosClient.getIgpClaimableBalance(
        igpConfig.address,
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
        const tx = await cosmosClient.claimIgp(igpConfig.address);
        logger.info(
          {
            txHash: tx.transactionHash,
            txUrl: this.multiProvider.tryGetExplorerTxUrl(chain, {
              hash: tx.transactionHash,
            }),
          },
          'IGP claim completed',
        );
      }
      return;
    }

    assert(this.options.igp, `Missing HyperlaneIgp instance for ${chain}`);
    const igpContract =
      this.options.igp.getContracts(chain).interchainGasPaymaster;
    const igpBalance = await this.getBalance(chain, igpContract.address);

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
    for (const key of keys) {
      await this.fundKey(chain, key);
    }
  }

  private async fundKey(chain: string, key: ResolvedKeyConfig): Promise<void> {
    const logger = this.options.logger.child({
      chain,
      address: key.address,
      role: key.role,
    });

    const decimals = this.getNativeDecimals(chain);
    const desiredBalance = parseAmountForDecimals(
      key.desiredBalance,
      decimals,
      `balances.${key.role}`,
      chain,
    );
    const currentBalance = await this.getBalance(chain, key.address);
    const fundingAmount = this.calculateFundingAmount(
      currentBalance,
      desiredBalance,
    );

    this.options.metrics?.recordWalletBalance(
      chain,
      key.address,
      key.role,
      parseFloat(ethers.utils.formatUnits(currentBalance, decimals)),
    );

    if (fundingAmount.eq(0)) {
      logger.debug(
        { currentBalance: ethers.utils.formatUnits(currentBalance, decimals) },
        'Key balance sufficient, skipping',
      );
      return;
    }

    const funderAddress = await this.getFunderAddress(chain);
    const funderBalance = await this.getFunderBalance(chain);

    if (funderBalance.lt(fundingAmount)) {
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

    const cosmosClient = this.getCosmosClient(chain);
    const tx = cosmosClient
      ? await cosmosClient.sendNativeTokens(key.address, fundingAmount)
      : await this.multiProvider.sendTransaction(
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
    const threshold = parseAmountForDecimals(
      sweepConfig.threshold,
      decimals,
      'sweep.threshold',
      chain,
    );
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
      const cosmosClient = this.getCosmosClient(chain);
      let tx: { transactionHash: string };

      if (cosmosClient) {
        logger.info(
          {
            sweepAmount: ethers.utils.formatUnits(sweepAmount, decimals),
            sweepAddress: sweepConfig.address,
          },
          'Sweeping excess funds',
        );
        tx = await cosmosClient.sendNativeTokens(
          sweepConfig.address,
          sweepAmount,
        );
      } else {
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
          assert(
            populated.gasLimit && gasPrice,
            'Missing sweep gas parameters',
          );
          const gasLimit = BigNumber.from(populated.gasLimit);
          const gasCost = gasLimit.mul(gasPrice);
          if (sweepAmount.lte(gasCost)) {
            logger.info(
              'Sweep surplus cannot cover buffered gas cost, skipping',
            );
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

        tx = await this.multiProvider.sendTransaction(chain, transaction);
      }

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
 * Parses a decimal token amount against the chain's native decimals,
 * allowing trailing fractional zeros while rejecting excess significant digits.
 */
export function parseAmountForDecimals(
  amount: string,
  decimals: number,
  fieldName: string,
  chain: string,
): BigNumber {
  assert(
    /^\d+(?:\.\d+)?$/.test(amount),
    `Invalid decimal amount "${amount}" for ${fieldName} on ${chain}`,
  );
  const dotIndex = amount.indexOf('.');
  const whole = dotIndex === -1 ? amount : amount.slice(0, dotIndex);
  const fraction = dotIndex === -1 ? '' : amount.slice(dotIndex + 1);
  const trimmedFraction = fraction.replace(/0+$/, '');
  if (trimmedFraction.length > decimals) {
    throw new Error(
      `Configured ${fieldName} "${amount}" on ${chain} exceeds chain token precision (${decimals} decimals)`,
    );
  }
  const normalized =
    trimmedFraction.length > 0 ? `${whole}.${trimmedFraction}` : whole;
  return ethers.utils.parseUnits(normalized, decimals);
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
