import { BigNumber } from 'ethers';

import { TokenStandard, type MultiProvider } from '@hyperlane-xyz/sdk';
import { assert, isEVMLike } from '@hyperlane-xyz/utils';

import { DEFAULT_LOCAL_REGISTRY } from '../commands/options.js';
import { type CommandContext } from '../context/types.js';
import { log, logBlue, logGreen, warnYellow } from '../logger.js';
import { readYamlOrJson, tryReadJson, writeJson } from '../utils/files.js';
import { getWarpCoreConfigOrExit } from '../utils/warp.js';

import { parseNativeUnits } from './codec.js';
import { WarpRecipientDuster } from './engine.js';
import {
  type WarpDustFileChainConfig,
  type WarpDustFileConfig,
  formatDustActionMessages,
  parseWarpDustFileConfig,
  resolveDefaultDusterCachePath,
  runDusterPollLoop,
} from './runner.js';
import {
  type WarpDustAction,
  type WarpDustChainAdapter,
  type WarpDustChainPolicy,
  type WarpDustPersistedState,
} from './types.js';

export type { WarpDustFileChainConfig, WarpDustFileConfig };

export interface RunWarpDustArgs {
  context: CommandContext;
  warpRouteId?: string;
  chains?: string[];
  dustAmount: string;
  maxBalance: string;
  topUp: boolean;
  minTransferAmount: string;
  lookbackBlocks: number;
  confirmations: number;
  maxBlockRange: number;
  intervalMs: number;
  cooldownSec: number;
  maxDustsPerRecipient: number;
  includeNativeRoutes: boolean;
  configPath?: string;
  cachePath?: string;
  dryRun: boolean;
  once: boolean;
}

function createEvmChainAdapter(
  multiProvider: MultiProvider,
  chain: string,
  dryRun: boolean,
): WarpDustChainAdapter {
  const provider = multiProvider.getProvider(chain);
  return {
    async getBlockNumber() {
      return provider.getBlockNumber();
    },
    async getLogs({ addresses, topic0, fromBlock, toBlock }) {
      const logs = await provider.getLogs({
        address: addresses,
        topics: [topic0],
        fromBlock,
        toBlock,
      });
      return logs.map((entry) => ({
        address: entry.address,
        topics: entry.topics,
        data: entry.data,
        blockNumber: entry.blockNumber,
        transactionHash: entry.transactionHash,
        logIndex: entry.logIndex,
      }));
    },
    async getNativeBalance(address: string) {
      const bal = await provider.getBalance(address);
      return BigInt(bal.toString());
    },
    async getSenderBalance() {
      if (dryRun) return 0n;
      const signer = multiProvider.getSigner(chain);
      const bal = await signer.getBalance();
      return BigInt(bal.toString());
    },
    async estimateTransferFeeWei(to: string, amountWei: bigint) {
      if (dryRun) return 0n;
      const signer = multiProvider.getSigner(chain);
      const from = await signer.getAddress();
      const tx = {
        from,
        to,
        value: BigNumber.from(amountWei.toString()),
      };
      const [feeData, gasLimit] = await Promise.all([
        provider.getFeeData(),
        provider.estimateGas(tx).catch(() => BigNumber.from(21_000)),
      ]);
      const effectiveGas = gasLimit.gt(21_000)
        ? gasLimit
        : BigNumber.from(21_000);
      const feePerGas =
        feeData.maxFeePerGas ??
        feeData.gasPrice ??
        (await provider.getGasPrice());
      return BigInt(effectiveGas.mul(feePerGas).toString());
    },
    async sendNativeDust(to: string, amountWei: bigint) {
      const receipt = await multiProvider.sendTransaction(chain, {
        to,
        value: BigNumber.from(amountWei.toString()),
      });
      return receipt.transactionHash;
    },
  };
}

function logDustActions(
  actions: WarpDustAction[],
  decimalsByChain: Record<string, number>,
): void {
  for (const entry of formatDustActionMessages(actions, decimalsByChain)) {
    if (entry.level === 'green') logGreen(entry.message);
    else if (entry.level === 'blue') logBlue(entry.message);
    else warnYellow(entry.message);
  }
}

function getNativeDecimals(
  multiProvider: MultiProvider,
  chain: string,
): number {
  return multiProvider.tryGetChainMetadata(chain)?.nativeToken?.decimals ?? 18;
}

export async function runWarpRouteDuster(args: RunWarpDustArgs): Promise<void> {
  const { context, warpRouteId, chains, configPath, cachePath, dryRun, once } =
    args;

  const fileConfig: WarpDustFileConfig = configPath
    ? parseWarpDustFileConfig(readYamlOrJson(configPath))
    : {};

  const warpCoreConfig =
    context.warpCoreConfig ??
    (await getWarpCoreConfigOrExit({
      context,
      warpRouteId,
      chains,
    }));

  const includeNative =
    fileConfig.includeNativeRoutes ?? args.includeNativeRoutes;
  const chainFilter = chains?.length ? new Set(chains) : undefined;

  const routersByChain = new Map<string, string[]>();
  for (const token of warpCoreConfig.tokens) {
    if (chainFilter && !chainFilter.has(token.chainName)) continue;
    if (!token.addressOrDenom) continue;
    if (!isEVMLike(context.multiProvider.getProtocol(token.chainName))) {
      continue;
    }
    if (!includeNative && token.standard === TokenStandard.EvmHypNative) {
      continue;
    }
    const list = routersByChain.get(token.chainName) ?? [];
    list.push(token.addressOrDenom);
    routersByChain.set(token.chainName, list);
  }

  assert(
    routersByChain.size > 0,
    'No eligible EVM warp route token routers found to monitor for gas dusting.',
  );

  const policies: Record<string, WarpDustChainPolicy> = {};
  const adapters: Record<string, WarpDustChainAdapter> = {};
  const decimalsByChain: Record<string, number> = {};

  for (const [chain, routers] of routersByChain) {
    const decimals = getNativeDecimals(context.multiProvider, chain);
    decimalsByChain[chain] = decimals;
    const override = fileConfig.chains?.[chain];
    policies[chain] = {
      routers,
      dustAmountWei: parseNativeUnits(
        override?.dustAmount ?? args.dustAmount,
        decimals,
      ),
      maxRecipientBalanceWei: parseNativeUnits(
        override?.maxRecipientBalance ?? args.maxBalance,
        decimals,
      ),
      topUp: override?.topUp ?? args.topUp,
      minTransferAmount: BigInt(
        override?.minTransferAmount ?? args.minTransferAmount,
      ),
      allowedOrigins: override?.allowedOrigins,
      minSenderReserveWei: override?.minSenderReserve
        ? parseNativeUnits(override.minSenderReserve, decimals)
        : 0n,
      maxBlockRange: override?.maxBlockRange ?? args.maxBlockRange,
      confirmations: override?.confirmations ?? args.confirmations,
      lookbackBlocks: override?.lookbackBlocks ?? args.lookbackBlocks,
    };
    adapters[chain] = createEvmChainAdapter(
      context.multiProvider,
      chain,
      dryRun,
    );
  }

  const duster = new WarpRecipientDuster(
    {
      chains: policies,
      cooldownMs: (fileConfig.cooldownSec ?? args.cooldownSec) * 1000,
      maxDustsPerRecipient:
        fileConfig.maxDustsPerRecipient ?? args.maxDustsPerRecipient,
      dryRun,
      onChainError: (chain, err) => {
        warnYellow(`[${chain}] Warp duster poll error: ${String(err)}`);
      },
    },
    adapters,
  );

  const effectiveCachePath =
    cachePath ??
    resolveDefaultDusterCachePath(
      DEFAULT_LOCAL_REGISTRY,
      policies,
      warpRouteId,
    );

  const cached = tryReadJson<WarpDustPersistedState>(effectiveCachePath);
  if (cached) duster.hydrate(cached);

  log(
    `Monitoring warp route recipients across chains: ${Object.keys(policies).join(', ')}`,
  );

  await runDusterPollLoop({
    intervalMs: args.intervalMs,
    once,
    dryRun,
    pollTick: async () => {
      const actions = await duster.pollAll();
      logDustActions(actions, decimalsByChain);
    },
    saveCache: () => {
      writeJson(effectiveCachePath, duster.state);
    },
    onError: (err) => {
      warnYellow(`Warp duster poll error: ${String(err)}`);
    },
  });
}
