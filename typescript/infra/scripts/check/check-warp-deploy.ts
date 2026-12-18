import chalk from 'chalk';
import { Gauge, Registry } from 'prom-client';
import { stringify as yamlStringify } from 'yaml';

import { submitMetrics } from '@hyperlane-xyz/metrics';
import { getRegistry } from '@hyperlane-xyz/registry/fs';
import {
  type ChainName,
  InterchainAccount,
  MultiProvider,
  type WarpCoreConfig,
  type WarpRouteCheckResult,
  type WarpRouteDeployConfigMailboxRequired,
  WarpRouteDeployConfigMailboxRequiredSchema,
  checkWarpRouteDeployConfig,
  resolveWarpDeployConfigRouterKeys,
} from '@hyperlane-xyz/sdk';
import { assert, objFilter, runWithTimeout } from '@hyperlane-xyz/utils';

import { DEFAULT_REGISTRY_URI } from '../../config/registry.js';
import {
  type WarpConfigGetterInputs,
  getWarpConfig,
  getWarpConfigGetterInputs,
  getWarpConfigMapFromMergedRegistry,
  warpConfigGetterMap,
} from '../../config/warp.js';
import { getEnvironmentConfig } from '../core-utils.js';

import {
  allAttemptedRoutesFailed,
  getCheckWarpDeployArgs,
  getCheckWarpDeployExitCode,
  buildWarpRouteErrorMetricEntries,
  getCheckRouteErrorGaugeObj,
  getCheckerViolationsGaugeObj,
  warpRouteErrorGroupings,
  warpViolationGroupings,
} from './check-utils.js';
import { isContractVerificationViolation } from './contract-verification-skip.js';
import { resolveAcceptedInactiveOwners } from './governance-ica-owners.js';
import { isSkippedOwnerStatusViolation } from './owner-status-skip.js';
import { ROUTES_TO_SKIP, getWarpIdsToCheck } from './warp-route-selection.js';

// Upper bound on how long a single warp route check may run before it is
// abandoned. A hung/unresponsive RPC leg on one route would otherwise stall the
// entire cron run indefinitely, starving every subsequent route of a check.
const DEFAULT_PER_ROUTE_TIMEOUT_MS = 5 * 60 * 1000;
const perRouteTimeoutMs = Number(
  process.env.WARP_CHECK_PER_ROUTE_TIMEOUT_MS ?? DEFAULT_PER_ROUTE_TIMEOUT_MS,
);

async function main() {
  const { environment, chains, pushMetrics } =
    await getCheckWarpDeployArgs().argv;

  const failedWarpRoutesChecks: string[] = [];

  const registry = getRegistry({
    registryUris: [DEFAULT_REGISTRY_URI],
    enableProxy: true,
  });

  const addresses = await registry.getAddresses();
  const registryWarpDeployConfigMap = await getWarpConfigMapFromMergedRegistry(
    registry,
    addresses,
  );

  console.log(chalk.yellow('Skipping the following warp routes:'));
  ROUTES_TO_SKIP.forEach((route) => console.log(chalk.yellow(`- ${route}`)));

  const envConfig = getEnvironmentConfig(environment);
  const supportedChains = new Set(envConfig.supportedChainNames);
  const {
    routesWithUnsupportedChains: registryRoutesWithUnsupportedChains,
    warpIdsToCheck: candidateWarpIdsToCheck,
  } = await getWarpIdsToCheck({
    environment,
    supportedChains,
    registry,
    registryWarpDeployConfigMap,
  });
  // Getter inputs only need env-wide chain metadata/core addresses, not signers.
  // Keep the checker multiprovider narrow while avoiding missing-chain lookups in code getters.
  const getterInputsRegistry = await envConfig.getRegistry(false);
  const getterInputsMultiProvider = new MultiProvider(
    await getterInputsRegistry.getMetadata(),
  );
  const warpConfigGetterInputs = await getWarpConfigGetterInputs(
    getterInputsMultiProvider,
    envConfig,
  );
  const {
    routesWithUnsupportedChains: getterRoutesWithUnsupportedChains,
    routes,
    warpConfigChains,
    failedWarpRouteConfigLoads,
  } = await getWarpConfigsToCheck({
    envConfig,
    getterInputsMultiProvider,
    supportedChains,
    registry,
    registryWarpDeployConfigMap,
    warpConfigGetterInputs,
    warpRouteIds: candidateWarpIdsToCheck,
  });
  failedWarpRoutesChecks.push(...failedWarpRouteConfigLoads);

  const routesWithUnsupportedChains = [
    ...registryRoutesWithUnsupportedChains,
    ...getterRoutesWithUnsupportedChains,
  ];
  logUnsupportedRoutes(routesWithUnsupportedChains);

  const warpIdsToCheck = routes.map(({ warpRouteId }) => warpRouteId);

  console.log(
    `Checking ${warpIdsToCheck.length} routes across chains: ${Array.from(warpConfigChains).join(', ')}`,
  );

  // Get the multiprovider once to avoid recreating it for each warp route.
  // We specify the chains to avoid creating a multiprovider for all chains.
  // This ensures that we don't fail to fetch secrets for new chains in the cron job.
  // Use default values for context, role, and useSecrets.
  const multiProvider = await envConfig.getMultiProvider(
    undefined,
    undefined,
    undefined,
    Array.from(warpConfigChains),
  );

  // Passed into the SDK check to resolve Inactive ownerStatus false positives
  // where a nonce-less / lazily-deployed leaf owner (Tron, AltVM) is a
  // governance ICA of an Ethereum Safe. registry.getAddresses() spans every
  // registry chain, but multiProvider only covers warpConfigChains;
  // fromAddressesMap calls multiProvider.getProtocol() for every entry and
  // throws on any chain the provider doesn't know, so filter to the scoped
  // chains first.
  const scopedAddresses = objFilter(
    addresses,
    (chain, _addrs): _addrs is Record<string, string> =>
      multiProvider.hasChain(chain),
  );
  const interchainAccountApp = InterchainAccount.fromAddressesMap(
    scopedAddresses,
    multiProvider,
  );

  // TODO: consider retrying this if check throws an error
  for (const route of routes) {
    const { warpRouteId } = route;
    console.log(`\nChecking warp route ${warpRouteId}...`);

    try {
      const result = await runWithTimeout(perRouteTimeoutMs, () =>
        runWarpRouteCheck({
          chains,
          chainMetadataMultiProvider: getterInputsMultiProvider,
          multiProvider,
          ...route,
          interchainAccount: interchainAccountApp,
        }),
      );

      result.violations = result.violations.filter(
        (violation) =>
          !isSkippedOwnerStatusViolation(warpRouteId, violation) &&
          !isContractVerificationViolation(violation),
      );

      if (result.violations.length > 0) {
        logWarpRouteCheckResult(result);
        if (pushMetrics) {
          await pushWarpViolationsMetrics(result, warpRouteId, environment);
        }
      } else {
        console.info(chalk.green(`warp checker found no violations`));
      }
    } catch (e) {
      console.error(
        chalk.red(`Error checking warp route ${warpRouteId}: ${e}`),
      );
      failedWarpRoutesChecks.push(warpRouteId);
    }
  }

  // Routes that went through the loop plus routes whose config failed to load (disjoint).
  const attemptedRoutes =
    warpIdsToCheck.length + failedWarpRouteConfigLoads.length;
  let failedMetricPublications: string[] = [];
  if (pushMetrics) {
    failedMetricPublications = await pushWarpRouteErrorMetrics(
      buildWarpRouteErrorMetricEntries({
        attemptedRouteIds: [...warpIdsToCheck, ...failedWarpRouteConfigLoads],
        failedRouteIds: failedWarpRoutesChecks,
      }),
      environment,
    );
  }

  if (failedWarpRoutesChecks.length > 0) {
    console.warn(
      chalk.yellow(
        `Could not check ${failedWarpRoutesChecks.length} of ${attemptedRoutes} warp routes (execution errors, not config violations): ${failedWarpRoutesChecks.join(', ')}`,
      ),
    );
  }

  const exitCode = getCheckWarpDeployExitCode({
    attemptedRoutes,
    failedRoutes: failedWarpRoutesChecks.length,
    failedMetricPublications: failedMetricPublications.length,
  });

  if (failedMetricPublications.length > 0) {
    console.error(
      chalk.red(
        `Route-error metric publication failed for ${failedMetricPublications.length} routes (monitoring failure, not a route/config problem): ${failedMetricPublications.join(', ')}`,
      ),
    );
  }

  if (
    allAttemptedRoutesFailed({
      attemptedRoutes,
      failedRoutes: failedWarpRoutesChecks.length,
    })
  ) {
    console.error(
      chalk.red(
        `No warp route could be checked: all ${attemptedRoutes} attempted routes errored`,
      ),
    );
  }

  process.exit(exitCode);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});

type WarpRouteToCheck = {
  warpRouteId: string;
  warpCoreConfig: WarpCoreConfig;
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired;
};

async function runWarpRouteCheck({
  multiProvider,
  chainMetadataMultiProvider,
  warpRouteId,
  chains,
  warpCoreConfig,
  warpDeployConfig,
  interchainAccount,
}: WarpRouteToCheck & {
  chains?: string[];
  multiProvider: MultiProvider;
  chainMetadataMultiProvider: MultiProvider;
  interchainAccount: InterchainAccount;
}): Promise<WarpRouteCheckResult> {
  const filteredConfigs = filterWarpConfigsByChains({
    chains,
    warpCoreConfig,
    warpDeployConfig: resolveWarpDeployConfigRouterKeys(
      chainMetadataMultiProvider,
      warpDeployConfig,
    ),
  });

  // Derive + verify the governance ICA owners this route accepts in an Inactive
  // state. The declaration is the source of intent; derivation/Safe checks are
  // fail-closed (see governance-ica-owners.ts).
  // Scope resolution to the (possibly --chains-filtered) destinations so an
  // excluded leaf chain's ICA derivation + Safe RPC are never attempted.
  const acceptedInactiveOwners = await resolveAcceptedInactiveOwners({
    warpRouteId,
    interchainAccount,
    multiProvider,
    destinations: Object.keys(filteredConfigs.warpDeployConfig),
  });

  return checkWarpRouteDeployConfig({
    multiProvider,
    warpCoreConfig: filteredConfigs.warpCoreConfig,
    warpDeployConfig: filteredConfigs.warpDeployConfig,
    acceptedInactiveOwners,
  });
}

function logWarpRouteCheckResult(result: WarpRouteCheckResult) {
  if (Object.keys(result.diff).length > 0) {
    console.log(chalk.yellow(yamlStringify(result.diff, null, 2)));
  }

  if (result.scaleViolations.length > 0) {
    console.log(
      chalk.red('Found invalid or missing scale for inconsistent decimals'),
    );
  }

  if (result.violations.length > 0) {
    console.table(result.violations, [
      'chain',
      'name',
      'type',
      'actual',
      'expected',
    ]);
  }
}

function filterWarpConfigsByChains({
  chains,
  warpCoreConfig,
  warpDeployConfig,
}: {
  chains?: string[];
  warpCoreConfig: WarpCoreConfig;
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired;
}) {
  if (!chains?.length) {
    return { warpCoreConfig, warpDeployConfig };
  }

  const requestedChains = new Set(chains);
  const filteredWarpDeployConfig = objFilter(
    warpDeployConfig,
    (chain, _config): _config is WarpRouteDeployConfigMailboxRequired[string] =>
      requestedChains.has(chain),
  );
  assert(
    warpCoreConfig.tokens.some((token) => requestedChains.has(token.chainName)),
    `None of the requested chains are present in the warp core config: ${chains.join(', ')}`,
  );
  assert(
    Object.keys(filteredWarpDeployConfig).length > 0,
    `None of the requested chains are present in the warp deploy config: ${chains.join(', ')}`,
  );

  return {
    // Keep the full core config so expected remote router sets are preserved
    // for the selected route members.
    warpCoreConfig,
    warpDeployConfig: filteredWarpDeployConfig,
  };
}

function logUnsupportedRoutes(routesWithUnsupportedChains: string[]) {
  if (routesWithUnsupportedChains.length === 0) {
    return;
  }

  console.log(
    chalk.yellow(
      `Skipping ${routesWithUnsupportedChains.length} routes with unsupported chains:`,
    ),
  );
  routesWithUnsupportedChains.forEach((route) =>
    console.log(chalk.yellow(`  - ${route}`)),
  );
}

async function getWarpConfigsToCheck({
  envConfig,
  getterInputsMultiProvider,
  supportedChains,
  registry,
  registryWarpDeployConfigMap,
  warpConfigGetterInputs,
  warpRouteIds,
}: {
  envConfig: ReturnType<typeof getEnvironmentConfig>;
  getterInputsMultiProvider: MultiProvider;
  supportedChains: ReadonlySet<string>;
  registry: ReturnType<typeof getRegistry>;
  registryWarpDeployConfigMap: Record<
    string,
    WarpRouteDeployConfigMailboxRequired
  >;
  warpConfigGetterInputs: WarpConfigGetterInputs;
  warpRouteIds: string[];
}) {
  const loadResults = await Promise.all(
    warpRouteIds.map(async (warpRouteId) => {
      try {
        const warpCoreConfig = await registry.getWarpRoute(warpRouteId);
        assert(
          warpCoreConfig,
          `Warp route config not found for ${warpRouteId}`,
        );

        // Both branches parse through the schema so defaults (e.g. the
        // RateLimited ISM `duration`) and normalization are applied
        // consistently. Registry configs arrive as raw YAML, so without this
        // parse an omitted schema-defaulted field would false-positive against
        // the on-chain value.
        const warpDeployConfig =
          WarpRouteDeployConfigMailboxRequiredSchema.parse(
            warpConfigGetterMap[warpRouteId]
              ? await getWarpConfig(
                  getterInputsMultiProvider,
                  envConfig,
                  warpRouteId,
                  [DEFAULT_REGISTRY_URI],
                  false,
                  warpConfigGetterInputs,
                )
              : registryWarpDeployConfigMap[warpRouteId],
          );

        const requiredChains = new Set([
          ...Object.keys(warpDeployConfig),
          ...warpCoreConfig.tokens.map((token) => token.chainName),
        ]);
        const unsupportedChains = Array.from(requiredChains).filter(
          (chain) => !supportedChains.has(chain),
        );

        return {
          requiredChains,
          unsupportedChains,
          warpCoreConfig,
          warpDeployConfig,
          warpRouteId,
        };
      } catch (error) {
        return {
          error,
          warpRouteId,
        };
      }
    }),
  );

  const routesWithUnsupportedChains: string[] = [];
  const failedWarpRouteConfigLoads: string[] = [];
  const routes: WarpRouteToCheck[] = [];
  const warpConfigChains = new Set<ChainName>();

  for (const result of loadResults) {
    if ('error' in result) {
      console.error(
        chalk.red(
          `Error loading warp config for ${result.warpRouteId}: ${result.error}`,
        ),
      );
      failedWarpRouteConfigLoads.push(result.warpRouteId);
      continue;
    }

    if (result.unsupportedChains.length > 0) {
      routesWithUnsupportedChains.push(
        `${result.warpRouteId} (${result.unsupportedChains.join(', ')})`,
      );
      continue;
    }

    routes.push(result);
    for (const chain of result.requiredChains) warpConfigChains.add(chain);
  }

  return {
    failedWarpRouteConfigLoads,
    routesWithUnsupportedChains,
    routes,
    warpConfigChains,
  };
}

// Pushes 1/0 per attempted route, each in its own route_key group, so it
// auto-resets every run. Series for removed/skipped routes persist until
// deleted via deleteMetrics with the route_key grouping.
async function pushWarpRouteErrorMetrics(
  entries: { warpRouteId: string; value: 0 | 1 }[],
  environment: string,
): Promise<string[]> {
  const failedPublications: string[] = [];
  for (const { warpRouteId, value } of entries) {
    try {
      const register = new Registry();
      const gauge = new Gauge(getCheckRouteErrorGaugeObj(register));
      register.registerMetric(gauge);
      gauge.labels({ module: 'warp', warp_route_id: warpRouteId }).set(value);

      // PUT only replaces this route's group (route_key), not the whole job.
      await submitMetrics(register, `check-warp-deploy-${environment}`, {
        groupings: warpRouteErrorGroupings(warpRouteId),
        overwriteAllMetrics: true,
        throwOnError: true,
      });
    } catch (e) {
      console.error(
        chalk.red(`Failed to push route error metric for ${warpRouteId}: ${e}`),
      );
      failedPublications.push(warpRouteId);
    }
  }
  return failedPublications;
}

// Each violation is pushed to PushGateway under its own group, keyed by an
// alert_key grouping label. This makes every violation an independently
// addressable series that can be cleared on its own (DELETE / push 0) without
// touching any other violation. We do NOT overwrite the whole job group: a run
// that does not observe a given violation must leave that series untouched, so
// stale RPCs or a partial run can never silently auto-clear a real alert.
// Clearing is exclusively the human-confirmed action (see clear-warp-violation).
async function pushWarpViolationsMetrics(
  result: WarpRouteCheckResult,
  warpRouteId: string,
  environment: string,
) {
  for (const violation of result.violations) {
    const register = new Registry();
    const gauge = new Gauge(getCheckerViolationsGaugeObj(register));
    register.registerMetric(gauge);
    gauge
      .labels({
        actual: violation.actual,
        chain: violation.chain,
        contract_name: violation.name,
        expected: violation.expected,
        module: 'warp',
        remote: '',
        sub_type: '',
        type: violation.type,
        warp_route_id: warpRouteId,
      })
      .set(1);

    const groupings = warpViolationGroupings(
      warpRouteId,
      violation.chain,
      violation.name,
      violation.type,
    );

    // PUT (overwriteAllMetrics) is safe here because this group holds exactly
    // one series; it keeps the single-series group clean across refreshes.
    await submitMetrics(register, `check-warp-deploy-${environment}`, {
      groupings,
      overwriteAllMetrics: true,
    });
    console.log(
      `Violation: ${violation.name} on ${violation.chain} with ${violation.actual} ${violation.type} ${violation.expected} pushed to metrics`,
    );
  }
}
