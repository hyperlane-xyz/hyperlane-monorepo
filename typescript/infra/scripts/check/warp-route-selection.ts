import type { IRegistry } from '@hyperlane-xyz/registry';
import type { ChainMap } from '@hyperlane-xyz/sdk';

import { WarpRouteIds } from '../../config/environments/mainnet3/warp/warpIds.js';

const ROUTE_SEGMENT_SEPARATOR_REGEX = /[-/]/;

export const ROUTES_TO_SKIP = new Set([
  'EDGEN/bsc-edgenchain-ethereum',
  'INJ/inevm-injective',
  'USDC/ethereum-inevm',
  'USDT/ethereum-inevm',
  'WBTC/ethereum-form',
  'WSTETH/ethereum-form',
  'USDT/ethereum-form',
  'USDC/ethereum-form',
  'AIXBT/base-form',
  'FORM/ethereum-form',
  'GAME/base-form',
  // On-chain router set diverges from the registry config (misconfigured
  // enrollment); excluded from checking until the route is reconciled.
  'SMOL/arbitrum-abstract-ethereum-solanamainnet-base',
  // Skip until Paradex executes hyperevm upgrade on their side
  WarpRouteIds.ParadexUSDC,
  // Explicitly skipped as well as covered by the symbol suffix rule.
  WarpRouteIds.EclipseUSDCSTAGE,
  // Standard xERC20 routes: registry config omits warpRouteLimits, so the
  // post-#9329 reader flags a false ConfigMismatch on the real on-chain
  // limits. Excluded until ENG-4414 lands (backfill limits or ignore missing).
  WarpRouteIds.BaseEthereumREZ,
  // Retired route on the old `nesa` chain (domain 41443). The `nesa` RPC now
  // serves nesachain (chainId 41444), so the legacy router has no code there and
  // the read fails with "chain unknown". The route stays in the registry only
  // so the relayer blacklist can match its routers and avoid delivering
  // messages that originated from it (registry#1696), not to be checked.
  WarpRouteIds.NesaLegacyNES,
  // Route on sei, a chain scheduled for deprecation on 2026-09-30 whose
  // Elixir fastUSD route is dormant (last message 2026-06-03). Reading it fails
  // for two reasons that would both need fixing to re-enable it:
  // - The sei registry explorer (Seitrace) is down and is marked as an Etherscan
  //   explorer, so the SDK sends its API key to the Etherscan V2 API, which
  //   rejects it. Etherscan V2 itself serves sei (chain id 1329).
  // - The xERC20 token never emits BridgeLimitsSet/ConfigurationChanged (its
  //   limits are unlimited), so the explorer answers with no bridges, the SDK
  //   treats that as an explorer failure and re-reads over the RPC, and every
  //   sei RPC prunes the 2024 history that read needs.
  WarpRouteIds.EthereumSeiFastUSD,
]);

// Name segments that mark a warp route as a non-production (staging/test)
// deployment. Matched against the `-`/`/`-delimited segments of the route
// name so `USDC/moonpay-staging` is skipped but names like `attestation` are
// not. These routes are excluded from check-warp-deploy so they don't produce
// violations on mainnet.
const STAGING_ROUTE_MARKERS = ['staging', 'test'];

// Token-symbol suffixes that mark a route as staging, e.g. `USDCSTAGE`,
// `HYPERSTAGE`, `REZSTAGING`. The staging marker is fused onto the symbol
// (before the first `/`) rather than living in its own chain segment, so it is
// not caught by STAGING_ROUTE_MARKERS above.
const STAGING_SYMBOL_SUFFIXES = ['stage', 'staging'];

function isStagingOrTestRoute(warpRouteId: string): boolean {
  const [symbol = '', ...rest] = warpRouteId.split('/');
  const lowerSymbol = symbol.toLowerCase();
  if (STAGING_SYMBOL_SUFFIXES.some((suffix) => lowerSymbol.endsWith(suffix))) {
    return true;
  }
  const segments = rest
    .join('/')
    .toLowerCase()
    .split(ROUTE_SEGMENT_SEPARATOR_REGEX);
  return segments.some((segment) => STAGING_ROUTE_MARKERS.includes(segment));
}

export async function getWarpIdsToCheck({
  environment,
  supportedChains,
  registry,
  registryWarpDeployConfigMap,
}: {
  environment: string;
  supportedChains: ReadonlySet<string>;
  registry: Pick<IRegistry, 'getMetadata'>;
  registryWarpDeployConfigMap: Record<string, ChainMap<unknown>>;
}) {
  // MergedRegistry.getChainMetadata merges the whole map on every call.
  const metadata = await registry.getMetadata();
  const routesWithUnsupportedChains: string[] = [];
  const warpIdsToCheck: string[] = [];

  for (const [id, config] of Object.entries(registryWarpDeployConfigMap)) {
    if (ROUTES_TO_SKIP.has(id) || isStagingOrTestRoute(id)) continue;
    const chains = Object.keys(config);
    const isTestnet = chains.some((chain) => metadata[chain]?.isTestnet);
    const shouldCheck =
      (environment === 'mainnet3' && !isTestnet) ||
      (environment === 'testnet4' && isTestnet);
    if (!shouldCheck) continue;

    const unsupported = chains.filter((chain) => !supportedChains.has(chain));
    if (unsupported.length > 0) {
      routesWithUnsupportedChains.push(`${id} (${unsupported.join(', ')})`);
    } else {
      warpIdsToCheck.push(id);
    }
  }
  return { routesWithUnsupportedChains, warpIdsToCheck };
}
