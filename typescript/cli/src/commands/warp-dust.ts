import { type CommandModuleWithWriteContext } from '../context/types.js';
import { runWarpRouteDuster } from '../duster/warp.js';
import { logCommandHeader } from '../logger.js';

import {
  DEFAULT_LOCAL_REGISTRY,
  stringArrayOptionConfig,
  warpRouteIdCommandOption,
} from './options.js';

const DEFAULT_DUSTER_CACHE = `${DEFAULT_LOCAL_REGISTRY}/warp-duster-cache.json`;

export const dustCommand: CommandModuleWithWriteContext<{
  warpRouteId?: string;
  chains?: string[];
  dustAmount: string;
  maxBalance: string;
  topUp: boolean;
  minTransferAmount: string;
  lookbackBlocks: number;
  confirmations: number;
  maxBlockRange: number;
  interval: number;
  cooldownSec: number;
  maxDustsPerRecipient: number;
  includeNativeRoutes: boolean;
  config?: string;
  cache?: string;
  dryRun: boolean;
  once: boolean;
}> = {
  command: 'dust',
  describe:
    'Observe inbound warp route transfers and send native gas dust to recipients without gas',
  builder: {
    'warp-route-id': warpRouteIdCommandOption,
    chains: stringArrayOptionConfig({
      description: 'Specific warp route destination chains to monitor',
      demandOption: false,
    }),
    'dust-amount': {
      type: 'string',
      description: 'Native gas token amount to send (e.g. "0.001")',
      default: '0.001',
    },
    'max-balance': {
      type: 'string',
      description:
        'Maximum native balance a recipient can hold to still receive dust (default: "0")',
      default: '0',
    },
    'top-up': {
      type: 'boolean',
      description:
        'Top recipient balance up to --dust-amount instead of sending full amount',
      default: false,
    },
    'min-transfer-amount': {
      type: 'string',
      description: 'Minimum received warp transfer amount (base units)',
      default: '1',
    },
    'lookback-blocks': {
      type: 'number',
      description: 'Initial block lookback when no cache cursor exists',
      default: 100,
    },
    confirmations: {
      type: 'number',
      description: 'Required block confirmations before dusting',
      default: 1,
    },
    'max-block-range': {
      type: 'number',
      description: 'Maximum block span per eth_getLogs query',
      default: 2000,
    },
    interval: {
      type: 'number',
      description: 'Polling interval in milliseconds',
      default: 15000,
    },
    'cooldown-sec': {
      type: 'number',
      description: 'Per-recipient cooldown in seconds',
      default: 3600,
    },
    'max-dusts-per-recipient': {
      type: 'number',
      description: 'Maximum lifetime dust payouts per recipient per chain',
      default: 3,
    },
    'include-native-routes': {
      type: 'boolean',
      description: 'Also monitor EvmHypNative warp routes (skipped by default)',
      default: false,
    },
    config: {
      type: 'string',
      description: 'Optional YAML/JSON file with per-chain duster overrides',
    },
    cache: {
      type: 'string',
      description: 'Path to persistent duster cursor & recipient history JSON',
      default: DEFAULT_DUSTER_CACHE,
    },
    'dry-run': {
      type: 'boolean',
      description: 'Log eligible recipients without broadcasting transactions',
      default: false,
    },
    once: {
      type: 'boolean',
      description: 'Run a single scan pass and exit',
      default: false,
    },
  },
  handler: async (argv) => {
    logCommandHeader('Hyperlane Warp Recipient Gas Duster');
    await runWarpRouteDuster({
      context: argv.context,
      warpRouteId: argv.warpRouteId,
      chains: argv.chains,
      dustAmount: argv.dustAmount,
      maxBalance: argv.maxBalance,
      topUp: argv.topUp,
      minTransferAmount: argv.minTransferAmount,
      lookbackBlocks: argv.lookbackBlocks,
      confirmations: argv.confirmations,
      maxBlockRange: argv.maxBlockRange,
      intervalMs: argv.interval,
      cooldownSec: argv.cooldownSec,
      maxDustsPerRecipient: argv.maxDustsPerRecipient,
      includeNativeRoutes: argv.includeNativeRoutes,
      configPath: argv.config,
      cachePath: argv.cache,
      dryRun: argv.dryRun,
      once: argv.once,
    });
    process.exit(0);
  },
};
