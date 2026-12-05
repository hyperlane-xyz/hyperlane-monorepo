import util from 'util';
import { stringify as yamlStringify } from 'yaml';
import { type CommandModule } from 'yargs';

import { RebalancerConfig, RebalancerService } from '@hyperlane-xyz/rebalancer';
import { checkWarpRouteDeployConfig } from '@hyperlane-xyz/sdk';
import {
  assert,
  difference,
  intersection,
  isEVMLike,
  rootLogger,
} from '@hyperlane-xyz/utils';

import {
  checkCrossCollateralWarpRoute,
  runWarpIcaOwnerCheck,
  runWarpRouteCheck,
} from '../check/warp.js';
import { createWarpRouteDeployConfig } from '../config/warp.js';
import {
  type CommandContext,
  type CommandModuleWithContext,
  type CommandModuleWithWarpApplyContext,
  type CommandModuleWithWarpDeployContext,
  type CommandModuleWithWriteContext,
} from '../context/types.js';
import {
  runWarpRouteApply,
  runWarpRouteCombine,
  runWarpRouteDeploy,
} from '../deploy/warp.js';
import { runWarpRouteDuster } from '../duster/runner.js';
import { runWarpRouteBalances } from '../balances/warp.js';
import { runWarpRouteFees } from '../fees/warp.js';
import {
  type ForkConfigByChain,
  ForkConfigByChainSchema,
  runForkCommand,
} from '../fork/fork.js';
import {
  errorRed,
  log,
  logBlue,
  logCommandHeader,
  logGreen,
} from '../logger.js';
import { runWarpRouteRead } from '../read/warp.js';
import { sendTestTransfer } from '../send/transfer.js';
import { ExtendedChainSubmissionStrategySchema } from '../submitters/types.js';
import {
  indentYamlOrJson,
  readYamlOrJson,
  removeTrailingSlash,
  writeYamlOrJson,
} from '../utils/files.js';
import { getOrderedWarpSendChains } from '../utils/warp-send.js';
import {
  filterWarpConfigsToMatchingChains,
  getWarpConfigs,
  getWarpCoreConfigOrExit,
} from '../utils/warp.js';
import { runVerifyWarpRoute } from '../verify/warp.js';

import {
  addressCommandOption,
  chainCommandOption,
  forkCommandOptions,
  outputFileCommandOption,
  strategyCommandOption,
  stringArrayOptionConfig,
  warpRouteIdCommandOption,
} from './options.js';
import { type MessageOptionsArgTypes, messageSendOptions } from './send.js';
import { altCommand } from './warp-alt.js';
import { quoteCommand } from './warp-quote.js';

/**
 * Parent command
 */
export const warpCommand: CommandModule = {
  command: 'warp',
  describe: 'Manage Hyperlane warp routes',
  builder: (yargs) =>
    yargs
      .command(altCommand)
      .command(apply)
      .command(balances)
      .command(check)
      .command(combine)
      .command(deploy)
      .command(duster)
      .command(fork)
      .command(getFees)
      .command(init)
      .command(quoteCommand)
      .command(read)
      .command(rebalancer)
      .command(send)
      .command(verify)
      .version(false)
      .demandCommand(),

  handler: () => log('Command required'),
};

const WARP_ROUTE_OPTIONS = {
  'warp-route-id': warpRouteIdCommandOption,
} as const;

type WarpRouteOptions = {
  warpRouteId?: string;
};

async function getWarpConfigsFromContextOrRegistry({
  context,
  warpRouteId,
}: {
  context: CommandContext;
  warpRouteId?: string;
}) {
  if (context.warpCoreConfig && context.warpDeployConfig) {
    return {
      warpCoreConfig: context.warpCoreConfig,
      warpDeployConfig: context.warpDeployConfig,
      resolvedWarpRouteId: context.resolvedWarpRouteId ?? warpRouteId,
    };
  }

  // If cache is partial, refresh both configs together to avoid mixing stale+fresh routes.
  const requestedWarpRouteId = context.resolvedWarpRouteId ?? warpRouteId;
  const fetchedConfigs = await getWarpConfigs({
    context,
    warpRouteId: requestedWarpRouteId,
  });
  const resolvedWarpRouteId =
    fetchedConfigs.resolvedWarpRouteId ?? requestedWarpRouteId;
  const { warpCoreConfig, warpDeployConfig } = fetchedConfigs;
  context.warpCoreConfig = warpCoreConfig;
  context.warpDeployConfig = warpDeployConfig;
  context.resolvedWarpRouteId = resolvedWarpRouteId;

  return {
    warpCoreConfig,
    warpDeployConfig,
    resolvedWarpRouteId,
  };
}

const balances: CommandModuleWithContext<
  WarpRouteOptions & {
    chains?: string[];
    out?: string;
    address?: string;
    raw?: boolean;
  }
> = {
  command: 'balances',
  describe: 'Display token balances for each leg of a warp route',
  builder: {
    ...WARP_ROUTE_OPTIONS,
    chains: stringArrayOptionConfig({
      description: 'Filter to specific chains',
      demandOption: false,
    }),
    out: outputFileCommandOption(
      undefined,
      false,
      'Output file path (JSON or YAML)',
    ),
    address: addressCommandOption(
      "User address to check balances for. When provided, shows the user's token balance on each chain instead of collateral/supply.",
    ),
    raw: {
      type: 'boolean' as const,
      description: 'Show balances in base units (without decimal formatting)',
      default: false,
    },
  },
  handler: async ({ context, warpRouteId, chains, out, address, raw }) => {
    logCommandHeader('Hyperlane Warp Balances');
    await runWarpRouteBalances({
      context,
      warpRouteId,
      chains,
      out,
      address,
      raw,
    });
    process.exit(0);
  },
};

export const apply: CommandModuleWithWarpApplyContext<
  WarpRouteOptions & {
    strategy?: string;
    receiptsDir: string;
    relay?: boolean;
  }
> = {
  command: 'apply',
  describe: 'Update Warp Route contracts',
  builder: {
    ...WARP_ROUTE_OPTIONS,
    strategy: { ...strategyCommandOption, demandOption: false },
    'receipts-dir': {
      type: 'string',
      description: 'The directory to output transaction receipts.',
      default: './generated/transactions',
      coerce: (dir) => removeTrailingSlash(dir),
    },
    relay: {
      type: 'boolean',
      description:
        'Handle self-relay of ICA transactions when using a JSON RPC submitter',
      default: false,
    },
  },
  handler: async ({
    context,
    strategy: strategyUrl,
    receiptsDir,
    relay,
    warpRouteId,
  }) => {
    logCommandHeader('Hyperlane Warp Apply');

    if (strategyUrl)
      ExtendedChainSubmissionStrategySchema.parse(readYamlOrJson(strategyUrl));

    await runWarpRouteApply({
      context,
      warpDeployConfig: context.warpDeployConfig,
      warpCoreConfig: context.warpCoreConfig,
      strategyUrl,
      receiptsDir,
      selfRelay: relay,
      warpRouteId: context.resolvedWarpRouteId ?? warpRouteId,
    });
    process.exit(0);
  },
};

export const deploy: CommandModuleWithWarpDeployContext<WarpRouteOptions> = {
  command: 'deploy',
  describe: 'Deploy Warp Route contracts',
  builder: WARP_ROUTE_OPTIONS,
  handler: async ({ context, warpRouteId }) => {
    logCommandHeader(`Hyperlane Warp Route Deployment`);

    await runWarpRouteDeploy({
      context,
      warpDeployConfig: context.warpDeployConfig,
      warpRouteId: context.resolvedWarpRouteId ?? warpRouteId,
    });

    process.exit(0);
  },
};

const combine: CommandModuleWithWriteContext<{
  routes: string;
  'output-warp-route-id': string;
}> = {
  command: 'combine',
  describe:
    'Combine multiple CrossCollateralRouter warp routes, updating deploy configs with cross-route crossCollateralRouters',
  builder: {
    routes: {
      type: 'string',
      description:
        'Comma-separated warp route IDs to combine (e.g., "USDC/eth-arb,USDT/eth-arb")',
      demandOption: true,
    },
    'output-warp-route-id': {
      type: 'string',
      description:
        'Warp route ID for the merged WarpCoreConfig (e.g., MULTI/stableswap)',
      demandOption: true,
    },
  },
  handler: async ({ context, routes, 'output-warp-route-id': outputId }) => {
    logCommandHeader('Hyperlane Warp Combine');

    const routeIds = routes
      .split(',')
      .map((r) => r.trim())
      .filter((r) => r.length > 0);
    assert(
      routeIds.length >= 2,
      'At least 2 route IDs are required to combine',
    );
    assert(
      outputId.trim().length > 0,
      'Output warp route ID must be non-empty',
    );
    await runWarpRouteCombine({
      context,
      routeIds,
      outputWarpRouteId: outputId,
    });
    process.exit(0);
  },
};

export const init: CommandModuleWithContext<{
  advanced: boolean;
  out: string;
}> = {
  command: 'init',
  describe: 'Create a warp route configuration.',
  builder: {
    advanced: {
      type: 'boolean',
      describe: 'Create an advanced ISM',
      default: false,
    },
    out: outputFileCommandOption(),
  },
  handler: async ({ context, advanced, out }) => {
    logCommandHeader('Hyperlane Warp Configure');

    await createWarpRouteDeployConfig({
      context,
      outPath: out,
      advanced,
    });
    process.exit(0);
  },
};

export const read: CommandModuleWithContext<
  WarpRouteOptions & {
    chain?: string;
    address?: string;
    out?: string;
  }
> = {
  command: 'read',
  describe: 'Derive the warp route config from onchain artifacts',
  builder: {
    ...WARP_ROUTE_OPTIONS,
    chain: {
      ...chainCommandOption,
      demandOption: false,
    },
    address: addressCommandOption(
      'Address of the router contract to read.',
      false,
    ),
    out: outputFileCommandOption(),
  },
  handler: async ({ context, chain, address, warpRouteId, out }) => {
    logCommandHeader('Hyperlane Warp Reader');

    const config = await runWarpRouteRead({
      context,
      chain,
      address,
      warpRouteId,
    });

    if (out) {
      writeYamlOrJson(out, config, 'yaml');
      logGreen(`✅ Warp route config written successfully to ${out}:\n`);
    } else {
      logGreen(`✅ Warp route config read successfully:\n`);
    }
    log(indentYamlOrJson(yamlStringify(config, null, 2), 4));
    process.exit(0);
  },
};

const getFees: CommandModuleWithContext<
  WarpRouteOptions & {
    amount?: string;
  }
> = {
  command: 'get-fees',
  describe: 'Show fees for each pairwise connection on a warp route',
  builder: {
    ...WARP_ROUTE_OPTIONS,
    amount: {
      type: 'string',
      description: 'Amount for fee quotes (human-readable, e.g., "1.5")',
      default: '1',
    },
  },
  handler: async ({ context, warpRouteId, amount }) => {
    logCommandHeader('Hyperlane Warp Route Fees');
    await runWarpRouteFees({
      context,
      warpRouteId,
      amount: amount!,
    });
    process.exit(0);
  },
};

const send: CommandModuleWithWriteContext<
  MessageOptionsArgTypes &
    WarpRouteOptions & {
      router?: string;
      amount: string;
      recipient?: string;
      chains?: string[];
      skipValidation?: boolean;
      predicateApiKey?: string;
      predicateApiUrl?: string;
      attestation?: string;
      sourceToken?: string;
      destinationToken?: string;
      feeQuotingUrl?: string;
      feeQuotingApiKey?: string;
    }
> = {
  command: 'send',
  describe: 'Send a test token transfer on a warp route',
  builder: {
    ...messageSendOptions,
    ...WARP_ROUTE_OPTIONS,
    amount: {
      type: 'string',
      description: 'Amount to send (in smallest unit)',
      default: 1,
    },
    recipient: {
      type: 'string',
      description:
        'Token recipient address. Required for non-EVM destinations. Defaults to destination signer for EVM destinations.',
    },
    chains: stringArrayOptionConfig({
      description: 'List of chains to send messages to',
      demandOption: false,
      conflicts: ['origin', 'destination'],
    }),
    'skip-validation': {
      type: 'boolean',
      description: 'Skip transfer validation (e.g., collateral checks)',
      default: false,
    },
    'predicate-api-key': {
      type: 'string',
      description: 'Predicate API key for fetching attestations automatically',
      default: process.env.PREDICATE_API_KEY,
      conflicts: 'attestation',
    },
    'predicate-api-url': {
      type: 'string',
      description:
        'Predicate API base URL (overrides default; useful for testing)',
      default: process.env.PREDICATE_API_URL,
      implies: 'predicate-api-key',
    },
    attestation: {
      type: 'string',
      description: 'Pre-obtained Predicate attestation (JSON string)',
    },
    'source-token': {
      type: 'string',
      description:
        'Source token router address (for CrossCollateralRouter routes)',
    },
    'destination-token': {
      type: 'string',
      description:
        'Destination token router address (for CrossCollateralRouter cross-stablecoin transfers)',
    },
    'fee-quoting-url': {
      type: 'string',
      description: 'Fee quoting service URL for offchain fee quotes',
      default: process.env.FEE_QUOTING_URL,
    },
    'fee-quoting-api-key': {
      type: 'string',
      description: 'API key for the fee quoting service',
      default: process.env.FEE_QUOTING_API_KEY,
    },
  },
  handler: async ({
    context,
    origin,
    destination,
    timeout,
    quick,
    relay,
    symbol: _symbol,
    warp: _warp,
    warpRouteId,
    amount,
    recipient,
    roundTrip,
    chains: chainsArg,
    skipValidation,
    predicateApiKey,
    predicateApiUrl,
    attestation,
    sourceToken,
    destinationToken,
    feeQuotingUrl,
    feeQuotingApiKey,
  }) => {
    const filterChains = [origin, destination, ...(chainsArg || [])]
      .filter((v): v is string => Boolean(v))
      .filter((v, i, a) => a.indexOf(v) === i);

    const warpCoreConfig =
      context.warpCoreConfig ??
      (await getWarpCoreConfigOrExit({
        warpRouteId,
        context,
        chains: filterChains.length > 0 ? filterChains : undefined,
      }));
    let chains = chainsArg?.length ? chainsArg : [];

    if (origin && destination) {
      chains.push(origin);
      chains.push(destination);
    }

    const supportedChains = new Set(
      warpCoreConfig.tokens.map((t) => t.chainName),
    );

    // Check if any of the chain selection through --chains or --origin & --destination are not in the warp core
    const unsupportedChains = difference(
      new Set([...(chainsArg || []), origin, destination].filter(Boolean)),
      supportedChains,
    );
    assert(
      unsupportedChains.size === 0,
      `Chain(s) ${[...unsupportedChains].join(', ')} are not part of the warp route.`,
    );

    // When origin & destination are explicitly provided, preserve duplicates
    // for same-chain transfers (e.g., origin=anvil2, destination=anvil2).
    // Only deduplicate when using --chains or auto-selecting from config.
    if (origin && destination) {
      chains = [origin, destination];
    } else {
      const orderedDefaultChains = getOrderedWarpSendChains(
        supportedChains,
        context.multiProvider,
      );

      chains =
        chains.length === 0
          ? orderedDefaultChains
          : [...intersection(new Set(chains), supportedChains)];
    }

    if (roundTrip) {
      // Round-trip requires all chains to be EVM-like since non-EVM chains
      // become intermediate origins in the reversed path.
      const nonEvmChains = chains.filter(
        (chain) => !isEVMLike(context.multiProvider.getProtocol(chain)),
      );
      assert(
        nonEvmChains.length === 0,
        `--round-trip is not supported with non-EVM chains (${nonEvmChains.join(', ')}). ` +
          `Non-EVM chains cannot be intermediate hop origins.`,
      );
      // Appends the reverse of the array, excluding the 1st (e.g. [1,2,3] becomes [1,2,3,2,1])
      const reversed = [...chains].reverse().slice(1, chains.length + 1);
      chains = [...chains, ...reversed];
    }

    logBlue(`🚀 Sending a message for chains: ${chains.join(' ➡️ ')}`);
    await sendTestTransfer({
      context,
      warpCoreConfig,
      chains,
      amount,
      recipient,
      timeoutSec: timeout,
      skipWaitForDelivery: quick,
      selfRelay: relay,
      skipValidation,
      predicateApiKey,
      predicateApiUrl,
      attestation,
      sourceToken,
      destinationToken,
      feeQuotingUrl,
      feeQuotingApiKey,
    });
    logGreen(
      `✅ Successfully sent messages for chains: ${chains.join(' ➡️ ')}`,
    );
    process.exit(0);
  },
};

export const check: CommandModuleWithContext<
  WarpRouteOptions & {
    ica?: boolean;
    origin?: string;
    originOwner?: string;
    chains?: string[];
  }
> = {
  command: 'check',
  describe:
    'Verifies that a warp route configuration matches the on chain configuration.',
  builder: {
    ...WARP_ROUTE_OPTIONS,
    ica: {
      type: 'boolean',
      description:
        'Check that destination chain owners match expected ICA addresses derived from origin chain owner',
      default: false,
    },
    origin: {
      type: 'string',
      description:
        'The origin chain to use for verification. Required when using --ica.',
      implies: 'ica',
    },
    originOwner: {
      type: 'string',
      description:
        'Override the origin owner address instead of reading from warp deploy config.',
      implies: 'origin',
    },
    chains: stringArrayOptionConfig({
      description:
        'List of chains to check. Defaults to all chains except origin when using --ica.',
      implies: 'ica',
    }),
  },
  handler: async ({
    context,
    warpRouteId,
    ica,
    origin,
    originOwner,
    chains,
  }) => {
    logCommandHeader('Hyperlane Warp Check');

    // CROSS route case: resolver set warpCoreConfig but not warpDeployConfig
    // (combined CROSS routes have no deploy config of their own)
    if (context.warpCoreConfig && !context.warpDeployConfig) {
      assert(
        !ica,
        'Cannot perform ICA owner check for combined CROSS routes (no deploy config)',
      );
      assert(
        context.resolvedWarpRouteId,
        'resolvedWarpRouteId must be set for CROSS routes',
      );
      const result = await checkCrossCollateralWarpRoute({
        context,
        warpCoreConfig: context.warpCoreConfig,
        warpRouteId: context.resolvedWarpRouteId,
      });
      await runWarpRouteCheck({ result });
      process.exit(0);
    }

    let { warpCoreConfig, warpDeployConfig } =
      await getWarpConfigsFromContextOrRegistry({
        context,
        warpRouteId,
      });

    // If --ica flag is set, run ICA owner check instead of the regular config check
    // Note: ICA check uses full warpDeployConfig (not filtered) to support pre-deployed chains
    if (ica) {
      assert(origin, '--origin is required when using --ica');

      await runWarpIcaOwnerCheck({
        context,
        warpDeployConfig,
        origin,
        originOwner,
        chains: chains?.length ? chains : undefined,
      });

      process.exit(0);
    }

    ({ warpCoreConfig, warpDeployConfig } = filterWarpConfigsToMatchingChains(
      warpDeployConfig,
      warpCoreConfig,
    ));

    const result = await checkWarpRouteDeployConfig({
      multiProvider: context.multiProvider,
      warpCoreConfig,
      warpDeployConfig,
    });

    await runWarpRouteCheck({
      result,
    });

    process.exit(0);
  },
};

export const rebalancer: CommandModuleWithWriteContext<{
  config: string;
  checkFrequency: number;
  withMetrics: boolean;
  monitorOnly: boolean;
  manual?: boolean;
  origin?: string;
  destination?: string;
  amount?: string;
}> = {
  command: 'rebalancer',
  describe: 'Run a warp route collateral rebalancer',
  builder: {
    config: {
      type: 'string',
      description:
        'The path to a rebalancer configuration file (.json or .yaml)',
      demandOption: true,
      alias: ['rebalancerConfigFile', 'rebalancerConfig', 'configFile'],
    },
    checkFrequency: {
      type: 'number',
      description: 'Frequency to check balances in ms (defaults: 30 seconds)',
      demandOption: false,
      default: 60000,
    },
    withMetrics: {
      type: 'boolean',
      description: 'Enable metrics (default: true)',
      demandOption: false,
      default: false,
    },
    monitorOnly: {
      type: 'boolean',
      description: 'Run in monitor only mode (default: false)',
      demandOption: false,
      default: false,
    },
    manual: {
      type: 'boolean',
      description:
        'Trigger a rebalancer manual run (default: false, requires --origin, --destination, --amount)',
      demandOption: false,
      implies: ['origin', 'destination', 'amount'],
    },
    origin: {
      type: 'string',
      description: 'The origin chain for manual rebalance',
      demandOption: false,
      implies: 'manual',
    },
    destination: {
      type: 'string',
      description: 'The destination chain for manual rebalance',
      demandOption: false,
      implies: 'manual',
    },
    amount: {
      type: 'string',
      description:
        'The amount to transfer from origin to destination on manual rebalance. Defined in token units (E.g 100 instead of 100000000 wei for USDC)',
      demandOption: false,
      implies: 'manual',
    },
  },
  handler: async (args) => {
    const {
      context,
      config: configPath,
      checkFrequency,
      withMetrics,
      monitorOnly,
      manual,
      origin,
      destination,
      amount,
    } = args;

    logCommandHeader('Hyperlane Warp Route Rebalancer');

    try {
      // Load rebalancer configuration
      const rebalancerConfig = RebalancerConfig.load(configPath);

      // Determine execution mode
      const mode = manual ? 'manual' : 'daemon';

      // Create rebalancer service
      const service = new RebalancerService(
        context.multiProvider,
        context.multiProtocolProvider,
        context.registry,
        rebalancerConfig,
        {
          mode,
          checkFrequency,
          withMetrics,
          monitorOnly,
          coingeckoApiKey: process.env.COINGECKO_API_KEY,
          logger: rootLogger.child({ module: 'rebalancer' }),
        },
      );

      // Execute based on mode
      if (manual) {
        if (!origin || !destination || !amount) {
          errorRed(
            'Origin, destination, and amount are required for manual rebalance',
          );
          process.exit(1);
        }

        await service.executeManual({
          origin,
          destination,
          amount,
        });

        logGreen('✅ Manual rebalance completed successfully');
      } else {
        // Start daemon mode
        await service.start();
      }
    } catch (e: any) {
      errorRed(`Rebalancer error: ${util.format(e)}`);
      process.exit(1);
    }
  },
};

export const duster: CommandModuleWithContext<
  WarpRouteOptions & {
    config?: string;
    chains?: string[];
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
> = {
  command: 'duster',
  aliases: ['dust'],
  describe:
    'Observe Warp Route transfers and fund zero- or low-gas recipients with native gas token dust',
  builder: {
    ...WARP_ROUTE_OPTIONS,
    config: {
      type: 'string',
      description: 'Path to a warp duster configuration file (.json or .yaml)',
      demandOption: false,
      alias: ['dusterConfig', 'configFile'],
    },
    chains: stringArrayOptionConfig({
      description: 'Filter destination EVM chains to observe and dust',
      alias: 'c',
      demandOption: false,
    }),
    origins: stringArrayOptionConfig({
      description:
        'Optional allowed origin chain names or domain IDs to filter incoming transfers',
      demandOption: false,
    }),
    'dust-amount': {
      type: 'string',
      description:
        'Amount of native gas token to send to eligible recipients (in human-readable native units, default: "0.0001")',
      demandOption: false,
    },
    'max-recipient-balance': {
      type: 'string',
      description:
        'Maximum native token balance (in human-readable native units) for a recipient to qualify for dusting (default: "0")',
      demandOption: false,
    },
    'min-transfer-amount': {
      type: 'string',
      description:
        'Minimum warped token transfer amount (in human-readable token units) required to trigger dusting',
      demandOption: false,
    },
    'min-funder-balance': {
      type: 'string',
      description:
        'Minimum native balance (in human-readable native units) to retain in the duster wallet',
      demandOption: false,
    },
    'lookback-blocks': {
      type: 'number',
      description:
        'Number of confirmed blocks before head to backfill on startup when no state cursor exists (default: 0)',
      demandOption: false,
    },
    'max-block-range': {
      type: 'number',
      description: 'Maximum block range per eth_getLogs query (default: 2000)',
      demandOption: false,
    },
    confirmations: {
      type: 'number',
      description:
        'Explicit confirmation block depth before processing events (defaults to chain reorgPeriod)',
      demandOption: false,
    },
    'poll-interval': {
      type: 'number',
      description: 'Polling interval in ms in daemon mode (default: 10000)',
      demandOption: false,
    },
    'cooldown-ms': {
      type: 'number',
      description:
        'Per-recipient cooldown window in ms before re-dusting (default: 86400000)',
      demandOption: false,
    },
    'max-dusts-per-cycle': {
      type: 'number',
      description:
        'Maximum dust transactions sent per chain per poll cycle (default: 50)',
      demandOption: false,
    },
    'state-file': {
      type: 'string',
      description:
        'Optional JSON file path to persist processed block cursors and dusted recipient timestamps',
      demandOption: false,
    },
    once: {
      type: 'boolean',
      description: 'Run a single scan-and-dust cycle and exit (default: false)',
      demandOption: false,
      default: false,
    },
    'dry-run': {
      type: 'boolean',
      description:
        'Observe transfers and log eligible recipients without sending transactions (default: false)',
      demandOption: false,
      default: false,
    },
  },
  handler: async (args) => {
    logCommandHeader('Hyperlane Warp Route Recipient Duster');
    try {
      const summary = await runWarpRouteDuster({
        context: args.context,
        warpRouteId: args.warpRouteId,
        configPath: args.config,
        chains: args.chains,
        origins: args.origins,
        dustAmount: args.dustAmount,
        maxRecipientBalance: args.maxRecipientBalance,
        minTransferAmount: args.minTransferAmount,
        minFunderBalance: args.minFunderBalance,
        lookbackBlocks: args.lookbackBlocks,
        maxBlockRange: args.maxBlockRange,
        confirmations: args.confirmations,
        pollInterval: args.pollInterval,
        cooldownMs: args.cooldownMs,
        maxDustsPerCycle: args.maxDustsPerCycle,
        stateFile: args.stateFile,
        once: args.once,
        dryRun: args.dryRun,
      });
      if (
        summary &&
        (summary.totalFailed > 0 || summary.totalCheckpointErrors > 0)
      ) {
        errorRed(
          `Warp duster cycle completed with ${summary.totalFailed} failed dust transfer(s) and ${summary.totalCheckpointErrors} checkpoint error(s)`,
        );
        process.exit(1);
      }
    } catch (e: unknown) {
      errorRed(`Warp duster error: ${util.format(e)}`);
      process.exit(1);
    }
  },
};

export const verify: CommandModuleWithWriteContext<WarpRouteOptions> = {
  command: 'verify',
  describe: 'Verify deployed contracts on explorers',
  builder: WARP_ROUTE_OPTIONS,
  handler: async ({ context, warpRouteId }) => {
    logCommandHeader('Hyperlane Warp Verify');

    const { warpCoreConfig } = await getWarpConfigsFromContextOrRegistry({
      context,
      warpRouteId,
    });

    return runVerifyWarpRoute({ context, warpCoreConfig });
  },
};

const fork: CommandModuleWithContext<
  WarpRouteOptions & {
    port?: number;
    'fork-config'?: string;
    kill: boolean;
  }
> = {
  command: 'fork',
  describe:
    'Fork warp route chains (Anvil for EVM, arc-anvil for Arc, surfpool for Sealevel) and replay governance transactions',
  builder: {
    ...forkCommandOptions,
    ...WARP_ROUTE_OPTIONS,
  },
  handler: async ({
    context,
    warpRouteId,
    port,
    kill,
    forkConfig: forkConfigPath,
  }) => {
    let forkConfig: ForkConfigByChain;
    if (forkConfigPath) {
      forkConfig = ForkConfigByChainSchema.parse(
        readYamlOrJson(forkConfigPath),
      );
    } else {
      forkConfig = {};
    }

    const { warpDeployConfig } = await getWarpConfigsFromContextOrRegistry({
      context,
      warpRouteId,
    });
    const chainsToFork = new Set(Object.keys(warpDeployConfig));
    logBlue(
      `Forking chains from warp deploy config: ${Array.from(chainsToFork).join(', ')}`,
    );

    await runForkCommand({
      context,
      chainsToFork,
      forkConfig,
      basePort: port,
      kill,
    });
  },
};
