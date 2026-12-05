import { utils as ethersUtils } from 'ethers';

import { type ChainName, type WarpCoreConfig } from '@hyperlane-xyz/sdk';
import { assert, rootLogger } from '@hyperlane-xyz/utils';

import { type CommandContext } from '../context/types.js';
import { log, logBlue, logGreen, logTable } from '../logger.js';
import { getWarpCoreConfigOrExit } from '../utils/warp.js';

import { WarpRecipientDuster } from './WarpRecipientDuster.js';
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_RECIPIENT_COOLDOWN_MS,
  type DustCycleSummary,
  type DusterConfigFile,
  MAX_TIMER_DELAY_MS,
  buildDusterChainTargets,
  loadDusterConfigFile,
} from './types.js';

export interface WarpDusterResolutionContext {
  registry: CommandContext['registry'];
  multiProvider: CommandContext['multiProvider'];
  skipConfirmation?: boolean;
  chains?: ChainName[];
  warpCoreConfig?: WarpCoreConfig;
  dusterWarpCoreConfigs?: WarpCoreConfig[];
  dusterConfigFile?: DusterConfigFile;
}

export interface RunWarpRouteDusterParams {
  context: CommandContext;
  warpRouteId?: string;
  configPath?: string;
  chains?: ChainName[];
  origins?: string[];
  dustAmount?: string;
  maxRecipientBalance?: string;
  minTransferAmount?: string;
  minFunderBalance?: string;
  lookbackBlocks?: number;
  maxBlockRange?: number;
  confirmations?: number;
  pollInterval?: number;
  cooldownMs?: number;
  maxDustsPerCycle?: number;
  maxTransferAttempts?: number;
  stateFile?: string;
  once?: boolean;
  dryRun?: boolean;
}

function assertOptionalInt(
  value: number | undefined,
  flagName: string,
  allowZero: boolean,
): void {
  if (value === undefined) return;
  assert(
    Number.isInteger(value) && (allowZero ? value >= 0 : value > 0),
    `${flagName} must be ${allowZero ? 'a non-negative' : 'a positive'} integer, got: ${value}`,
  );
}

export function collectDusterRouteIds(
  warpRouteId: string | undefined,
  configFile: DusterConfigFile | undefined,
): Set<string> {
  const routeIds = new Set<string>();
  if (warpRouteId && warpRouteId.length > 0) {
    routeIds.add(warpRouteId);
  }
  if (configFile?.warpRouteId) {
    routeIds.add(configFile.warpRouteId);
  }
  if (configFile?.warpRouteIds) {
    for (const id of configFile.warpRouteIds) {
      routeIds.add(id);
    }
  }
  return routeIds;
}

export async function resolveDusterConfigAndRoutes(params: {
  context: WarpDusterResolutionContext;
  warpRouteId?: string;
  configPath?: string;
  chains?: ChainName[];
  snapshotCarrier?: object;
}): Promise<{
  configFile: DusterConfigFile | undefined;
  warpCoreConfigs: WarpCoreConfig[];
  routeIds: Set<string>;
}> {
  const { context, warpRouteId, configPath, chains, snapshotCarrier } = params;

  const configFile =
    context.dusterConfigFile ??
    (configPath && configPath.length > 0
      ? loadDusterConfigFile(configPath, snapshotCarrier)
      : undefined);

  if (configFile) {
    context.dusterConfigFile = configFile;
  }

  const routeIds = collectDusterRouteIds(warpRouteId, configFile);

  if (context.dusterWarpCoreConfigs !== undefined) {
    return {
      configFile,
      warpCoreConfigs: context.dusterWarpCoreConfigs,
      routeIds,
    };
  }

  if (
    context.warpCoreConfig &&
    routeIds.size === 1 &&
    warpRouteId !== undefined
  ) {
    const cachedSingle = [context.warpCoreConfig];
    context.dusterWarpCoreConfigs = cachedSingle;
    return {
      configFile,
      warpCoreConfigs: cachedSingle,
      routeIds,
    };
  }

  const hasExplicitConfigRouters = Boolean(
    configFile &&
    Object.values(configFile.chains).some(
      (chainCfg) =>
        chainCfg.enabled !== false &&
        Boolean(chainCfg.routers && chainCfg.routers.length > 0),
    ),
  );
  const perRouteChainFilter =
    routeIds.size === 1 &&
    !hasExplicitConfigRouters &&
    chains &&
    chains.length > 0
      ? chains
      : undefined;

  const warpCoreConfigs: WarpCoreConfig[] = [];
  for (const routeId of routeIds) {
    const resolvedConfig = await getWarpCoreConfigOrExit({
      context,
      warpRouteId: routeId,
      chains: perRouteChainFilter,
    });
    warpCoreConfigs.push(resolvedConfig);
  }

  context.dusterWarpCoreConfigs = warpCoreConfigs;
  if (warpCoreConfigs.length === 1 && warpRouteId) {
    context.warpCoreConfig = warpCoreConfigs[0];
  }

  return { configFile, warpCoreConfigs, routeIds };
}

export async function runWarpRouteDuster(
  params: RunWarpRouteDusterParams,
): Promise<DustCycleSummary | void> {
  const { context, configPath } = params;

  assertOptionalInt(params.lookbackBlocks, '--lookback-blocks', true);
  assertOptionalInt(params.maxBlockRange, '--max-block-range', false);
  assertOptionalInt(params.confirmations, '--confirmations', true);
  assertOptionalInt(params.pollInterval, '--poll-interval', false);
  assertOptionalInt(params.cooldownMs, '--cooldown-ms', true);
  assertOptionalInt(params.maxDustsPerCycle, '--max-dusts-per-cycle', false);
  assertOptionalInt(
    params.maxTransferAttempts,
    '--max-transfer-attempts',
    false,
  );

  const { configFile, warpCoreConfigs, routeIds } =
    await resolveDusterConfigAndRoutes({
      context,
      warpRouteId: params.warpRouteId,
      configPath,
      chains: params.chains,
    });

  assert(
    routeIds.size > 0 || configFile !== undefined,
    'Provide either --warp-route-id or --config to run the warp recipient duster',
  );

  const targets = buildDusterChainTargets({
    multiProvider: context.multiProvider,
    warpCoreConfigs,
    configFile,
    chainsFilter: params.chains,
    originsFilter: params.origins,
    dustAmount: params.dustAmount,
    maxRecipientBalance: params.maxRecipientBalance,
    minTransferAmount: params.minTransferAmount,
    minFunderBalance: params.minFunderBalance,
    confirmations: params.confirmations,
    lookbackBlocks: params.lookbackBlocks,
    maxBlockRange: params.maxBlockRange,
    maxDustsPerCycle: params.maxDustsPerCycle,
  });

  const effectiveDryRun = Boolean(params.dryRun || configFile?.dryRun);
  const pollIntervalMs =
    params.pollInterval ??
    configFile?.pollIntervalMs ??
    DEFAULT_POLL_INTERVAL_MS;
  assert(
    Number.isInteger(pollIntervalMs) &&
      pollIntervalMs > 0 &&
      pollIntervalMs <= MAX_TIMER_DELAY_MS,
    `Polling interval must be an integer between 1 and ${MAX_TIMER_DELAY_MS} ms, got: ${pollIntervalMs}`,
  );

  const recipientCooldownMs =
    params.cooldownMs ??
    configFile?.recipientCooldownMs ??
    DEFAULT_RECIPIENT_COOLDOWN_MS;
  const stateFile = params.stateFile ?? configFile?.stateFile;
  const maxTransferAttempts =
    params.maxTransferAttempts ?? configFile?.maxTransferAttempts;

  logBlue(
    `Configured warp recipient duster across ${targets.length} EVM chain(s)${effectiveDryRun ? ' [DRY-RUN]' : ''}:`,
  );
  for (const target of targets) {
    const formattedDust = ethersUtils.formatUnits(
      target.dustAmountWei,
      target.nativeDecimals,
    );
    const formattedMaxBal = ethersUtils.formatUnits(
      target.maxRecipientBalanceWei,
      target.nativeDecimals,
    );
    log(
      `  • ${target.chainName}: ${target.routers.length} router(s), dust=${formattedDust} ${target.nativeSymbol}, maxRecipientBalance=${formattedMaxBal} ${target.nativeSymbol}`,
    );
  }

  const duster = new WarpRecipientDuster(context.multiProvider, targets, {
    pollIntervalMs,
    recipientCooldownMs,
    dryRun: effectiveDryRun,
    maxTransferAttempts,
    stateFile,
    logger: rootLogger.child({ module: 'warp-duster' }),
  });

  if (params.once) {
    const summary = await duster.runCycle();
    logTable(
      summary.chains.map((chainSummary) => ({
        Chain: chainSummary.chainName,
        Blocks: `${chainSummary.fromBlock}..${chainSummary.toBlock}`,
        Events: chainSummary.eventsObserved,
        Eligible: chainSummary.eligibleTransfers,
        Dusted: chainSummary.dustedCount,
        DryRun: chainSummary.dryRunCount,
        Skipped: chainSummary.skippedCount,
        Failed: chainSummary.failedCount,
        TerminalFailed: chainSummary.terminalFailedCount,
      })),
    );
    if (effectiveDryRun) {
      logGreen(
        `Dry-run cycle finished: ${summary.totalDryRun} recipient(s) eligible for dusting (${summary.totalSkipped} skipped).`,
      );
    } else {
      logGreen(
        `Duster cycle finished: ${summary.totalDusted} recipient(s) dusted, ${summary.totalSkipped} skipped, ${summary.totalFailed} failed.`,
      );
    }
    return summary;
  }

  const abortController = new AbortController();
  const handleSignal = () => {
    log('Stopping warp recipient duster...');
    abortController.abort();
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  try {
    await duster.start(abortController.signal);
  } finally {
    process.removeListener('SIGINT', handleSignal);
    process.removeListener('SIGTERM', handleSignal);
  }
}
