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
  buildDusterChainTargets,
  loadDusterConfigFile,
} from './types.js';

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

  const configFile = configPath ? loadDusterConfigFile(configPath) : undefined;
  const routeIds = new Set<string>();
  if (params.warpRouteId) {
    routeIds.add(params.warpRouteId);
  }
  if (configFile?.warpRouteId) {
    routeIds.add(configFile.warpRouteId);
  }
  if (configFile?.warpRouteIds) {
    for (const id of configFile.warpRouteIds) {
      routeIds.add(id);
    }
  }

  assert(
    routeIds.size > 0 || configFile !== undefined,
    'Provide either --warp-route-id or --config to run the warp recipient duster',
  );

  const warpCoreConfigs: WarpCoreConfig[] = [];
  if (
    context.warpCoreConfig &&
    routeIds.size === 1 &&
    params.warpRouteId !== undefined
  ) {
    warpCoreConfigs.push(context.warpCoreConfig);
  } else {
    for (const routeId of routeIds) {
      const resolvedConfig = await getWarpCoreConfigOrExit({
        context,
        warpRouteId: routeId,
        chains:
          params.chains && params.chains.length > 0 ? params.chains : undefined,
      });
      warpCoreConfigs.push(resolvedConfig);
    }
  }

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
  const recipientCooldownMs =
    params.cooldownMs ??
    configFile?.recipientCooldownMs ??
    DEFAULT_RECIPIENT_COOLDOWN_MS;
  const stateFile = params.stateFile ?? configFile?.stateFile;

  logBlue('Configured warp recipient duster targets:');
  logTable(
    Object.fromEntries(
      targets.map((t) => [
        t.chainName,
        {
          Routers: t.routers
            .map((r) => `${r.symbol} (${r.address})`)
            .join(', '),
          DustAmount: `${ethersUtils.formatUnits(t.dustAmountWei, t.nativeDecimals)} ${t.nativeSymbol}`,
          MaxRecipientBalance: `${ethersUtils.formatUnits(t.maxRecipientBalanceWei, t.nativeDecimals)} ${t.nativeSymbol}`,
          Mode: effectiveDryRun ? 'dry-run' : 'live',
        },
      ]),
    ),
  );

  const duster = new WarpRecipientDuster(context.multiProvider, targets, {
    pollIntervalMs,
    recipientCooldownMs,
    dryRun: effectiveDryRun,
    stateFile,
    logger: rootLogger.child({ module: 'warp-duster' }),
  });

  if (params.once) {
    const summary = await duster.runCycle();
    logGreen(
      `Warp duster cycle complete: observed=${summary.totalEventsObserved}, dusted=${summary.totalDusted}, dryRun=${summary.totalDryRun}, skipped=${summary.totalSkipped}, failed=${summary.totalFailed}`,
    );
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
