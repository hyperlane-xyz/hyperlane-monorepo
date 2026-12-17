import search from '@inquirer/search';

import { filterWarpRoutesIds } from '@hyperlane-xyz/registry';
import {
  type ChainName,
  filterWarpCoreConfigMapByChains,
  type WarpCoreConfig,
  WarpCoreConfigSchema,
  type WarpRouteDeployConfigMailboxRequired,
} from '@hyperlane-xyz/sdk';
import {
  assert,
  intersection,
  objFilter,
  setEquality,
} from '@hyperlane-xyz/utils';

import { readWarpRouteDeployConfig } from '../config/warp.js';
import { type CommandContext } from '../context/types.js';
import { logRed } from '../logger.js';

interface WarpCoreConfigArgs {
  context: CommandContext;
  warpRouteId?: string;
  chains?: string[];
}

/**
 * Resolves a warp route ID and returns its WarpCoreConfig.
 *
 * Supports either:
 * - full route IDs (e.g. `ETH/ethereum-arbitrum`)
 * - symbol-only IDs (e.g. `ETH`) that auto-resolve when unique
 *
 * When `chains` is provided, symbol-only resolution is limited to routes
 * that span all provided chains.
 */
export async function getWarpCoreConfigOrExit(
  args: WarpCoreConfigArgs,
): Promise<WarpCoreConfig> {
  return (await resolveWarpCoreConfig(args)).warpCoreConfig;
}

export async function resolveWarpCoreConfig({
  context,
  warpRouteId,
  chains,
}: WarpCoreConfigArgs) {
  // A direct lookup already checks that a full ID exists.
  const resolvedWarpRouteId = warpRouteId?.includes('/')
    ? warpRouteId
    : await resolveWarpRouteId({ context, warpRouteId, chains });
  const warpCoreConfig = await requireWarpRoute(context, resolvedWarpRouteId);
  return { resolvedWarpRouteId, warpCoreConfig };
}

async function requireWarpRoute(context: CommandContext, warpRouteId: string) {
  const config = await context.registry.getWarpRoute(warpRouteId);
  assert(config, `No warp route found with ID "${warpRouteId}"`);
  return config;
}

/**
 * Selects the warp token entry for a chain, returning the first match.
 *
 * A chain may appear more than once in `tokens` (e.g. cross-collateral
 * routes). The warp ALT `create` and `check` commands must agree on which
 * entry they operate on, otherwise `create` freezes the ALT set for one token
 * while `check` validates a different one.
 */
export function findWarpTokenForChain<T extends { chainName: ChainName }>(
  warpCoreConfig: { tokens: readonly T[] },
  chainName: ChainName,
): T | undefined {
  return warpCoreConfig.tokens.find((t) => t.chainName === chainName);
}

/**
 * Resolves user input into a concrete warp route ID.
 *
 * Behavior:
 * - Full route ID input (`SYMBOL/route`) is validated and returned as-is.
 * - Symbol-only input (`SYMBOL`) resolves to matching IDs and prompts when
 *   ambiguous (unless `skipConfirmation` is set).
 * - Optional `chains` filtering narrows symbol matches to routes that span all
 *   specified chains.
 */
export async function resolveWarpRouteId(args: {
  context: CommandContext;
  warpRouteId?: string;
  promptByDeploymentConfigs?: boolean;
  /** Filter routes to only those spanning all specified chains */
  chains?: string[];
  /** @deprecated use warpRouteId */
  symbol?: string;
  /** @deprecated use warpRouteId */
  warp?: string;
}): Promise<string> {
  const {
    context,
    warpRouteId,
    promptByDeploymentConfigs,
    chains,
    symbol: legacySymbol,
    warp: legacyWarp,
  } = args;
  assert(
    !(legacySymbol || legacyWarp),
    'Legacy "symbol"/"warp" params are not supported. Use "warpRouteId".',
  );

  if (warpRouteId?.includes('/') && !promptByDeploymentConfigs) {
    await requireWarpRoute(context, warpRouteId);
    return warpRouteId;
  }

  const deployments = (await context.registry.listRegistryContent())
    .deployments;
  const source = promptByDeploymentConfigs
    ? deployments.warpDeployConfig
    : deployments.warpRoutes;

  if (warpRouteId) {
    if (warpRouteId.includes('/')) {
      assert(
        Object.hasOwn(source, warpRouteId),
        `No warp route found with ID "${warpRouteId}"`,
      );
      return warpRouteId;
    }

    const symbol = warpRouteId.toUpperCase();
    const { ids: symbolMatchedIds } = filterWarpRoutesIds(source, { symbol });
    let matchingIds = symbolMatchedIds;

    if (chains && chains.length > 0) {
      const warpConfigs = await context.registry.getWarpRoutes({ symbol });
      const filtered = filterWarpCoreConfigMapByChains(warpConfigs, chains);
      const chainFilteredIds = new Set(Object.keys(filtered));
      matchingIds = matchingIds.filter((id) => chainFilteredIds.has(id));
    }

    if (matchingIds.length === 0) {
      if (chains && chains.length > 0) {
        throw new Error(
          `No warp route found for symbol "${symbol}" spanning chains: ${chains.join(', ')}. ` +
            `Try without --chains to see all available routes for this symbol.`,
        );
      }
      const availableExamples = Object.keys(source).slice(0, 3).join(', ');
      throw new Error(
        `No warp route found for symbol "${symbol}". ` +
          `Provide a full route ID (for example "${symbol}/<chain-or-chain-pair>").` +
          (availableExamples.length > 0
            ? ` Available route IDs include: ${availableExamples}.`
            : ''),
      );
    }

    if (matchingIds.length === 1) {
      return matchingIds[0];
    }

    if (context.skipConfirmation) {
      throw new Error(
        `Multiple warp routes found for symbol "${symbol}". ` +
          `Specify full route ID:\n${matchingIds.map((id) => `  - ${id}`).join('\n')}`,
      );
    }

    return search<string>({
      message: `Multiple routes found for "${symbol}". Select one:`,
      source: (term) =>
        matchingIds.filter((id) =>
          id.toLowerCase().includes(term?.toLowerCase() || ''),
        ),
      pageSize: 20,
    });
  }

  assert(
    !context.skipConfirmation,
    'Warp route ID is required (use --warp-route-id)',
  );

  let routeIds: string[];

  if (chains && chains.length > 0) {
    const warpConfigs = await context.registry.getWarpRoutes();
    const filtered = filterWarpCoreConfigMapByChains(warpConfigs, chains);
    const sourceIds = new Set(Object.keys(source));
    routeIds = Object.keys(filtered).filter((id) => sourceIds.has(id));
  } else {
    const result = filterWarpRoutesIds(source);
    routeIds = result.ids;
  }

  assert(routeIds.length !== 0, 'No warp routes found in registry');

  if (routeIds.length === 1) {
    return routeIds[0];
  }

  return search<string>({
    message: 'Select a warp route:',
    source: (term) =>
      routeIds.filter((id) =>
        id.toLowerCase().includes(term?.toLowerCase() || ''),
      ),
    pageSize: 20,
  });
}

export async function getWarpConfigs(args: WarpCoreConfigArgs): Promise<{
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired;
  warpCoreConfig: WarpCoreConfig;
  resolvedWarpRouteId: string;
}> {
  const configs = await getWarpConfigsForCheck(args);
  const { warpDeployConfig } = configs;
  assert(warpDeployConfig, 'No warp route deploy config found!');
  return { ...configs, warpDeployConfig };
}

// CROSS routes can be checked without their own deployment config.
export async function getWarpConfigsForCheck(args: WarpCoreConfigArgs) {
  const { resolvedWarpRouteId, warpCoreConfig: rawConfig } =
    await resolveWarpCoreConfig(args);
  const warpCoreConfig = WarpCoreConfigSchema.parse(rawConfig);
  const config =
    await args.context.registry.getWarpDeployConfig(resolvedWarpRouteId);
  const warpDeployConfig =
    config == null
      ? undefined
      : await readWarpRouteDeployConfig({ context: args.context, config });

  return { warpDeployConfig, warpCoreConfig, resolvedWarpRouteId };
}

export async function getWarpRouteDeployConfig({
  context,
  warpRouteId,
}: {
  context: CommandContext;
  warpRouteId?: string;
}): Promise<{
  config: WarpRouteDeployConfigMailboxRequired;
  resolvedWarpRouteId: string;
}> {
  const resolvedWarpRouteId = await resolveWarpRouteId({
    warpRouteId,
    context,
    promptByDeploymentConfigs: true,
  });

  const config = await readWarpRouteDeployConfig({
    context,
    warpRouteId: resolvedWarpRouteId,
  });

  return { config, resolvedWarpRouteId };
}

export function filterWarpConfigsToMatchingChains(
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired,
  warpCoreConfig: WarpCoreConfig,
): {
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired;
  warpCoreConfig: WarpCoreConfig;
} {
  const deployConfigChains = Object.keys(warpDeployConfig);
  const coreConfigChains = warpCoreConfig.tokens.map(
    (t: { chainName: string }) => t.chainName,
  );

  const deploySet = new Set(deployConfigChains);
  const coreSet = new Set(coreConfigChains);

  if (!setEquality(deploySet, coreSet)) {
    logRed(
      'Warning: Chain mismatch between warp core config and warp deploy config:',
    );
    logRed('──────────────────────');
    logRed('Deploy config chains:');
    deployConfigChains.forEach((chain: string) => logRed(`  - ${chain}`));
    logRed('Core config chains:');
    coreConfigChains.forEach((chain: string) => logRed(`  - ${chain}`));

    const matchingChains = intersection(deploySet, coreSet);
    if (matchingChains.size === 0) {
      logRed('Error: No matching chains found between configs');
      process.exit(1);
    }

    logRed(
      `Continuing with check for matching chains: ${Array.from(
        matchingChains,
      ).join(', ')}\n`,
    );

    const filteredWarpDeployConfig = objFilter(
      warpDeployConfig,
      (chain, _config): _config is (typeof warpDeployConfig)[string] =>
        matchingChains.has(chain),
    );
    const filteredWarpCoreConfig = {
      ...warpCoreConfig,
      tokens: warpCoreConfig.tokens.filter((token: { chainName: string }) =>
        matchingChains.has(token.chainName),
      ),
    };

    return {
      warpDeployConfig: filteredWarpDeployConfig,
      warpCoreConfig: filteredWarpCoreConfig,
    };
  }

  return { warpDeployConfig, warpCoreConfig };
}
