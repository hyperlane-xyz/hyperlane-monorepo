import {
  ChainMap,
  HypTokenRouterConfig,
  IsmType,
  TokenType,
} from '@hyperlane-xyz/sdk';

import { RouterConfigWithoutOwner } from '../../../../../src/config/warp.js';
import { awIcas } from '../../governance/ica/aw.js';
import { WARP_FEES_TURNKEY_OWNER } from '../../governance/utils.js';
import { WarpRouteIds } from '../warpIds.js';
import {
  buildCrossCollateralRoutingFee,
  getMoonpayCrossCollateralRouters,
  MOONPAY_ROUTE_CHAINS,
  getMoonpayUsdgRouter,
  SOLANA_ORIGIN_ISM,
} from './moonpay.js';
import { REBALANCER } from './utils.js';

// Robinhood default ISM pausable module, kept on the solanamainnet override.
const ROBINHOOD_DEFAULT_PAUSABLE_ISM =
  '0x8790b451968AB10FF87Fd95c1B7A337C7cC0A8Cc';

export async function getUSDGRobinhoodMoonpayWarpConfig(
  routerConfig: ChainMap<RouterConfigWithoutOwner>,
): Promise<ChainMap<HypTokenRouterConfig>> {
  return {
    robinhood: {
      type: TokenType.crossCollateral,
      token: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
      mailbox: routerConfig.robinhood.mailbox,
      owner: awIcas.robinhood,
      allowedRebalancers: [REBALANCER],
      // TEMPORARY: see SOLANA_ORIGIN_ISM. Other origins fall back to the
      // mailbox default ISM.
      interchainSecurityModule: {
        type: IsmType.FALLBACK_ROUTING,
        owner: awIcas.robinhood,
        domains: {
          solanamainnet: {
            type: IsmType.AGGREGATION,
            threshold: 2,
            modules: [SOLANA_ORIGIN_ISM, ROBINHOOD_DEFAULT_PAUSABLE_ISM],
          },
        },
      },
      tokenFee: buildCrossCollateralRoutingFee(
        WARP_FEES_TURNKEY_OWNER,
        MOONPAY_ROUTE_CHAINS.filter((chain) => chain !== 'robinhood'),
      ),
      crossCollateralRouters: getMoonpayUsdgRouter()
        ? getMoonpayCrossCollateralRouters(
            [WarpRouteIds.USDCCitreaMoonpay, WarpRouteIds.USDTCitreaMoonpay],
            false,
          )
        : {},
    },
  };
}
