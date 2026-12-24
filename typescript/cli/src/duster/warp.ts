import { BigNumber } from 'ethers';

import { TokenStandard, type MultiProvider } from '@hyperlane-xyz/sdk';
import { assert, isEVMLike } from '@hyperlane-xyz/utils';

import { type CommandContext } from '../context/types.js';
import { log, logBlue, logGreen, warnYellow } from '../logger.js';
import { readYamlOrJson, tryReadJson, writeJson } from '../utils/files.js';
import { getWarpCoreConfigOrExit } from '../utils/warp.js';

import { formatNativeUnits, parseNativeUnits } from './codec.js';
import { WarpRecipientDuster } from './engine.js';
import {
  type WarpDustAction,
  type WarpDustChainAdapter,
  type WarpDustChainPolicy,
  type WarpDustPersistedState,
} from './types.js';

export interface WarpDustFileChainConfig {
  dustAmount?: string;
  maxRecipientBalance?: string;
  topUp?: boolean;
  minTransferAmount?: string;
  allowedOrigins?: number[];
  minSenderReserve?: string;
  maxBlockRange?: number;
  confirmations?: number;
  lookbackBlocks?: number;
}

export interface WarpDustFileConfig {
  cooldownSec?: number;
  maxDustsPerRecipient?: number;
  includeNativeRoutes?: boolean;
  chains?: Record<string, WarpDustFileChainConfig>;
}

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
    async sendNativeDust(to: string, amountWei: bigint) {
      const receipt = await multiProvider.sendTransaction(chain, {
        to,
        value: BigNumber.from(amountWei.toString()),
      });
      return receipt.transactionHash;
    },
  };
}

function logDustActions(actions: WarpDustAction[]): void {
  for (const action of actions) {
    if (action.reason === 'dusted') {
      logGreen(
        `[${action.chain}] Dusted ${action.recipient} with ${formatNativeUnits(action.dustSentWei)} native gas (tx: ${action.dustTxHash}, warpTx: ${action.sourceTxHash})`,
      );
    } else if (action.reason === 'dry-run') {
      logBlue(
        `[${action.chain}] [DRY-RUN] Would dust ${action.recipient} with ${formatNativeUnits(action.dustSentWei)} native gas (balance: ${formatNativeUnits(action.recipientBalanceWei)}, warpTx: ${action.sourceTxHash})`,
      );
    } else if (action.reason === 'insufficient-sender-balance') {
      warnYellow(
        `[${action.chain}] Insufficient duster wallet balance to send ${formatNativeUnits(action.dustSentWei)} to ${action.recipient}`,
      );
    }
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
    ? (readYamlOrJson(configPath) as WarpDustFileConfig)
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

  for (const [chain, routers] of routersByChain) {
    const decimals = getNativeDecimals(context.multiProvider, chain);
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
    },
    adapters,
  );

  if (cachePath) {
    const cached = tryReadJson<WarpDustPersistedState>(cachePath);
    if (cached) duster.hydrate(cached);
  }

  const saveCache = () => {
    if (cachePath) writeJson(cachePath, duster.state);
  };

  log(
    `Monitoring warp route recipients across chains: ${Object.keys(policies).join(', ')}`,
  );
  const initialActions = await duster.pollAll();
  logDustActions(initialActions);
  saveCache();

  if (once) return;

  await new Promise<void>((resolve) => {
    const timer = setInterval(async () => {
      try {
        const actions = await duster.pollAll();
        logDustActions(actions);
        saveCache();
      } catch (err) {
        warnYellow(`Warp duster poll error: ${String(err)}`);
      }
    }, args.intervalMs);

    const stop = () => {
      clearInterval(timer);
      saveCache();
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}
