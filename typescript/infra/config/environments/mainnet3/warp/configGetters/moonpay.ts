import {
  ChainMap,
  ChainName,
  DEFAULT_ROUTER_KEY,
  HookConfig,
  HookType,
  IsmConfig,
  IsmType,
  TokenFeeConfigInput,
  TokenFeeType,
} from '@hyperlane-xyz/sdk';
import { addressToBytes32, assert, pick } from '@hyperlane-xyz/utils';

import { getDomainId, getRegistry } from '../../../../registry.js';
import fastpathIsmAddresses from '../../fastpath/isms.json' with { type: 'json' };
import { WarpRouteIds } from '../warpIds.js';
import { getCrossCollateralTargetRoutersByChain } from './utils.js';

export const MOONPAY_ROUTE_CHAINS = [
  'solanamainnet',
  'arbitrum',
  'arc',
  'base',
  'bsc',
  'citrea',
  'ethereum',
  'katana',
  'polygon',
  'robinhood',
] as const satisfies readonly ChainName[];

type MoonpayChain = (typeof MOONPAY_ROUTE_CHAINS)[number];
const CCTP_CHAINS = ['arbitrum', 'arc', 'base', 'ethereum', 'polygon'];
// Deploying an ISM on another chain doesn't enable it for MoonPay.
const fastpathIsms: Partial<ChainMap<string>> = pick(fastpathIsmAddresses, [
  'arbitrum',
  'base',
  'bsc',
  'citrea',
  'ethereum',
  'katana',
  'polygon',
]);

// TEMPORARY: solanamainnet default ISM (3/4) lost quorum on 2026-12-25 with
// Mitosis and Eclipse validators stalled. Route-level 2/2 of the remaining live
// validators (AW + DSRV) until the default solanamainnet set is rotated.
export const SOLANA_ORIGIN_ISM: IsmConfig = {
  type: IsmType.MESSAGE_ID_MULTISIG,
  validators: [
    '0xa5962efa3ec138bf7ca8f7fde86b7ee32e24bf03', // Abacus Works
    '0xd90ea26ff731d967c5ea660851f7d63cb04ab820', // DSRV
  ],
  threshold: 2,
};

function buildDefaultIsm(owner: string): IsmConfig {
  return { type: IsmType.FALLBACK_ROUTING, domains: {}, owner };
}

export function getMoonpayRouting() {
  const route = getRegistry().getWarpRoute(WarpRouteIds.MainnetCCTPV2Fast);
  assert(route, 'Mainnet CCTP v2 fast route not found in registry');
  const cctp = new Map(
    CCTP_CHAINS.map((chain) => {
      const token = route.tokens.find(({ chainName }) => chainName === chain);
      assert(token?.addressOrDenom, `Missing fast route address for ${chain}`);
      return [chain, token.addressOrDenom] as const;
    }),
  );

  function buildRemoteIsm(
    local: MoonpayChain,
    remote: MoonpayChain,
    owner: string,
  ): IsmConfig {
    if (remote === 'solanamainnet') return SOLANA_ORIGIN_ISM;

    const fastRoute = cctp.get(local);
    if (fastRoute && cctp.has(remote)) return fastRoute;

    const fastpath = fastpathIsms[local];
    if (fastpath && fastpathIsms[remote]) return fastpath;

    return buildDefaultIsm(owner);
  }

  function buildInterchainSecurityModule(
    local: MoonpayChain,
    owner: string,
  ): IsmConfig {
    return {
      type: IsmType.AGGREGATION,
      threshold: 1,
      modules: [
        {
          type: IsmType.ROUTING,
          owner,
          domains: Object.fromEntries(
            MOONPAY_ROUTE_CHAINS.filter((remote) => remote !== local).map(
              (remote) => [remote, buildRemoteIsm(local, remote, owner)],
            ),
          ),
        },
        buildDefaultIsm(owner),
      ],
    };
  }

  function buildHook(local: MoonpayChain, owner: string): HookConfig {
    const fastRoute = cctp.get(local);
    return {
      type: HookType.FALLBACK_ROUTING,
      owner,
      domains: fastRoute
        ? Object.fromEntries(
            CCTP_CHAINS.filter((remote) => remote !== local).map((remote) => [
              remote,
              {
                type: HookType.AGGREGATION,
                hooks: [{ type: HookType.MAILBOX_DEFAULT }, fastRoute],
              } satisfies HookConfig,
            ]),
          )
        : {},
      fallback: { type: HookType.MAILBOX_DEFAULT },
    };
  }

  return { buildHook, buildInterchainSecurityModule };
}

export function getMoonpayUsdgRouter(): string | undefined {
  const route = getRegistry().getWarpRoute(WarpRouteIds.USDGRobinhoodMoonpay);
  // First deploy has no USDG address yet. Register it before applying the connections.
  if (!route) return undefined;
  assert(route.tokens.length === 1, 'USDG/moonpay must have exactly one leg');
  const token = route.tokens[0];
  assert(
    token.chainName === 'robinhood' && token.addressOrDenom,
    'Missing USDG Robinhood router',
  );
  return addressToBytes32(token.addressOrDenom);
}

export function getMoonpayCrossCollateralRouters(
  routeIds: readonly WarpRouteIds[],
  includeUsdg = true,
): Record<string, string[]> {
  const targets = getCrossCollateralTargetRoutersByChain(routeIds);
  const usdgRouter = includeUsdg ? getMoonpayUsdgRouter() : undefined;
  if (usdgRouter) targets.robinhood = [usdgRouter];
  return Object.fromEntries(
    Object.entries(targets)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([chain, routers]) => [
        String(getDomainId(chain)),
        [...routers].sort(),
      ]),
  );
}

export function getMoonpayTargetRouters(): ChainMap<string[]> {
  const targets = getCrossCollateralTargetRoutersByChain([
    WarpRouteIds.USDCCitreaMoonpay,
    WarpRouteIds.USDTCitreaMoonpay,
  ]);
  const router = getMoonpayUsdgRouter();
  if (router) targets.robinhood = [router];
  return targets;
}

export const MOONPAY_DEFAULT_FEE_BPS = 3;

export function buildCrossCollateralRoutingFee(
  owner: string,
  destinations: readonly ChainName[],
): TokenFeeConfigInput {
  const targets = getMoonpayTargetRouters();
  // TODO: set arc router-specific fees in the next MoonPay route update and
  // remove this exception. They were not set on-chain because the arc legs
  // were deployed after the fee contracts; the default fee router covers arc.
  delete targets.arc;
  const offchainFee = (): TokenFeeConfigInput => ({
    type: TokenFeeType.OffchainQuotedLinearFee,
    owner,
    bps: MOONPAY_DEFAULT_FEE_BPS,
    quoteSigners: [
      '0xEd1829805De615eEFC7303766D395Ea0a1B2b04d',
      '0x6bb7818bbE8d88094Cf3620e58BC6BbEd542B867',
    ],
  });
  return {
    type: TokenFeeType.CrossCollateralRoutingFee,
    owner,
    feeContracts: Object.fromEntries(
      destinations.map((dest) => [
        dest,
        {
          ...Object.fromEntries(
            (targets[dest] ?? []).map((router) => [router, offchainFee()]),
          ),
          [DEFAULT_ROUTER_KEY]: offchainFee(),
        },
      ]),
    ),
  };
}
