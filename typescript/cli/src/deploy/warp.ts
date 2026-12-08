import { confirm } from '@inquirer/prompts';
import { stringify as yamlStringify } from 'yaml';

import { IPostDispatchHook__factory } from '@hyperlane-xyz/core';
import { buildArtifact as coreBuildArtifact } from '@hyperlane-xyz/core/buildArtifact.js';
import {
  type AltVMJsonRpcSubmitter,
  createWarpTokenWriter,
} from '@hyperlane-xyz/deploy-sdk';
import { AltVMFileSubmitter } from '@hyperlane-xyz/deploy-sdk/AltVMFileSubmitter';
import {
  type AltVM,
  type FileSubmitterConfig,
  GasAction,
  type ITransactionSubmitter,
  ProtocolType,
  SubmitterType,
  getProtocolProvider,
} from '@hyperlane-xyz/provider-sdk';
import {
  type AnnotatedTx,
  type TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import { ArtifactState } from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type WarpArtifactConfig,
  warpConfigToArtifact,
} from '@hyperlane-xyz/provider-sdk/warp';
import {
  type AddWarpRouteConfigOptions,
  type ChainAddresses,
} from '@hyperlane-xyz/registry';
import {
  type AggregationIsmConfig,
  CCIPContractCache,
  type ChainMap,
  type ChainName,
  type CombinedHookIsmConfigPair,
  type CombinedHookIsmLeafMatcher,
  type CompositeIsmConfig,
  type CompositeIsmNodeConfig,
  CompositeIsmNodeType,
  ContractVerifier,
  EvmLayerZeroV2HookIsmModule,
  EvmWormholeHookIsmModule,
  EvmWarpModule,
  EvmWarpRouteReader,
  ExplorerLicenseType,
  HypERC20Deployer,
  type HookConfig,
  type IsmConfig,
  IsmType,
  LAYER_ZERO_V2_LEAF_MATCHER,
  type MultiProvider,
  type MultisigIsmConfig,
  OnchainHookType,
  type OpStackIsmConfig,
  type PausableIsmConfig,
  type HypTokenRouterConfig,
  type ProtocolMap,
  type ProtocolTransactionWithMetadata,
  type RoutingIsmConfig,
  type RoutingMessageIdMultisigIsmConfig,
  RoutingSenderSubmitter,
  type SubmissionStrategy,
  type SubmitterFactory,
  type SubmitterMetadata,
  type TokenMetadataMap,
  type TokenStandard,
  TokenType,
  type TrustedRelayerIsmConfig,
  type TxSubmitterBuilder,
  TxSubmitterType,
  type WarpCoreConfig,
  WarpCoreConfigSchema,
  type WarpRouteDeployConfig,
  type WarpRouteDeployConfigMailboxRequired,
  WarpRouteDeployConfigSchema,
  TOKEN_CROSS_COLLATERAL_STANDARDS,
  XERC20_STANDARDS,
  WORMHOLE_LEAF_MATCHER,
  altVmChainLookup,
  assertDelayedFlowRoutePreconditions,
  buildDelayedFlowEnrollmentTxs,
  buildLayerZeroV2MeshConfig,
  buildWormholeMeshConfig,
  collectHookAddresses,
  collectIsmAddresses,
  deriveCctpDomains,
  deriveDelayedFlowEnrollmentTargets,
  deriveEvmXERC20Standard,
  enrollCrossChainRouters,
  executeWarpDeploy,
  executeWarpRouteExtensionDeploy,
  expandWarpDeployConfig,
  extractIsmAndHookFactoryAddresses,
  getRouterAddressesFromWarpCoreConfig,
  getSubmitterBuilder,
  getTokenConnectionId,
  isCrossCollateralTokenConfig,
  materializeCombinedHookIsmWarpConfig,
  normalizeScale,
  pairCombinedHookIsmConfigs,
  planWarpRouteHybrids,
  routingSenderSubmitterFactory,
  splitWarpCoreAndExtendedConfigs,
  throwIfNotMissingSelector,
  tokenTypeToStandard,
} from '@hyperlane-xyz/sdk';
import { mapHybridHookNodes } from '@hyperlane-xyz/sdk/hook/utils';
import { mapHybridIsmNodes } from '@hyperlane-xyz/sdk/utils/ism';
import {
  type Address,
  addressToBytes32,
  assert,
  eqAddressEvm,
  eqOptionalAddress,
  formatError,
  isEVMLike,
  isNullish,
  mapAllSettled,
  mustGet,
  objFilter,
  objMap,
  promiseObjAll,
  retryAsync,
  rootLogger,
} from '@hyperlane-xyz/utils';

import { requestAndSaveApiKeys } from '../context/apiKeys.js';
import {
  SubmitterSignerResolver,
  assertStrategySigners,
  buildAltVmJsonRpcSubmitterFactory,
  buildEvmJsonRpcSubmitterFactory,
  toKeyedJsonRpcSubmitter,
} from '../context/strategies/signer/submitterSigners.js';
import { type WriteCommandContext } from '../context/types.js';
import {
  errorRed,
  log,
  logBlue,
  logGray,
  logGreen,
  logTable,
  warnYellow,
} from '../logger.js';
import { WarpSendLogs } from '../send/transfer.js';
import { EV5FileSubmitter } from '../submitters/EV5FileSubmitter.js';
import {
  CustomTxSubmitterType,
  type ExtendedChainSubmissionStrategy,
  ExtendedChainSubmissionStrategySchema,
  type ExtendedSubmissionStrategy,
} from '../submitters/types.js';
import {
  type SafeTxBuilderPayload,
  isSafeTxBuilderPayload,
  splitSafeTxBuilderPayloads,
  writeCombinedBundles,
} from '../submitters/results.js';
import {
  indentYamlOrJson,
  readYamlOrJson,
  writeYamlOrJson,
} from '../utils/files.js';
import { canSelfRelay, runSelfRelay } from '../utils/relay.js';

import { validateWarpConfigForAltVM } from './configValidation.js';
import {
  completeDeploy,
  getBalances,
  runPreflightChecksForChains,
  validateWarpIsmCompatibility,
} from './utils.js';

interface DeployParams {
  context: WriteCommandContext;
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired;
}

interface WarpApplyParams extends DeployParams {
  warpCoreConfig: WarpCoreConfig;
  strategyUrl?: string;
  receiptsDir: string;
  selfRelay?: boolean;
  warpRouteId?: string;
}

function assertWarpApplyTimelocksSupportedByProtocols({
  multiProvider,
  warpDeployConfig,
}: {
  multiProvider: MultiProvider;
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired;
}) {
  for (const [chain, config] of Object.entries(warpDeployConfig)) {
    const protocol = multiProvider.tryGetProtocol(chain);
    assert(
      !config.timelock || (protocol && isEVMLike(protocol)),
      `Timelock config is not supported on Alt-VM chain '${chain}'.`,
    );
  }
}

export async function runWarpRouteDeploy({
  context,
  warpDeployConfig,
  warpRouteId,
}: {
  context: WriteCommandContext;
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired;
  warpRouteId?: string;
}) {
  const {
    skipConfirmation,
    chainMetadata,
    registry,
    multiProvider,
    altVmSigners,
  } = context;

  // Validate ISM compatibility for all chains
  validateWarpIsmCompatibility(warpDeployConfig, context);

  // Resolved before anything is deployed, so a failed lookup aborts the run
  // while no gas has been spent, and reused for the registry config below.
  const standards = await deriveOnChainStandards(
    multiProvider,
    warpDeployConfig,
  );

  const chains = Object.keys(warpDeployConfig);

  let apiKeys: ChainMap<string> = {};
  if (!skipConfirmation)
    apiKeys = await requestAndSaveApiKeys(chains, chainMetadata, registry);

  const deploymentParams = {
    context,
    warpDeployConfig,
  };

  await runDeployPlanStep(deploymentParams);

  // Some of the below functions throw if passed non-EVM or non-supported chains
  const deploymentChains = chains.filter(
    (chain) =>
      isEVMLike(chainMetadata[chain].protocol) || !!altVmSigners[chain],
  );

  // Build per-chain WarpArtifactConfigs for AltVM chains so the preflight
  // balance check can size the deploy budget against feature-composed cost
  // (fee program, cross-collateral extras, custom ISM/hook) instead of the
  // flat base-router constant. EVM chains use ETHEREUM_MINIMUM_GAS and are
  // not included in this map.
  const chainLookup = altVmChainLookup(multiProvider);
  const warpConfigByChain: ChainMap<WarpArtifactConfig> = {};
  for (const chain of deploymentChains) {
    const protocolType = chainMetadata[chain].protocol;
    if (isEVMLike(protocolType)) continue;
    const validated = validateWarpConfigForAltVM(
      warpDeployConfig[chain],
      chain,
      protocolType,
    );
    const artifact = warpConfigToArtifact(validated, chainLookup);
    warpConfigByChain[chain] = artifact.config;
  }

  await runPreflightChecksForChains({
    context,
    chains: deploymentChains,
    minGas: GasAction.WARP_DEPLOY_GAS,
    warpConfigByChain,
  });

  const initialBalances = await getBalances(context, deploymentChains);

  const effectiveWarpDeployConfig = await materializeNewCombinedHookIsmMeshes(
    multiProvider,
    warpDeployConfig,
    new ContractVerifier(
      multiProvider,
      apiKeys,
      coreBuildArtifact,
      ExplorerLicenseType.MIT,
    ),
  );
  deploymentParams.warpDeployConfig = effectiveWarpDeployConfig;

  logBlue('🚀 All systems ready, captain! Beginning deployment...');
  const { deployedContracts } = await executeDeploy(
    deploymentParams,
    apiKeys,
    standards,
  );

  const registryAddresses = await registry.getAddresses();

  const enrollTxs = await enrollCrossChainRouters(
    {
      multiProvider,
      altVmSigners,
      registryAddresses,
      warpDeployConfig: effectiveWarpDeployConfig,
    },
    deployedContracts,
  );

  // Group chains by protocol type for appropriate parallelization
  // EVM chains can run in parallel (each chain has an independent nonce)
  // Non-EVM chains (e.g., Cosmos) must run sequentially because when the same
  // private key is used across multiple chains, parallel tx submission causes
  // sequence number conflicts (both txs query sequence N, one succeeds with N,
  // the other fails expecting N+1)
  const enrollChains = Object.keys(enrollTxs);
  const evmChains = enrollChains.filter((chain) =>
    isEVMLike(multiProvider.getProtocol(chain)),
  );
  const nonEvmChains = enrollChains.filter(
    (chain) => !isEVMLike(multiProvider.getProtocol(chain)),
  );

  const enrollFailures: string[] = [];

  // Helper function to submit enrollment for a single chain
  const submitEnrollment = async (chain: string): Promise<void> => {
    log(`Enrolling routers for chain ${chain}`);
    const { submitter } = await getSubmitterByStrategy({
      chain,
      context: context,
    });
    await submitter.submit(...enrollTxs[chain]);
  };

  // Submit EVM chains in parallel (they have independent signers)
  if (evmChains.length > 0) {
    const { rejected } = await mapAllSettled(
      evmChains,
      (chain) => submitEnrollment(chain),
      (chain) => chain,
    );

    for (const [chain, error] of rejected) {
      errorRed(`Failed to enroll routers for chain ${chain}: ${error.message}`);
      enrollFailures.push(chain);
    }
  }

  // Submit non-EVM chains sequentially (they may share signers)
  for (const chain of nonEvmChains) {
    try {
      await submitEnrollment(chain);
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      errorRed(`Failed to enroll routers for chain ${chain}: ${errorMessage}`);
      enrollFailures.push(chain);
    }
  }

  if (enrollFailures.length > 0) {
    throw new Error(
      `Router enrollment failed for chain(s): ${enrollFailures.join(', ')}`,
    );
  }

  const { warpCoreConfig, addWarpRouteOptions } = await getWarpCoreConfig(
    deploymentParams,
    deployedContracts,
    standards,
  );

  // Use warpRouteId if provided, otherwise if the user is deploying
  // use addWarpRouteOptions derived from warp core config.
  let warpRouteIdOptions: AddWarpRouteConfigOptions;
  if (warpRouteId) {
    warpRouteIdOptions = { warpRouteId };
  } else {
    warpRouteIdOptions = addWarpRouteOptions;
  }

  await writeDeploymentArtifacts(warpCoreConfig, context, warpRouteIdOptions);
  await context.registry.addWarpRouteConfig(
    warpDeployConfig,
    warpRouteIdOptions,
  );

  await completeDeploy(
    context,
    'warp',
    initialBalances,
    null,
    deploymentChains,
  );
}

/**
 * A combined hook/ISM protocol whose mesh `warp deploy` and `warp apply`
 * deploy or reconcile before generic Warp processing.
 */
interface CombinedHookIsmMesh {
  label: string;
  onchainHookType: OnchainHookType;
  pairedChains: (config: WarpRouteDeployConfigMailboxRequired) => ChainName[];
  deploy: (
    multiProvider: MultiProvider,
    config: WarpRouteDeployConfigMailboxRequired,
    contractVerifier: ContractVerifier,
  ) => Promise<ChainMap<Address>>;
  reconcile: (
    multiProvider: MultiProvider,
    config: WarpRouteDeployConfigMailboxRequired,
    existingAddresses: ChainMap<Address>,
    contractVerifier: ContractVerifier,
  ) => Promise<CombinedHookIsmMeshReconciliation>;
  materialize: (
    config: WarpRouteDeployConfigMailboxRequired,
    addresses: ChainMap<Address>,
  ) => WarpRouteDeployConfigMailboxRequired;
}

type ChainTransactions = ProtocolTransactionWithMetadata<ProtocolType>[];

interface CombinedHookIsmMeshReconciliation {
  addresses: ChainMap<Address>;
  transactions: ChainMap<ChainTransactions>;
}

function defineCombinedHookIsmMesh<
  THook extends HookConfig,
  TIsm extends IsmConfig,
  TMesh,
>({
  onchainHookType,
  matcher,
  buildMesh,
  deployMesh,
  reconcileMesh,
}: {
  onchainHookType: OnchainHookType;
  matcher: CombinedHookIsmLeafMatcher<THook, TIsm>;
  buildMesh: (
    config: WarpRouteDeployConfigMailboxRequired,
    pairs: ChainMap<CombinedHookIsmConfigPair<THook, TIsm>>,
  ) => TMesh;
  deployMesh: (
    multiProvider: MultiProvider,
    mesh: TMesh,
    contractVerifier: ContractVerifier,
  ) => Promise<ChainMap<Address>>;
  reconcileMesh: (
    multiProvider: MultiProvider,
    mesh: TMesh,
    existingAddresses: ChainMap<Address>,
    contractVerifier: ContractVerifier,
  ) => Promise<CombinedHookIsmMeshReconciliation>;
}): CombinedHookIsmMesh {
  const meshFor = (config: WarpRouteDeployConfigMailboxRequired) =>
    buildMesh(config, pairCombinedHookIsmConfigs(matcher, config));
  return {
    label: matcher.label,
    onchainHookType,
    pairedChains: (config) =>
      Object.keys(pairCombinedHookIsmConfigs(matcher, config)),
    deploy: (multiProvider, config, contractVerifier) =>
      deployMesh(multiProvider, meshFor(config), contractVerifier),
    reconcile: (multiProvider, config, existingAddresses, contractVerifier) =>
      reconcileMesh(
        multiProvider,
        meshFor(config),
        existingAddresses,
        contractVerifier,
      ),
    materialize: (config, addresses) =>
      materializeCombinedHookIsmWarpConfig(matcher, config, addresses),
  };
}

/** Materialized in this order; each one sees the previous ones' addresses. */
const COMBINED_HOOK_ISM_MESHES: CombinedHookIsmMesh[] = [
  defineCombinedHookIsmMesh({
    onchainHookType: OnchainHookType.WORMHOLE,
    matcher: WORMHOLE_LEAF_MATCHER,
    buildMesh: buildWormholeMeshConfig,
    deployMesh: (multiProvider, mesh, contractVerifier) =>
      EvmWormholeHookIsmModule.deployMesh(
        multiProvider,
        mesh,
        contractVerifier,
      ),
    reconcileMesh: (multiProvider, mesh, existingAddresses, contractVerifier) =>
      EvmWormholeHookIsmModule.reconcileMesh(
        multiProvider,
        mesh,
        existingAddresses,
        contractVerifier,
      ),
  }),
  defineCombinedHookIsmMesh({
    onchainHookType: OnchainHookType.LAYER_ZERO,
    matcher: LAYER_ZERO_V2_LEAF_MATCHER,
    buildMesh: buildLayerZeroV2MeshConfig,
    deployMesh: (multiProvider, mesh, contractVerifier) =>
      EvmLayerZeroV2HookIsmModule.deployMesh(
        multiProvider,
        mesh,
        contractVerifier,
      ),
    reconcileMesh: (multiProvider, mesh, existingAddresses, contractVerifier) =>
      EvmLayerZeroV2HookIsmModule.reconcileMesh(
        multiProvider,
        mesh,
        existingAddresses,
        contractVerifier,
      ),
  }),
];

/**
 * Deploys the combined hook/ISM meshes of a new route and replaces their
 * leaves with the deployed addresses.
 */
async function materializeNewCombinedHookIsmMeshes(
  multiProvider: MultiProvider,
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired,
  contractVerifier: ContractVerifier,
): Promise<WarpRouteDeployConfigMailboxRequired> {
  return COMBINED_HOOK_ISM_MESHES.reduce(async (pending, mesh) => {
    const config = await pending;
    if (mesh.pairedChains(config).length === 0) return config;

    logBlue(
      `Deploying and enrolling combined ${mesh.label} hook/ISM routers...`,
    );
    const addresses = await mesh.deploy(
      multiProvider,
      config,
      contractVerifier,
    );
    return mesh.materialize(config, addresses);
  }, Promise.resolve(warpDeployConfig));
}

async function runDeployPlanStep({ context, warpDeployConfig }: DeployParams) {
  const { skipConfirmation } = context;

  displayWarpDeployPlan(warpDeployConfig);

  if (skipConfirmation) return;

  const isConfirmed = await confirm({
    message: 'Is this deployment plan correct?',
  });
  if (!isConfirmed) throw new Error('Deployment cancelled');
}

async function executeDeploy(
  params: DeployParams,
  apiKeys: ChainMap<string>,
  standards: ChainMap<TokenStandard>,
): Promise<{
  deployedContracts: ChainMap<Address>;
  deployments: WarpCoreConfig;
}> {
  const {
    warpDeployConfig,
    context: { multiProvider, altVmSigners, registry },
  } = params;

  const registryAddresses = await registry.getAddresses();

  const deployedContracts = await executeWarpDeploy(
    warpDeployConfig,
    multiProvider,
    altVmSigners,
    registryAddresses,
    apiKeys,
  );

  const { warpCoreConfig: deployments } = await getWarpCoreConfig(
    { context: params.context, warpDeployConfig },
    deployedContracts,
    standards,
  );

  logGreen('✅ Warp contract deployments complete');
  return { deployedContracts, deployments };
}

async function writeDeploymentArtifacts(
  warpCoreConfig: WarpCoreConfig,
  context: WriteCommandContext,
  addWarpRouteOptions?: AddWarpRouteConfigOptions,
) {
  log('Writing deployment artifacts...');
  await context.registry.addWarpRoute(warpCoreConfig, addWarpRouteOptions);
  log(indentYamlOrJson(yamlStringify(warpCoreConfig, null, 2), 4));
}

export async function getWarpCoreConfig(
  params: DeployParams,
  contracts: ChainMap<Address>,
  standards: ChainMap<TokenStandard>,
): Promise<{
  warpCoreConfig: WarpCoreConfig;
  addWarpRouteOptions: AddWarpRouteConfigOptions;
}> {
  const warpCoreConfig: WarpCoreConfig = { tokens: [] };

  // Filter deploy config to only chains with deployed contracts.
  // During partial failures, some chains may have broken RPCs — deriveTokenMetadata
  // would fail trying to call erc20.name()/symbol() on unreachable chains.
  const deployedChains = Object.keys(contracts);
  const deployedWarpConfig = objFilter(
    params.warpDeployConfig,
    (chain, _): _ is (typeof params.warpDeployConfig)[string] =>
      deployedChains.includes(chain),
  );

  // TODO: replace with warp read
  const tokenMetadataMap: TokenMetadataMap =
    await HypERC20Deployer.deriveTokenMetadata(
      params.context.multiProvider,
      deployedWarpConfig,
    );

  generateTokenConfigs(
    params.context.multiProvider,
    warpCoreConfig,
    deployedWarpConfig,
    contracts,
    tokenMetadataMap,
    standards,
  );

  fullyConnectTokens(warpCoreConfig, params.context.multiProvider);

  const symbol = tokenMetadataMap.getDefaultSymbol();

  return { warpCoreConfig, addWarpRouteOptions: { symbol } };
}

/**
 * The standards that the token a router wraps decides: an EVM xERC20 router has
 * the standard of its token, one of its own for a Velodrome or an Aevo token.
 * The chains of any other route are left out, as their token type alone decides
 * their standard.
 */
export async function deriveOnChainStandards(
  multiProvider: MultiProvider,
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired,
): Promise<ChainMap<TokenStandard>> {
  const entries = await Promise.all(
    Object.entries(warpDeployConfig).flatMap(([chain, config]) =>
      config.type === TokenType.XERC20 &&
      multiProvider.getProtocol(chain) === ProtocolType.Ethereum
        ? [
            deriveEvmXERC20Standard(multiProvider, chain, config.token).then(
              (standard) => [chain, standard] as const,
            ),
          ]
        : [],
    ),
  );

  return Object.fromEntries(entries);
}

/**
 * Creates token configs. A chain in `standards` has the standard it gives,
 * the others have the one of their token type.
 */
export function generateTokenConfigs(
  multiProvider: MultiProvider,
  warpCoreConfig: WarpCoreConfig,
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired,
  contracts: ChainMap<Address>,
  tokenMetadataMap: TokenMetadataMap,
  standards?: ChainMap<TokenStandard>,
): void {
  for (const chainName of Object.keys(contracts)) {
    const config = warpDeployConfig[chainName];
    const collateralAddressOrDenom =
      'token' in config && typeof config.token === 'string'
        ? config.token
        : undefined;

    const protocol = multiProvider.getProtocol(chainName);

    if (protocol === ProtocolType.Unknown) {
      continue;
    }

    warpCoreConfig.tokens.push({
      chainName,
      standard:
        standards?.[chainName] ??
        tokenTypeToStandard(protocol as ProtocolType, config.type),
      tokenType: config.type,
      decimals: tokenMetadataMap.getDecimals(chainName)!,
      scale: tokenMetadataMap.getScale(chainName),
      symbol: config.symbol || tokenMetadataMap.getSymbol(chainName)!,
      name: tokenMetadataMap.getName(chainName)!,
      addressOrDenom: contracts[chainName],
      collateralAddressOrDenom,
    });
  }
}

/**
 * Adds connections between tokens.
 *
 * Assumes full interconnectivity between all tokens for now b.c. that's
 * what the deployers do by default.
 */
export function fullyConnectTokens(
  warpCoreConfig: WarpCoreConfig,
  multiProvider: MultiProvider,
): void {
  for (const token1 of warpCoreConfig.tokens) {
    for (const token2 of warpCoreConfig.tokens) {
      if (
        token1.tokenType === TokenType.atomicLocalRebalancing ||
        token2.tokenType === TokenType.atomicLocalRebalancing
      ) {
        continue;
      }
      if (
        token1.chainName === token2.chainName &&
        token1.addressOrDenom === token2.addressOrDenom
      )
        continue;
      token1.connections ||= [];
      token1.connections.push({
        token: getTokenConnectionId(
          multiProvider.getProtocol(token2.chainName),
          token2.chainName,
          token2.addressOrDenom!,
        ),
      });
    }
  }
}

export function withIntermediateWarpOwner(
  config: WarpRouteDeployConfigMailboxRequired[string],
  intermediateOwner: Address,
): WarpRouteDeployConfigMailboxRequired[string] {
  const interchainSecurityModule = config.interchainSecurityModule;
  const hook = config.hook;
  return {
    ...config,
    owner: intermediateOwner,
    ...(interchainSecurityModule !== undefined
      ? {
          interchainSecurityModule: mapHybridIsmNodes(
            interchainSecurityModule,
            (node) => ({ ...node, owner: intermediateOwner }),
          ),
        }
      : {}),
    ...(hook !== undefined
      ? {
          hook: mapHybridHookNodes(hook, (node) => ({
            ...node,
            owner: intermediateOwner,
          })),
        }
      : {}),
  };
}

/**
 * Whether warp apply plans and submits the transactions of `chain`: an
 * EVM-like chain, or an AltVM chain the CLI has a signer for. Apply skips
 * every other chain of the route, and so do its preflight checks.
 */
function isWarpApplyCompatibleChain(
  multiProvider: MultiProvider,
  altVmSigners: WriteCommandContext['altVmSigners'],
  chain: ChainName,
): boolean {
  return (
    isEVMLike(multiProvider.getProtocol(chain)) ||
    !isNullish(altVmSigners[chain])
  );
}

/**
 * Whether the chain's main submitter is the source of its deployer: a jsonRpc
 * submitter with a privateKey or signerUrl, which the CLI signer of the chain
 * is built from.
 */
function isDeployerSourceSubmitter({
  submitter,
}: ExtendedSubmissionStrategy): boolean {
  return (
    submitter.type === TxSubmitterType.JSON_RPC &&
    (!isNullish(submitter.privateKey) || !isNullish(submitter.signerUrl))
  );
}

/**
 * The configured submitters warp apply submits through on the route's chains.
 * An extended chain submits its main transactions through the default jsonRpc
 * submitter (see getSubmitterByStrategy), so only its feeSubmitter is used,
 * and its main submitter only when it is a jsonRpc one with a privateKey or
 * signerUrl, which the chain's deployer is built from.
 */
function getUsedStrategySubmitters(
  strategy: ExtendedChainSubmissionStrategy,
  chains: ChainName[],
  extendedChains: ChainName[],
): Array<{
  chain: ChainName;
  entry: ExtendedSubmissionStrategy;
  submitter: ExtendedSubmissionStrategy['submitter'];
}> {
  const used: Array<{
    chain: ChainName;
    entry: ExtendedSubmissionStrategy;
    submitter: ExtendedSubmissionStrategy['submitter'];
  }> = [];
  for (const chain of chains) {
    const entry = strategy[chain];
    if (!entry) continue;
    const submitters =
      extendedChains.includes(chain) && !isDeployerSourceSubmitter(entry)
        ? [entry.feeSubmitter]
        : [entry.submitter, entry.feeSubmitter];
    for (const submitter of submitters) {
      if (submitter) used.push({ chain, entry, submitter });
    }
  }
  return used;
}

/**
 * Rejects the routingSender submitters warp apply submits through on the
 * route's chains whose sender keys are not addresses of the chain's protocol,
 * clash, or whose jsonRpc and impersonatedAccount children have a userAddress
 * other than their key, before warp apply plans or submits anything.
 */
export function assertValidRoutingSenderStrategy(
  multiProvider: MultiProvider,
  strategy: ExtendedChainSubmissionStrategy,
  chains: ChainName[],
  extendedChains: ChainName[],
): void {
  for (const { submitter } of getUsedStrategySubmitters(
    strategy,
    chains,
    extendedChains,
  )) {
    if (submitter.type !== TxSubmitterType.ROUTING_SENDER) continue;
    RoutingSenderSubmitter.assertValidSenderKeys(
      submitter,
      multiProvider.getProtocol(submitter.chain),
    );
  }
}

/**
 * Asserts the signers of the jsonRpc submitters with a privateKey or
 * signerUrl that warp apply submits through on the route's chains, at any
 * depth, before warp apply plans or submits anything (see
 * assertStrategySigners).
 */
async function assertRouteStrategySigners(
  context: WriteCommandContext,
  strategy: ExtendedChainSubmissionStrategy,
  chains: ChainName[],
  extendedChains: ChainName[],
): Promise<void> {
  const resolvers = new Map<ChainName, SubmitterSignerResolver>();
  for (const { chain, entry, submitter } of getUsedStrategySubmitters(
    strategy,
    chains,
    extendedChains,
  )) {
    let resolver = resolvers.get(chain);
    if (!resolver) {
      resolver = createSubmitterSignerResolver(chain, context, entry);
      resolvers.set(chain, resolver);
    }
    await assertStrategySigners(context.multiProvider, submitter, resolver);
  }
}

export async function runWarpRouteApply(
  params: WarpApplyParams,
): Promise<void> {
  const { warpDeployConfig, warpCoreConfig, context } = params;
  const { chainMetadata, skipConfirmation, multiProvider } = context;

  WarpRouteDeployConfigSchema.parse(warpDeployConfig);
  WarpCoreConfigSchema.parse(warpCoreConfig);
  if (params.strategyUrl) {
    const strategy = readChainSubmissionStrategy(params.strategyUrl);
    const routeChains = Object.keys(warpDeployConfig).filter((chain) =>
      isWarpApplyCompatibleChain(multiProvider, context.altVmSigners, chain),
    );
    const { extendedChains } = getWarpRouteExtensionDetails(
      warpCoreConfig,
      warpDeployConfig,
    );
    assertValidRoutingSenderStrategy(
      multiProvider,
      strategy,
      routeChains,
      extendedChains,
    );
    await assertRouteStrategySigners(
      context,
      strategy,
      routeChains,
      extendedChains,
    );
  }
  assertWarpApplyTimelocksSupportedByProtocols({
    multiProvider,
    warpDeployConfig,
  });
  planWarpRouteHybrids({ multiProvider, warpDeployConfig });
  // Checked against the whole route config, before the extension deploys any
  // chain: a delayed-flow route only works when every leg carries an instance.
  await assertDelayedFlowRoutePreconditions({
    multiProvider,
    warpDeployConfig,
  });

  const chains = Object.keys(warpDeployConfig);

  let apiKeys: ChainMap<string> = {};
  if (!skipConfirmation)
    apiKeys = await requestAndSaveApiKeys(
      chains,
      chainMetadata,
      context.registry,
    );

  const combinedHookIsms = await materializeCombinedHookIsmMeshesForApply(
    multiProvider,
    warpDeployConfig,
    warpCoreConfig,
    new ContractVerifier(
      multiProvider,
      apiKeys,
      coreBuildArtifact,
      ExplorerLicenseType.MIT,
    ),
  );
  const effectiveParams: WarpApplyParams = {
    ...params,
    warpDeployConfig: combinedHookIsms.config,
  };

  // temporarily configure deployer as owner so that warp update after extension
  // can leverage JSON RPC submitter on new chains
  const intermediateOwnerConfig = await promiseObjAll(
    objMap(combinedHookIsms.config, async (chain, config) => {
      const protocolType = multiProvider.getProtocol(chain);
      if (isEVMLike(protocolType)) {
        return withIntermediateWarpOwner(
          config,
          await context.multiProvider.getSignerAddress(chain),
        );
      } else if (context.altVmSigners[chain]) {
        const signer = mustGet(context.altVmSigners, chain);
        return withIntermediateWarpOwner(config, signer.getSignerAddress());
      } else {
        return config;
      }
    }),
  );

  // Extend the warp route and get the updated configs
  const updatedWarpCoreConfig = await extendWarpRoute(
    { ...effectiveParams, warpDeployConfig: intermediateOwnerConfig },
    apiKeys,
    warpCoreConfig,
    warpDeployConfig,
  );

  // Then create and submit update transactions
  const {
    txs: updateTransactions,
    feeTxs: feeUpdateTransactions,
    ownershipTxs: ownershipTransactions,
  } = await updateExistingWarpRoute(
    effectiveParams,
    apiKeys,
    combinedHookIsms.config,
    updatedWarpCoreConfig,
  );

  for (const [chain, transactions] of Object.entries(
    combinedHookIsms.transactions,
  )) {
    updateTransactions[chain] = [
      ...transactions,
      ...(updateTransactions[chain] ?? []),
    ];
  }

  // Check if update transactions are empty
  const hasAnyTx = [
    ...Object.values(updateTransactions),
    ...Object.values(feeUpdateTransactions),
    ...Object.values(ownershipTransactions),
  ].some((txs) => txs.length > 0);

  if (!hasAnyTx)
    return logGreen(`Warp config is the same as target. No updates needed.`);

  await submitWarpApplyTransactions(
    effectiveParams,
    updateTransactions,
    feeUpdateTransactions,
    ownershipTransactions,
  );
}

/**
 * Reuses, redeploys or deploys the combined hook/ISM meshes of an existing
 * route, replacing their leaves with the resulting addresses. The returned
 * transactions update reused instances.
 */
async function materializeCombinedHookIsmMeshesForApply(
  multiProvider: MultiProvider,
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired,
  warpCoreConfig: WarpCoreConfig,
  contractVerifier: ContractVerifier,
): Promise<{
  config: WarpRouteDeployConfigMailboxRequired;
  transactions: ChainMap<ChainTransactions>;
}> {
  return COMBINED_HOOK_ISM_MESHES.reduce(
    async (pending, mesh) => {
      const { config, transactions } = await pending;
      const chains = mesh.pairedChains(config);
      if (chains.length === 0) return { config, transactions };

      const existingAddresses = await findDeployedCombinedHookIsmRouters(
        multiProvider,
        chains,
        warpCoreConfig,
        mesh,
      );
      logBlue(`Reconciling combined ${mesh.label} hook/ISM routers...`);
      const result = await mesh.reconcile(
        multiProvider,
        config,
        existingAddresses,
        contractVerifier,
      );
      const mergedTransactions: ChainMap<ChainTransactions> =
        Object.fromEntries(
          [
            ...new Set([
              ...Object.keys(transactions),
              ...Object.keys(result.transactions),
            ]),
          ].map((chain) => [
            chain,
            [
              ...(transactions[chain] ?? []),
              ...(result.transactions[chain] ?? []),
            ],
          ]),
        );
      return {
        config: mesh.materialize(config, result.addresses),
        transactions: mergedTransactions,
      };
    },
    Promise.resolve<{
      config: WarpRouteDeployConfigMailboxRequired;
      transactions: ChainMap<ChainTransactions>;
    }>({ config: warpDeployConfig, transactions: {} }),
  );
}

/**
 * Finds the router of the mesh's protocol that each chain's deployed Warp
 * router already installs on both its hook and ISM.
 */
async function findDeployedCombinedHookIsmRouters(
  multiProvider: MultiProvider,
  chains: ChainName[],
  warpCoreConfig: WarpCoreConfig,
  mesh: Pick<CombinedHookIsmMesh, 'label' | 'onchainHookType'>,
): Promise<ChainMap<Address>> {
  const deployedWarpRouters =
    getRouterAddressesFromWarpCoreConfig(warpCoreConfig);
  const existingRouters: ChainMap<Address> = {};
  for (const chain of chains) {
    const deployedWarpRouter = deployedWarpRouters[chain];
    if (!deployedWarpRouter) continue;

    const actual = await new EvmWarpRouteReader(
      multiProvider,
      chain,
    ).deriveWarpRouteConfig(deployedWarpRouter);
    const hookAddresses = new Set(
      collectHookAddresses(actual.hook).map((address) => address.toLowerCase()),
    );
    const candidates = Array.from(
      new Set(
        collectIsmAddresses(actual.interchainSecurityModule).filter((address) =>
          hookAddresses.has(address.toLowerCase()),
        ),
      ),
    );
    const matches: Address[] = [];
    for (const candidate of candidates) {
      try {
        const hookType = await IPostDispatchHook__factory.connect(
          candidate,
          multiProvider.getProvider(chain),
        ).hookType();
        if (hookType === mesh.onchainHookType) matches.push(candidate);
      } catch (error) {
        // Shared hook/ISM addresses of other types are not candidates.
        throwIfNotMissingSelector(error);
      }
    }
    assert(
      matches.length <= 1,
      `${chain} has multiple deployed combined ${mesh.label} hook/ISM routers`,
    );
    if (matches[0]) existingRouters[chain] = matches[0];
  }
  return existingRouters;
}

/**
 * Splits warp configs into existing and extended, and returns details about the extension.
 * @param warpCoreConfig The warp core config.
 * @param warpDeployConfig The warp deploy config.
 * @returns An object containing the split configs, extended chains, and warp core config by chain.
 */
function getWarpRouteExtensionDetails(
  warpCoreConfig: WarpCoreConfig,
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired,
) {
  const warpCoreConfigByChain = Object.fromEntries(
    warpCoreConfig.tokens.map((token) => [token.chainName, token]),
  );
  const warpCoreChains = Object.keys(warpCoreConfigByChain);

  // Split between the existing and additional config
  const [existingConfigs, initialExtendedConfigs] =
    splitWarpCoreAndExtendedConfigs(warpDeployConfig, warpCoreChains);

  const extendedChains = Object.keys(initialExtendedConfigs);

  return {
    existingConfigs,
    initialExtendedConfigs,
    extendedChains,
    warpCoreConfigByChain,
  };
}

/**
 * Extends an existing Warp route to include new chains.
 * This function manages the entire extension workflow:
 * 1. Divides the configuration into existing and new chain segments.
 * 2. Returns the current configuration if no new chains are added.
 * 3. Deploys and sets up new contracts for the additional chains.
 * 4. Refreshes the Warp core configuration with updated token details.
 * 5. Saves the revised artifacts to the registry.
 */
export async function extendWarpRoute(
  params: WarpApplyParams,
  apiKeys: ChainMap<string>,
  warpCoreConfig: WarpCoreConfig,
  targetWarpDeployConfig: WarpRouteDeployConfigMailboxRequired,
): Promise<WarpCoreConfig> {
  const { context, warpDeployConfig } = params;
  const { existingConfigs, initialExtendedConfigs, warpCoreConfigByChain } =
    getWarpRouteExtensionDetails(warpCoreConfig, warpDeployConfig);

  // Remove all the non compatible chains from the extended configuration to avoid
  // having the extension crash
  const filteredExtendedConfigs = objFilter(
    initialExtendedConfigs,
    (chainName, _): _ is (typeof initialExtendedConfigs)[string] =>
      context.supportedProtocols.includes(
        context.multiProvider.getProtocol(chainName),
      ),
  );

  const filteredExistingConfigs = objFilter(
    existingConfigs,
    (chainName, _): _ is (typeof existingConfigs)[string] =>
      context.supportedProtocols.includes(
        context.multiProvider.getProtocol(chainName),
      ),
  );

  const filteredWarpCoreConfigByChain = objFilter(
    warpCoreConfigByChain,
    (chainName, _): _ is (typeof warpCoreConfigByChain)[string] =>
      context.supportedProtocols.includes(
        context.multiProvider.getProtocol(chainName),
      ),
  );

  // Get the non compatible chains that should not be unenrolled/removed after the extension
  // otherwise the update will generate unenroll transactions
  const nonCompatibleWarpCoreConfigs: WarpCoreConfig['tokens'] = Object.entries(
    warpCoreConfigByChain,
  )
    .filter(
      ([chainName]) =>
        !context.supportedProtocols.includes(
          context.multiProvider.getProtocol(chainName),
        ) && !!warpDeployConfig[chainName],
    )
    .map(([_, config]) => config);

  const filteredExtendedChains = Object.keys(filteredExtendedConfigs);
  if (filteredExtendedChains.length === 0) {
    return warpCoreConfig;
  }

  logBlue(`Extending Warp Route to ${filteredExtendedChains.join(', ')}`);

  // The standards of the chains that exist are resolved before any router of the
  // extension is deployed, and are reused for the registry config. A chain whose
  // token cannot be read keeps the standard of its registry token when that is
  // the configured token, and aborts the extension when it is not, before any
  // of them is reported as reused. Those of the new chains are resolved below.
  // The chains that are skipped keep the standard of their registry token, and
  // are not looked up.
  let standards: ChainMap<TokenStandard> = {};
  const { fulfilled: readable, rejected: unreadable } = await mapAllSettled(
    Object.keys(filteredExistingConfigs),
    (chain) =>
      deriveOnChainStandards(context.multiProvider, {
        [chain]: filteredExistingConfigs[chain],
      }),
    (chain) => chain,
  );
  for (const [, chainStandards] of readable) {
    standards = { ...standards, ...chainStandards };
  }
  const reused: {
    chain: ChainName;
    token: Address;
    standard: TokenStandard;
    error: Error;
  }[] = [];
  for (const [chain, error] of unreadable) {
    const config = filteredExistingConfigs[chain];
    const registryToken = filteredWarpCoreConfigByChain[chain];
    if (
      config.type !== TokenType.XERC20 ||
      registryToken.tokenType !== config.type ||
      !eqOptionalAddress(
        registryToken.collateralAddressOrDenom,
        config.token,
        eqAddressEvm,
      ) ||
      !XERC20_STANDARDS.includes(registryToken.standard)
    ) {
      throw error;
    }
    reused.push({
      chain,
      token: config.token,
      standard: registryToken.standard,
      error,
    });
  }
  for (const { chain, token, standard, error } of reused) {
    warnYellow(
      `Reusing the standard ${standard} of the registry token for the xERC20 token ${token} on ${chain}, as its standard could not be derived: ${formatError(error)}`,
    );
    standards = { ...standards, [chain]: standard };
  }

  // Derive metadata once for all new chains
  const extendedConfigs = await deriveMetadataFromExisting(
    context.multiProvider,
    filteredExistingConfigs,
    filteredExtendedConfigs,
  );

  const registryAddresses = await context.registry.getAddresses();
  const hybridExtension = planWarpRouteHybrids({
    multiProvider: context.multiProvider,
    warpDeployConfig: extendedConfigs,
  });
  let newDeployedContracts: ChainMap<Address> = {};
  const allRejected = new Map<string, Error>();

  if (Object.keys(hybridExtension).length > 0) {
    // Hybrid instances need every new router address before counterpart
    // enrollment and surface wiring, so their extension is route-wide, and so
    // is the resolving of the standards of the new chains: none is deployed
    // before they all are.
    standards = {
      ...standards,
      ...(await deriveOnChainStandards(
        context.multiProvider,
        filteredExtendedConfigs,
      )),
    };
    newDeployedContracts = await executeWarpRouteExtensionDeploy(
      extendedConfigs,
      context.multiProvider,
      context.altVmSigners,
      registryAddresses,
      apiKeys,
    );
  } else {
    // Preserve partial-success retries for ordinary extensions: the standard of
    // a new chain is resolved before its router is deployed, and a lookup that
    // fails fails that chain like its deployment does.
    const deployExtension = async (chain: ChainName) => {
      const chainStandards = await deriveOnChainStandards(
        context.multiProvider,
        { [chain]: filteredExtendedConfigs[chain] },
      );
      const contracts = await executeWarpRouteExtensionDeploy(
        { [chain]: extendedConfigs[chain] },
        context.multiProvider,
        context.altVmSigners,
        registryAddresses,
        apiKeys,
      );
      return { contracts, chainStandards };
    };
    const evmChains = filteredExtendedChains.filter((chain) =>
      isEVMLike(context.multiProvider.getProtocol(chain)),
    );
    const nonEvmChains = filteredExtendedChains.filter(
      (chain) => !isEVMLike(context.multiProvider.getProtocol(chain)),
    );
    const { fulfilled, rejected } = await mapAllSettled(
      evmChains,
      deployExtension,
      (chain) => chain,
    );
    for (const [, { contracts, chainStandards }] of fulfilled) {
      newDeployedContracts = { ...newDeployedContracts, ...contracts };
      standards = { ...standards, ...chainStandards };
    }
    for (const [chain, error] of rejected) {
      errorRed(`Failed to deploy extension to ${chain}: ${formatError(error)}`);
      allRejected.set(chain, error);
    }
    for (const chain of nonEvmChains) {
      try {
        const { contracts, chainStandards } = await deployExtension(chain);
        newDeployedContracts = { ...newDeployedContracts, ...contracts };
        standards = { ...standards, ...chainStandards };
      } catch (error) {
        errorRed(
          `Failed to deploy extension to ${chain}: ${formatError(error)}`,
        );
        allRejected.set(
          chain,
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    }
    if (
      Object.keys(newDeployedContracts).length === 0 &&
      allRejected.size > 0
    ) {
      throw new Error(
        `Extension deployment failed for all chains: ${[...allRejected.keys()].join(', ')}. Re-run to retry.`,
      );
    }
  }

  const mergedRouters = mergeAllRouters(
    filteredExistingConfigs,
    newDeployedContracts,
    filteredWarpCoreConfigByChain,
  );

  const { warpCoreConfig: updatedWarpCoreConfig, addWarpRouteOptions } =
    await getWarpCoreConfig(params, mergedRouters, standards);
  WarpCoreConfigSchema.parse(updatedWarpCoreConfig);

  // Re-add the non compatible chains to the warp core config so that expanding the config
  // to get the proper remote routers and gas config works as expected
  updatedWarpCoreConfig.tokens.push(...nonCompatibleWarpCoreConfigs);

  // Preserve metadata fields from existing config that generateTokenConfigs doesn't include
  // (e.g. logoURI, coinGeckoId, igpTokenAddressOrDenom, scale).
  // Spread order ensures generated fields (address, decimals, connections) take precedence.
  updatedWarpCoreConfig.tokens = updatedWarpCoreConfig.tokens.map((token) => {
    const existingToken = warpCoreConfigByChain[token.chainName];
    return existingToken ? { ...existingToken, ...token } : token;
  });

  // Preserve top-level options if no updates
  if (warpCoreConfig.options) {
    updatedWarpCoreConfig.options = {
      ...warpCoreConfig.options,
      ...updatedWarpCoreConfig.options,
    };
  }

  const warpRouteOptions = params.warpRouteId
    ? { warpRouteId: params.warpRouteId }
    : addWarpRouteOptions;

  // Write the updated artifacts
  await writeDeploymentArtifacts(
    updatedWarpCoreConfig,
    context,
    warpRouteOptions,
  );
  await context.registry.addWarpRouteConfig(
    targetWarpDeployConfig,
    warpRouteOptions,
  );

  if (allRejected.size > 0) {
    throw new Error(
      `Extension deployment failed for chain(s): ${[...allRejected.keys()].join(', ')}. Successfully deployed chains have been saved to registry. Re-run to retry failed chains.`,
    );
  }

  return updatedWarpCoreConfig;
}

type WarpApplyTransactions = {
  txs: ChainMap<ChainTransactions>;
  feeTxs: ChainMap<ChainTransactions>;
  ownershipTxs: ChainMap<ChainTransactions>;
};

/** EVM update planning may deploy contracts, so it must never auto-retry. */
export async function runWarpUpdatePlanning<T>(
  protocolType: ProtocolType,
  runner: () => Promise<T>,
): Promise<T> {
  return isEVMLike(protocolType) ? runner() : retryAsync(runner);
}

// Updates Warp routes with new configurations.
async function updateExistingWarpRoute(
  params: WarpApplyParams,
  apiKeys: ChainMap<string>,
  warpDeployConfig: WarpRouteDeployConfigMailboxRequired,
  warpCoreConfig: WarpCoreConfig,
): Promise<WarpApplyTransactions> {
  logBlue('Updating deployed Warp Routes');
  const { multiProvider, altVmSigners, registry } = params.context;

  const registryAddresses =
    (await registry.getAddresses()) as ChainMap<ChainAddresses>;
  const ccipContractCache = new CCIPContractCache(registryAddresses);
  const contractVerifier = new ContractVerifier(
    multiProvider,
    apiKeys,
    coreBuildArtifact,
    ExplorerLicenseType.MIT,
  );

  const updateTransactions: ChainMap<ChainTransactions> = {};
  const feeUpdateTransactions: ChainMap<ChainTransactions> = {};
  const ownershipTransactions: ChainMap<ChainTransactions> = {};
  const ismUpdateTransactions: ChainMap<ChainTransactions> = {};
  const upgradeTransactions: ChainMap<ChainTransactions> = {};
  const instanceTransactions: ChainMap<ChainTransactions> = {};
  const hookTransactions: ChainMap<ChainTransactions> = {};
  const routerIsmTransactions: ChainMap<ChainTransactions> = {};
  const removingHybridChains = new Set<ChainName>();
  // Hybrid leaves resolved by the per-chain pass. They may be newly deployed
  // and therefore are not readable through the router yet.
  const updatedHybridAddresses: ChainMap<Address> = {};

  // Get all deployed router addresses
  const deployedRoutersAddresses =
    getRouterAddressesFromWarpCoreConfig(warpCoreConfig);

  const expandedWarpDeployConfig = await expandWarpDeployConfig({
    multiProvider,
    warpDeployConfig,
    deployedRoutersAddresses,
  });
  const cctpDomains = await deriveCctpDomains(
    multiProvider,
    expandedWarpDeployConfig,
  );

  await promiseObjAll(
    objMap(expandedWarpDeployConfig, async (chain, config) => {
      const protocolType = multiProvider.getProtocol(chain);
      if (!isWarpApplyCompatibleChain(multiProvider, altVmSigners, chain)) {
        logBlue(`Skipping non-compatible chain ${chain}`);
        return;
      }

      const deployedTokenRoute = deployedRoutersAddresses[chain];
      assert(deployedTokenRoute, `Missing artifacts for ${chain}.`);
      const configWithMailbox: WarpRouteDeployConfigMailboxRequired[string] = {
        ...config,
        mailbox: registryAddresses[chain].mailbox,
      };
      await runWarpUpdatePlanning(protocolType, async () => {
        switch (protocolType) {
          case ProtocolType.Tron:
          case ProtocolType.Ethereum: {
            const evmERC20WarpModule = new EvmWarpModule(
              multiProvider,
              {
                config: configWithMailbox,
                chain,
                addresses: {
                  deployedTokenRoute,
                  ...extractIsmAndHookFactoryAddresses(
                    registryAddresses[chain],
                  ),
                },
              },
              ccipContractCache,
              contractVerifier,
            );
            const {
              upgradeTxs,
              instanceTxs,
              hookTxs,
              ismTxs,
              txs,
              feeTxs,
              ownershipTxs,
              hybridIsm,
              removesDelayedFlowRouter,
            } = await evmERC20WarpModule.updatePhases(
              configWithMailbox,
              undefined,
              cctpDomains,
            );
            updateTransactions[chain] = txs;
            feeUpdateTransactions[chain] = feeTxs;
            ownershipTransactions[chain] = ownershipTxs;
            upgradeTransactions[chain] = upgradeTxs;
            instanceTransactions[chain] = instanceTxs;
            hookTransactions[chain] = hookTxs;
            routerIsmTransactions[chain] = ismTxs;
            if (hybridIsm) updatedHybridAddresses[chain] = hybridIsm;
            if (removesDelayedFlowRouter) removingHybridChains.add(chain);
            break;
          }
          default: {
            const signer = mustGet(altVmSigners, chain);
            const validatedConfig = validateWarpConfigForAltVM(
              configWithMailbox,
              chain,
              protocolType,
            );

            const chainLookup = altVmChainLookup(multiProvider);
            const chainMetadata = chainLookup.getChainMetadata(chain);
            const writer = createWarpTokenWriter(
              chainMetadata,
              chainLookup,
              signer,
            );
            const artifact = warpConfigToArtifact(validatedConfig, chainLookup);
            const artifactToUpdate = {
              artifactState: ArtifactState.DEPLOYED,
              config: artifact.config,
              deployed: { address: deployedTokenRoute },
            };

            const transactions = await writer.update(artifactToUpdate);
            updateTransactions[chain] = transactions;
            break;
          }
        }
      });
    }),
  );

  // Cross-chain pass: DelayedFlowRouterHookIsm instances must be mutually
  // enrolled, which the per-chain pass above cannot do because chain A's
  // enrollment needs chain B's instance address. Runs after every chain has
  // resolved (or deployed) its ISM tree, so the full pairing is known.
  // The resulting transactions use the router's ordinary submitter. Ownership
  // reconciliation stays in the final ownership phase.
  const delayedFlowTargets = await deriveDelayedFlowEnrollmentTargets(
    multiProvider,
    expandedWarpDeployConfig,
    deployedRoutersAddresses,
    updatedHybridAddresses,
  );
  for (const [chain, target] of Object.entries(delayedFlowTargets)) {
    const enrollmentTxs = await buildDelayedFlowEnrollmentTxs({
      chain,
      multiProvider,
      registryAddresses,
      warpRouter: deployedRoutersAddresses[chain],
      target,
      allTargets: delayedFlowTargets,
      reconcileOwnership: false,
    });
    if (enrollmentTxs.length === 0) continue;
    logBlue(
      `Enrolling ${chain} DelayedFlowRouterHookIsm with its remote counterparts`,
    );
    ismUpdateTransactions[chain] = enrollmentTxs;
  }

  const chains = new Set([
    ...Object.keys(upgradeTransactions),
    ...Object.keys(instanceTransactions),
    ...Object.keys(ismUpdateTransactions),
    ...Object.keys(hookTransactions),
    ...Object.keys(routerIsmTransactions),
    ...Object.keys(updateTransactions),
  ]);
  for (const chain of chains) {
    const removingHybrid = removingHybridChains.has(chain);
    updateTransactions[chain] = [
      ...(upgradeTransactions[chain] ?? []),
      ...(instanceTransactions[chain] ?? []),
      ...(ismUpdateTransactions[chain] ?? []),
      ...(removingHybrid ? (routerIsmTransactions[chain] ?? []) : []),
      ...(hookTransactions[chain] ?? []),
      ...(!removingHybrid ? (routerIsmTransactions[chain] ?? []) : []),
      ...(updateTransactions[chain] ?? []),
    ];
  }

  return {
    txs: updateTransactions,
    feeTxs: feeUpdateTransactions,
    ownershipTxs: ownershipTransactions,
  };
}

/**
 * Retrieves a chain submission strategy from the provided filepath.
 * @param submissionStrategyFilepath a filepath to the submission strategy file
 * @returns a formatted submission strategy
 */
export function readChainSubmissionStrategy(
  submissionStrategyFilepath: string,
): ExtendedChainSubmissionStrategy {
  const submissionStrategyFileContent = readYamlOrJson(
    submissionStrategyFilepath.trim(),
  );
  return ExtendedChainSubmissionStrategySchema.parse(
    submissionStrategyFileContent,
  );
}

/**
 * Derives token metadata from existing config and merges it with extended config.
 * @returns The merged Warp route deployment config with token metadata.
 */
async function deriveMetadataFromExisting(
  multiProvider: MultiProvider,
  existingConfigs: WarpRouteDeployConfigMailboxRequired,
  extendedConfigs: WarpRouteDeployConfigMailboxRequired,
): Promise<WarpRouteDeployConfigMailboxRequired> {
  const existingTokenMetadata = await HypERC20Deployer.deriveTokenMetadata(
    multiProvider,
    existingConfigs,
  );

  return objMap(extendedConfigs, (_chain, extendedConfig) => {
    return {
      ...existingTokenMetadata.getMetadataForChain(_chain),
      ...extendedConfig,
    };
  });
}

/**
 * Merges existing router configs with newly deployed router contracts.
 */
function mergeAllRouters(
  existingConfigs: WarpRouteDeployConfigMailboxRequired,
  deployedContractsMap: ChainMap<Address>,
  warpCoreConfigByChain: ChainMap<WarpCoreConfig['tokens'][number]>,
): ChainMap<Address> {
  let result: ChainMap<Address> = {};

  for (const chain of Object.keys(existingConfigs)) {
    result = {
      ...result,
      [chain]: warpCoreConfigByChain[chain].addressOrDenom!,
    };
  }

  return {
    ...result,
    ...deployedContractsMap,
  };
}

function displayWarpDeployPlan(
  deployConfig: WarpRouteDeployConfigMailboxRequired,
) {
  logBlue('\nWarp Route Deployment Plan');
  logGray('==========================');
  log(`📋 Token Standard: ${deployConfig.isNft ? 'ERC721' : 'ERC20'}`);

  const { transformedDeployConfig, transformedIsmConfigs } =
    transformDeployConfigForDisplay(deployConfig);

  log('📋 Warp Route Config:');
  logTable(transformedDeployConfig);
  objMap(transformedIsmConfigs, (chain, ismConfigs) => {
    log(`📋 ${chain} ISM Config(s):`);
    ismConfigs.forEach((ismConfig) => {
      logTable(ismConfig);
    });
  });
}

/* only used for transformIsmForDisplay type-sense */
type IsmDisplayConfig =
  | RoutingIsmConfig // type, owner, ownerOverrides, domain
  | AggregationIsmConfig // type, modules, threshold
  | MultisigIsmConfig // type, validators, threshold
  | OpStackIsmConfig // type, origin, nativeBridge
  | PausableIsmConfig // type, owner, paused, ownerOverrides
  | TrustedRelayerIsmConfig // type, relayer
  | CompositeIsmConfig // type, owner, root (Sealevel-only)
  | RoutingMessageIdMultisigIsmConfig; // type, owner, domains (Sealevel-only)

export function transformDeployConfigForDisplay(
  deployConfig: WarpRouteDeployConfigMailboxRequired,
) {
  const transformedIsmConfigs: Record<ChainName, Record<string, unknown>[]> =
    {};
  const transformedDeployConfig = objMap(deployConfig, (chain, config) => {
    if (config.interchainSecurityModule)
      transformedIsmConfigs[chain] = transformIsmConfigForDisplay(
        config.interchainSecurityModule as IsmDisplayConfig,
      );

    return {
      'NFT?': config.isNft ?? false,
      Type: config.type,
      Owner: config.owner,
      Mailbox: config.mailbox,
      'ISM Config(s)': config.interchainSecurityModule
        ? 'See table(s) below.'
        : 'No ISM config(s) specified.',
    };
  });

  return {
    transformedDeployConfig,
    transformedIsmConfigs,
  };
}

function transformIsmConfigForDisplay(
  ismConfig: IsmDisplayConfig,
): Record<string, unknown>[] {
  const ismConfigs: Record<string, unknown>[] = [];
  switch (ismConfig.type) {
    case IsmType.AGGREGATION:
      ismConfigs.push({
        Type: ismConfig.type,
        Threshold: ismConfig.threshold,
        Modules: 'See table(s) below.',
      });
      ismConfig.modules.forEach((module) => {
        ismConfigs.push(
          ...transformIsmConfigForDisplay(module as IsmDisplayConfig),
        );
      });
      return ismConfigs;
    case IsmType.ROUTING:
      return [
        {
          Type: ismConfig.type,
          Owner: ismConfig.owner,
          'Owner Overrides': ismConfig.ownerOverrides ?? 'Undefined',
          Domains: 'See warp config for domain specification.',
        },
      ];
    case IsmType.FALLBACK_ROUTING:
      return [
        {
          Type: ismConfig.type,
          Owner: ismConfig.owner,
          'Owner Overrides': ismConfig.ownerOverrides ?? 'Undefined',
          Domains: 'See warp config for domain specification.',
        },
      ];
    case IsmType.MERKLE_ROOT_MULTISIG:
      return [
        {
          Type: ismConfig.type,
          Validators: ismConfig.validators,
          Threshold: ismConfig.threshold,
        },
      ];
    case IsmType.MESSAGE_ID_MULTISIG:
      return [
        {
          Type: ismConfig.type,
          Validators: ismConfig.validators,
          Threshold: ismConfig.threshold,
        },
      ];
    case IsmType.OP_STACK:
      return [
        {
          Type: ismConfig.type,
          Origin: ismConfig.origin,
          'Native Bridge': ismConfig.nativeBridge,
        },
      ];
    case IsmType.PAUSABLE:
      return [
        {
          Type: ismConfig.type,
          Owner: ismConfig.owner,
          'Paused ?': ismConfig.paused,
          'Owner Overrides': ismConfig.ownerOverrides ?? 'Undefined',
        },
      ];
    case IsmType.TRUSTED_RELAYER:
      return [
        {
          Type: ismConfig.type,
          Relayer: ismConfig.relayer,
        },
      ];
    case IsmType.COMPOSITE:
      return [
        {
          Type: ismConfig.type,
          Owner: ismConfig.owner,
          Root: 'See table(s) below.',
        },
        ...transformCompositeIsmNodeForDisplay(ismConfig.root),
      ];
    case IsmType.ROUTING_MESSAGE_ID_MULTISIG:
      return [
        {
          Type: ismConfig.type,
          Owner: ismConfig.owner,
          Domains: 'See table(s) below.',
        },
        ...Object.entries(ismConfig.domains).map(([chain, domain]) => ({
          Path: `domains.${chain}`,
          Validators: domain.validators,
          Threshold: domain.threshold,
        })),
      ];
    default:
      return [ismConfig];
  }
}

/**
 * Flattens a routing/fallbackRouting node's domain overrides into display
 * rows, threading `${parentPath}.domains.${chain}` through the recursion so
 * multiple domains' rows (e.g. two different multisig configs) aren't
 * ambiguous once flattened into one table.
 */
function transformCompositeIsmDomainsForDisplay(
  domains: ChainMap<CompositeIsmNodeConfig> | undefined,
  parentPath: string,
): Record<string, unknown>[] {
  if (!domains) return [];
  return Object.entries(domains).flatMap(([chain, sub]) =>
    transformCompositeIsmNodeForDisplay(sub, `${parentPath}.domains.${chain}`),
  );
}

/**
 * Recursively flattens a composite ISM's node tree into display rows, one row
 * per node — mirrors how AGGREGATION recurses into `modules` above. Nested
 * node configs (subIsms, lower/upper, domains) are never printed as raw
 * objects; each becomes its own row via recursion, tagged with its full
 * `Path` (e.g. `root.subIsms[1].domains.ethereum`) so rows that would
 * otherwise collide (two domains, or lower/upper both `test`) stay
 * distinguishable once flattened into one table.
 */
function transformCompositeIsmNodeForDisplay(
  node: CompositeIsmNodeConfig,
  path: string = 'root',
): Record<string, unknown>[] {
  switch (node.type) {
    case CompositeIsmNodeType.AGGREGATION:
      return [
        {
          Path: path,
          Type: node.type,
          Threshold: node.threshold,
          SubIsms: 'See table(s) below.',
        },
        ...node.subIsms.flatMap((sub, i) =>
          transformCompositeIsmNodeForDisplay(sub, `${path}.subIsms[${i}]`),
        ),
      ];
    case CompositeIsmNodeType.AMOUNT_ROUTING:
      return [
        {
          Path: path,
          Type: node.type,
          Threshold: node.threshold,
          Lower: 'See table(s) below.',
          Upper: 'See table(s) below.',
        },
        ...transformCompositeIsmNodeForDisplay(node.lower, `${path}.lower`),
        ...transformCompositeIsmNodeForDisplay(node.upper, `${path}.upper`),
      ];
    case CompositeIsmNodeType.ROUTING:
      return [
        {
          Path: path,
          Type: node.type,
          Domains: node.domains
            ? Object.keys(node.domains).join(', ')
            : 'Undefined',
        },
        ...transformCompositeIsmDomainsForDisplay(node.domains, path),
      ];
    case CompositeIsmNodeType.FALLBACK_ROUTING:
      return [
        {
          Path: path,
          Type: node.type,
          FallbackIsm: node.fallbackIsm,
          Domains: node.domains
            ? Object.keys(node.domains).join(', ')
            : 'Undefined',
        },
        ...transformCompositeIsmDomainsForDisplay(node.domains, path),
      ];
    case CompositeIsmNodeType.TRUSTED_RELAYER:
      return [{ Path: path, Type: node.type, Relayer: node.relayer }];
    case CompositeIsmNodeType.MULTISIG_MESSAGE_ID:
      return [
        {
          Path: path,
          Type: node.type,
          Validators: node.validators,
          Threshold: node.threshold,
        },
      ];
    case CompositeIsmNodeType.TEST:
      return [{ Path: path, Type: node.type, Accept: node.accept }];
    case CompositeIsmNodeType.PAUSABLE:
      return [{ Path: path, Type: node.type, Paused: node.paused }];
    case CompositeIsmNodeType.RATE_LIMITED:
      return [
        {
          Path: path,
          Type: node.type,
          MaxCapacity: node.maxCapacity,
          Mailbox: node.mailbox,
          Recipient: node.recipient ?? 'Undefined',
        },
      ];
    default: {
      // Compile-time exhaustiveness check — but if a new node type is ever
      // added to CompositeIsmNodeConfig without a case here, this must fail
      // loudly at runtime too, not silently print the raw unhandled object.
      const _exhaustive: never = node;
      throw new Error(
        `Unhandled composite ISM node type: ${JSON.stringify(_exhaustive)}`,
      );
    }
  }
}

type AltVmSubmitterFactories = {
  jsonRpc: (
    multiProvider: MultiProvider,
    metadata: SubmitterMetadata,
  ) => Promise<AltVMJsonRpcSubmitter>;
  [CustomTxSubmitterType.IMPERSONATED_ACCOUNT]: (
    multiProvider: MultiProvider,
    metadata: SubmitterMetadata,
  ) => Promise<ITransactionSubmitter>;
  [CustomTxSubmitterType.FILE]: (
    multiProvider: MultiProvider,
    metadata: FileSubmitterConfig,
  ) => AltVMFileSubmitter;
  [TxSubmitterType.ROUTING_SENDER]: SubmitterFactory;
};

function buildAltVmSubmitterFactories({
  protocol,
  chain,
  multiProvider,
  signer,
  resolver,
}: {
  protocol: ProtocolType;
  chain: ChainName;
  multiProvider: MultiProvider;
  signer: AltVM.ISigner<AnnotatedTx, TxReceipt>;
  resolver: SubmitterSignerResolver;
}): AltVmSubmitterFactories {
  return {
    jsonRpc: buildAltVmJsonRpcSubmitterFactory(resolver, signer),
    [CustomTxSubmitterType.IMPERSONATED_ACCOUNT]: (
      _multiProvider: MultiProvider,
      metadata: SubmitterMetadata,
    ) => {
      assert(
        metadata.type === CustomTxSubmitterType.IMPERSONATED_ACCOUNT,
        `Invalid metadata type: ${metadata.type}, expected ${CustomTxSubmitterType.IMPERSONATED_ACCOUNT}`,
      );
      return getProtocolProvider(protocol).createSubmitter(
        multiProvider.getChainMetadata(chain),
        {
          type: SubmitterType.ImpersonatedAccount,
          chain,
          userAddress: metadata.userAddress,
        },
      );
    },
    [CustomTxSubmitterType.FILE]: (
      _multiProvider: MultiProvider,
      metadata: FileSubmitterConfig,
    ) => new AltVMFileSubmitter(signer, metadata),
    [TxSubmitterType.ROUTING_SENDER]: routingSenderSubmitterFactory,
  };
}

/**
 * The signer resolver of the submitters of `chain`. When the chain's
 * submitter is a jsonRpc one with a privateKey or signerUrl, the AltVM chain
 * signer was created from it, so it is reused for it.
 */
function createSubmitterSignerResolver(
  chain: ChainName,
  context: WriteCommandContext,
  chainStrategy: ExtendedSubmissionStrategy | undefined,
): SubmitterSignerResolver {
  const { multiProvider, multiProtocolProvider, altVmSigners } = context;
  const resolver = new SubmitterSignerResolver(
    multiProvider,
    multiProtocolProvider,
  );
  const submitter = chainStrategy?.submitter;
  if (
    isEVMLike(multiProvider.getProtocol(chain)) ||
    submitter?.type !== TxSubmitterType.JSON_RPC
  ) {
    return resolver;
  }
  const keyed = toKeyedJsonRpcSubmitter(submitter);
  if (keyed) {
    resolver.registerAltVmChainSigner(keyed, mustGet(altVmSigners, chain));
  }
  return resolver;
}

/**
 * The CLI-only submitter factories: `file` and the jsonRpc submitter that
 * signs with its own privateKey or signerUrl for EVM chains, and the AltVM submitters of
 * the chain's protocol when it is not EVM.
 */
function buildAdditionalSubmitterFactories(
  chain: ChainName,
  context: WriteCommandContext,
  resolver: SubmitterSignerResolver,
): ProtocolMap<Record<string, SubmitterFactory>> {
  const { multiProvider, altVmSigners } = context;
  const protocol = multiProvider.getProtocol(chain);
  const evmJsonRpcFactory = buildEvmJsonRpcSubmitterFactory(resolver);

  const additionalSubmitterFactories: any = {
    [ProtocolType.Tron]: {
      file: (_multiProvider: MultiProvider, metadata: any) =>
        new EV5FileSubmitter(metadata),
      [TxSubmitterType.JSON_RPC]: evmJsonRpcFactory,
    },
    [ProtocolType.Ethereum]: {
      file: (_multiProvider: MultiProvider, metadata: any) =>
        new EV5FileSubmitter(metadata),
      [TxSubmitterType.JSON_RPC]: evmJsonRpcFactory,
    },
  };

  // Only add non-Ethereum protocol factories if we have an alt VM signer
  if (!isEVMLike(protocol)) {
    const signer = mustGet(altVmSigners, chain);
    additionalSubmitterFactories[protocol] = buildAltVmSubmitterFactories({
      protocol,
      chain,
      multiProvider,
      signer,
      resolver,
    });
  }

  return additionalSubmitterFactories;
}

/**
 * Builds the submitter for fee transactions. Returns undefined when no
 * dedicated fee submitter is configured, so callers fall back to the main
 * submitter.
 */
async function getFeeSubmitterByStrategy<T extends ProtocolType>({
  chain,
  context,
  strategyUrl,
}: {
  chain: ChainName;
  context: WriteCommandContext;
  strategyUrl?: string;
}): Promise<TxSubmitterBuilder<T> | undefined> {
  const { multiProvider, registry } = context;

  if (!strategyUrl) return undefined;

  const submissionStrategy = readChainSubmissionStrategy(strategyUrl)[chain];
  if (!submissionStrategy?.feeSubmitter) return undefined;

  const auxiliaryStrategy: ExtendedSubmissionStrategy = {
    submitter: submissionStrategy.feeSubmitter,
  };
  const resolver = createSubmitterSignerResolver(
    chain,
    context,
    submissionStrategy,
  );
  await assertStrategySigners(
    multiProvider,
    auxiliaryStrategy.submitter,
    resolver,
  );

  return getSubmitterBuilder<T>({
    submissionStrategy: auxiliaryStrategy as SubmissionStrategy,
    multiProvider,
    coreAddressesByChain: await registry.getAddresses(),
    additionalSubmitterFactories: buildAdditionalSubmitterFactories(
      chain,
      context,
      resolver,
    ),
  });
}

type ChainTxPayloads = {
  safePayloads: SafeTxBuilderPayload[];
  feeError?: string;
};

/**
 * True when the submitter materializes its batch into a payload/file artifact
 * (or wraps one) instead of broadcasting transactions live. For these submitters
 * re-running submit() just rebuilds the artifact, so merging fee txs into the
 * main submission is safe and collapses to a single bundle / callRemote. Live
 * broadcasters (e.g. JSON_RPC, Gnosis Safe propose) are excluded so fee failures
 * cannot trigger a retried rebroadcast of already-submitted main txs.
 */
function submitterProducesPayload(
  submitter: ExtendedSubmissionStrategy['submitter'] | undefined,
): boolean {
  if (!submitter) return false;
  switch (submitter.type) {
    case CustomTxSubmitterType.FILE:
    case TxSubmitterType.GNOSIS_TX_BUILDER:
      return true;
    case TxSubmitterType.INTERCHAIN_ACCOUNT:
      return submitterProducesPayload(submitter.internalSubmitter);
    case TxSubmitterType.TIMELOCK_CONTROLLER:
    case TxSubmitterType.ACCESS_MANAGER:
      return submitterProducesPayload(submitter.proposerSubmitter);
    default:
      return false;
  }
}

/**
 * Submits a per-chain batch through the chain's submitter.
 */
function submitChainBatch(
  submitter: TxSubmitterBuilder<ProtocolType>,
  txs: ChainTransactions,
): ReturnType<TxSubmitterBuilder<ProtocolType>['submit']> {
  return submitter.submit(...txs);
}

/**
 * Retries a chain submission with fresh payload/fee-error state per attempt, so
 * a failed attempt's payloads (e.g. an already-built schedule tx) are not
 * duplicated into the result of the attempt that succeeds.
 */
export async function retryChainSubmission(
  runAttempt: (attempt: ChainTxPayloads) => Promise<void>,
  attempts: number,
  baseRetryMs: number,
): Promise<ChainTxPayloads> {
  return retryAsync(
    async () => {
      const attempt: ChainTxPayloads = { safePayloads: [] };
      await runAttempt(attempt);
      return attempt;
    },
    attempts,
    baseRetryMs,
  );
}

/**
 * Self-relays the messages dispatched by the submitted receipts when `--relay`
 * is set and the strategy allows it. Relay errors are logged, not thrown, so a
 * failed relay does not re-run the already broadcast submission.
 *
 * @returns true when a self-relay of any receipt was attempted and failed
 */
async function selfRelayReceipts({
  params,
  config,
  receipts,
}: {
  params: WarpApplyParams;
  config: ExtendedSubmissionStrategy;
  receipts: Awaited<ReturnType<TxSubmitterBuilder<ProtocolType>['submit']>>;
}): Promise<boolean> {
  const canRelay = canSelfRelay(params.selfRelay ?? false, config, receipts);
  if (!canRelay.relay) {
    return false;
  }

  let relayFailed = false;
  for (const txReceipt of canRelay.txReceipts) {
    try {
      await retryAsync(() =>
        runSelfRelay({
          txReceipt,
          multiProvider: params.context.multiProvider,
          registry: params.context.registry,
          successMessage: WarpSendLogs.SUCCESS,
        }),
      );
    } catch (error) {
      warnYellow(
        `Error when self-relaying Warp transaction ${txReceipt.transactionHash}`,
        error,
      );
      relayFailed = true;
    }
  }
  return relayFailed;
}

/**
 * Submits transactions for a single chain and handles receipts/self-relay.
 * Returns Safe TX Builder payloads for main and fee when dedicated submitters produced them,
 * so callers can merge payloads across chains into combined files per chain ID.
 */
export async function submitChainTransactions(
  params: WarpApplyParams,
  chain: ChainName,
  transactions: ChainTransactions,
  feeTxs: ChainTransactions,
  ownershipTxs: ChainTransactions,
  isExtendedChain: boolean,
): Promise<ChainTxPayloads> {
  const protocol = params.context.multiProvider.getProtocol(chain);

  const chainStrategyEntry = params.strategyUrl
    ? readChainSubmissionStrategy(params.strategyUrl)[chain]
    : undefined;
  // A routingSender submitter retries each sender's batch on its own. Extended
  // chains submit their main and ownership txs through the default jsonRpc
  // submitter, but their fee txs through the configured feeSubmitter.
  const submitsThroughRoutingSender =
    (!isExtendedChain &&
      chainStrategyEntry?.submitter.type === TxSubmitterType.ROUTING_SENDER) ||
    chainStrategyEntry?.feeSubmitter?.type === TxSubmitterType.ROUTING_SENDER;

  // Fee-contract-owner txs are merged into the main submission only when there is
  // no dedicated feeSubmitter AND the main submitter materializes a payload/file
  // artifact (e.g. Safe TX Builder, or an ICA wrapping one). For those, merging
  // collapses everything into a single bundle / callRemote and re-running submit()
  // just rebuilds the artifact. When the main submitter broadcasts live (e.g.
  // JSON_RPC), merging would fold fee txs into the retried main submit() so a fee
  // failure could rebroadcast already-mined router txs — instead those fee txs are
  // submitted separately through the isolated try/catch below.
  const hasDedicatedFeeSubmitter = !isNullish(chainStrategyEntry?.feeSubmitter);
  const mergeFeeIntoMain =
    !hasDedicatedFeeSubmitter &&
    feeTxs.length > 0 &&
    submitterProducesPayload(chainStrategyEntry?.submitter);
  const mainTransactions = mergeFeeIntoMain
    ? [...transactions, ...feeTxs]
    : transactions;

  return retryChainSubmission(
    async (attempt) => {
      const { submitter, config } = await getSubmitterByStrategy({
        chain,
        context: params.context,
        strategyUrl: params.strategyUrl,
        isExtendedChain,
      });

      const transactionReceipts =
        mainTransactions.length > 0
          ? await submitChainBatch(submitter, mainTransactions)
          : undefined;

      const { safePayloads: mainSafePayloads, rest: mainReceipts } =
        splitSafeTxBuilderPayloads(transactionReceipts);
      attempt.safePayloads.push(...mainSafePayloads);

      let mainRelayFailed = false;
      if (!isSafeTxBuilderPayload(transactionReceipts)) {
        if (!isEVMLike(protocol)) {
          return;
        }

        if (mainReceipts) {
          const receiptPath = `${params.receiptsDir}/${chain}-${
            submitter.txSubmitterType
          }-${Date.now()}-receipts.json`;
          writeYamlOrJson(receiptPath, mainReceipts);
          logGreen(
            `Transaction receipts for ${protocol} chain ${chain} successfully written to ${receiptPath}`,
          );
        }

        mainRelayFailed = await selfRelayReceipts({
          params,
          config,
          receipts: mainReceipts,
        });
      }

      // Runs whenever fee txs were NOT merged into the main submission: either a
      // dedicated feeSubmitter is configured, or the main submitter broadcasts
      // live (so fee txs are kept out of the retried main submit() and isolated
      // here). Intentionally wrapped in try/catch so a fee failure does NOT bubble
      // up to retryAsync and re-run the main submit block (which would rebroadcast
      // already-submitted main txs); the failure is surfaced as a soft warning via
      // attempt.feeError instead.
      if (!mergeFeeIntoMain && feeTxs.length > 0) {
        try {
          const dedicatedFeeSubmitter = await getFeeSubmitterByStrategy({
            chain,
            context: params.context,
            strategyUrl: params.strategyUrl,
          });
          // Fall back to the main submitter when no dedicated feeSubmitter is
          // configured (live-broadcast strategies that opted out of merging).
          const feeSubmitter = dedicatedFeeSubmitter ?? submitter;
          let feeConfig: ExtendedSubmissionStrategy = config;
          if (dedicatedFeeSubmitter) {
            assert(
              chainStrategyEntry?.feeSubmitter,
              `Missing feeSubmitter strategy for ${chain}`,
            );
            feeConfig = { submitter: chainStrategyEntry.feeSubmitter };
          }
          const { safePayloads: feeSafePayloads, rest: feeReceipts } =
            splitSafeTxBuilderPayloads(
              await submitChainBatch(feeSubmitter, feeTxs),
            );
          attempt.safePayloads.push(...feeSafePayloads);
          if (feeReceipts && isEVMLike(protocol)) {
            const feeReceiptPath = `${params.receiptsDir}/${chain}-fee-${Date.now()}-receipts.json`;
            writeYamlOrJson(feeReceiptPath, feeReceipts);
            logGreen(
              `Fee transaction receipts for ${protocol} chain ${chain} successfully written to ${feeReceiptPath}`,
            );
            await selfRelayReceipts({
              params,
              config: feeConfig,
              receipts: feeReceipts,
            });
          }
        } catch (error) {
          attempt.feeError =
            error instanceof Error ? error.message : String(error);
          warnYellow(
            `Error when submitting fee transactions for ${chain}`,
            error,
          );
        }
      }

      // Submit ownership txs last so the main batch (including router-owner calls
      // such as setFeeRecipient) and the fee-contract txs execute before
      // ownership changes.
      if (ownershipTxs.length > 0) {
        const { safePayloads: ownershipSafePayloads, rest: ownershipReceipts } =
          splitSafeTxBuilderPayloads(
            await submitChainBatch(submitter, ownershipTxs),
          );
        attempt.safePayloads.push(...ownershipSafePayloads);
        if (ownershipReceipts && isEVMLike(protocol)) {
          const ownershipReceiptPath = `${params.receiptsDir}/${chain}-ownership-${Date.now()}-receipts.json`;
          writeYamlOrJson(ownershipReceiptPath, ownershipReceipts);
          logGreen(
            `Ownership transaction receipts for ${protocol} chain ${chain} successfully written to ${ownershipReceiptPath}`,
          );
          // Relaying the ownership transfer before the main messages are
          // delivered would leave those messages without the owner's authority.
          if (mainRelayFailed) {
            warnYellow(
              `Skipping self-relay of ownership transactions for ${chain} because the self-relay of its main transactions failed`,
            );
          } else {
            await selfRelayReceipts({
              params,
              config,
              receipts: ownershipReceipts,
            });
          }
        }
      }
    },
    // Re-running a routingSender submission would re-submit the txs of the
    // senders already submitted.
    submitsThroughRoutingSender ? 1 : 5, // attempts
    100, // baseRetryMs
  );
}

/**
 * Submits a set of transactions to the specified chain and outputs transaction receipts
 */
async function submitWarpApplyTransactions(
  params: WarpApplyParams,
  updateTransactions: ChainMap<ChainTransactions>,
  feeUpdateTransactions: ChainMap<ChainTransactions> = {},
  ownershipUpdateTransactions: ChainMap<ChainTransactions> = {},
): Promise<void> {
  const { extendedChains } = getWarpRouteExtensionDetails(
    params.warpCoreConfig,
    params.warpDeployConfig,
  );

  // Group chains by protocol type for appropriate parallelization
  // EVM chains can run in parallel (each chain has an independent nonce)
  // Non-EVM chains (e.g., Cosmos) must run sequentially because when the same
  // private key is used across multiple chains, parallel tx submission causes
  // sequence number conflicts (both txs query sequence N, one succeeds with N,
  // the other fails expecting N+1)
  const allChains = new Set([
    ...Object.keys(updateTransactions),
    ...Object.keys(feeUpdateTransactions),
    ...Object.keys(ownershipUpdateTransactions),
  ]);
  const chains = [...allChains];
  const evmChains = chains.filter((chain) =>
    isEVMLike(params.context.multiProvider.getProtocol(chain)),
  );
  const nonEvmChains = chains.filter(
    (chain) => !isEVMLike(params.context.multiProvider.getProtocol(chain)),
  );

  const failures: string[] = [];
  const feeFailures: string[] = [];
  const isExtended = (chain: string) => extendedChains.includes(chain);
  const allPayloads: SafeTxBuilderPayload[] = [];

  const collectPayloads = (
    { safePayloads, feeError }: ChainTxPayloads,
    chain: string,
  ) => {
    allPayloads.push(...safePayloads);
    if (feeError) feeFailures.push(`${chain}: ${feeError}`);
  };

  // Submit EVM chains in parallel (they have independent signers)
  if (evmChains.length > 0) {
    const { fulfilled, rejected } = await mapAllSettled(
      evmChains,
      (chain) =>
        submitChainTransactions(
          params,
          chain,
          updateTransactions[chain] ?? [],
          feeUpdateTransactions[chain] ?? [],
          ownershipUpdateTransactions[chain] ?? [],
          isExtended(chain),
        ),
      (chain) => chain,
    );

    for (const [chain, error] of rejected) {
      rootLogger.debug(
        `Error in submitWarpApplyTransactions for ${chain}`,
        error,
      );
      errorRed(
        `Failed to submit warp apply transactions for ${chain}: ${error.message}`,
      );
      failures.push(chain);
    }
    for (const [chain, payloads] of fulfilled) collectPayloads(payloads, chain);
  }

  // Submit non-EVM chains sequentially (they may share signers)
  for (const chain of nonEvmChains) {
    try {
      collectPayloads(
        await submitChainTransactions(
          params,
          chain,
          updateTransactions[chain] ?? [],
          feeUpdateTransactions[chain] ?? [],
          ownershipUpdateTransactions[chain] ?? [],
          isExtended(chain),
        ),
        chain,
      );
    } catch (e) {
      const errorMessage = e instanceof Error ? e.message : String(e);
      rootLogger.debug(`Error in submitWarpApplyTransactions for ${chain}`, e);
      errorRed(
        `Failed to submit warp apply transactions for ${chain}: ${errorMessage}`,
      );
      failures.push(chain);
    }
  }

  // Write whatever Safe payloads succeeded before surfacing any chain failures,
  // so a partial success (e.g. chain A ok, chain B failed) doesn't lose chain A's bundle.
  writeCombinedBundles(params.receiptsDir, allPayloads);

  if (failures.length > 0) {
    throw new Error(
      `Warp apply transaction submission failed for chain(s): ${failures.join(', ')}`,
    );
  }

  if (feeFailures.length > 0) {
    warnYellow(
      `Fee transaction submission failed for the following chain(s) — main transactions were NOT affected:\n${feeFailures.join('\n')}`,
    );
  }
}

/**
 * The submission strategy getSubmitterByStrategy builds the submitter of
 * `chain` from: the chain's entry of the strategy file, or the default
 * jsonRpc submitter without one and for an extended chain.
 */
function getChainSubmissionStrategy({
  chain,
  strategyUrl,
  isExtendedChain,
}: {
  chain: ChainName;
  strategyUrl?: string;
  isExtendedChain?: boolean;
}): ExtendedSubmissionStrategy {
  const defaultSubmitter: ExtendedSubmissionStrategy = {
    submitter: {
      chain,
      type: TxSubmitterType.JSON_RPC,
    },
  };

  // if the requested chain is not defined in the config, transaction submission will crash
  const submissionStrategy: ExtendedSubmissionStrategy | undefined =
    strategyUrl && !isExtendedChain
      ? readChainSubmissionStrategy(strategyUrl)[chain]
      : defaultSubmitter;

  return submissionStrategy ?? defaultSubmitter;
}

/**
 * Asserts the signers of the submitter getSubmitterByStrategy builds for
 * `chain` (see assertStrategySigners), for the commands that deploy before
 * they submit, so that a signer error aborts them before anything is sent.
 */
export async function assertSubmitterStrategySigners({
  chain,
  context,
  strategyUrl,
}: {
  chain: ChainName;
  context: WriteCommandContext;
  strategyUrl?: string;
}): Promise<void> {
  const strategy = getChainSubmissionStrategy({ chain, strategyUrl });
  await assertStrategySigners(
    context.multiProvider,
    strategy.submitter,
    createSubmitterSignerResolver(chain, context, strategy),
  );
}

/**
 * Helper function to get warp apply specific submitter.
 *
 * @returns the warp apply submitter
 */
export async function getSubmitterByStrategy<T extends ProtocolType>({
  chain,
  context,
  strategyUrl,
  isExtendedChain,
}: {
  chain: ChainName;
  context: WriteCommandContext;
  strategyUrl?: string;
  isExtendedChain?: boolean;
}): Promise<{
  submitter: TxSubmitterBuilder<T>;
  config: ExtendedSubmissionStrategy;
}> {
  const { multiProvider, registry } = context;

  const strategyToUse = getChainSubmissionStrategy({
    chain,
    strategyUrl,
    isExtendedChain,
  });
  const resolver = createSubmitterSignerResolver(chain, context, strategyToUse);
  await assertStrategySigners(multiProvider, strategyToUse.submitter, resolver);

  return {
    submitter: await getSubmitterBuilder<T>({
      submissionStrategy: strategyToUse as SubmissionStrategy, // TODO: fix this
      multiProvider,
      coreAddressesByChain: await registry.getAddresses(),
      additionalSubmitterFactories: buildAdditionalSubmitterFactories(
        chain,
        context,
        resolver,
      ),
    }),
    config: strategyToUse,
  };
}

type CombineRouteConfig = {
  id: string;
  coreConfig: WarpCoreConfig;
  deployConfig: WarpRouteDeployConfig;
};

type CanonicalWholeTokenRatio = {
  numerator: bigint;
  denominator: bigint;
};

function formatScaleForLogs(
  scale: WarpCoreConfig['tokens'][number]['scale'],
): string {
  if (!scale) return '1';
  const normalizedScale = normalizeScale(scale);
  if (normalizedScale.denominator === 1n) {
    return normalizedScale.numerator.toString();
  }
  return `${normalizedScale.numerator}/${normalizedScale.denominator}`;
}

function getCanonicalWholeTokenRatio(
  token: WarpCoreConfig['tokens'][number],
): CanonicalWholeTokenRatio {
  const normalizedScale = normalizeScale(token.scale);
  const oneTokenBaseUnits = 10n ** BigInt(token.decimals);
  return {
    numerator: oneTokenBaseUnits * normalizedScale.numerator,
    denominator: normalizedScale.denominator,
  };
}

function assertCombineRoutesAreValid(routes: CombineRouteConfig[]): void {
  for (const route of routes) {
    const invalidDeployChains = Object.entries(route.deployConfig)
      .filter(([, chainConfig]) => !isCrossCollateralTokenConfig(chainConfig))
      .map(([chain]) => chain);
    assert(
      invalidDeployChains.length === 0,
      `Route "${route.id}" contains non-CrossCollateralRouter deploy configs for chain(s): ${invalidDeployChains.join(', ')}`,
    );

    const invalidCoreTokens = route.coreConfig.tokens.filter(
      (token) => !TOKEN_CROSS_COLLATERAL_STANDARDS.has(token.standard),
    );
    assert(
      invalidCoreTokens.length === 0,
      `Route "${route.id}" contains non-CrossCollateralRouter warp config token(s): ${invalidCoreTokens
        .map((token) => `${token.chainName}:${token.addressOrDenom}`)
        .join(', ')}`,
    );
  }

  const tokensByChain = new Map<
    string,
    Array<{ routeId: string; token: WarpCoreConfig['tokens'][number] }>
  >();
  for (const route of routes) {
    for (const token of route.coreConfig.tokens) {
      const chainTokens = tokensByChain.get(token.chainName) ?? [];
      chainTokens.push({ routeId: route.id, token });
      tokensByChain.set(token.chainName, chainTokens);
    }
  }

  for (const [chainName, chainTokens] of tokensByChain.entries()) {
    if (chainTokens.length <= 1) continue;

    const [base, ...rest] = chainTokens;
    const baseRatio = getCanonicalWholeTokenRatio(base.token);

    for (const candidate of rest) {
      const candidateRatio = getCanonicalWholeTokenRatio(candidate.token);
      const isCompatible =
        baseRatio.numerator * candidateRatio.denominator ===
        candidateRatio.numerator * baseRatio.denominator;

      assert(
        isCompatible,
        `Incompatible decimals/scale on chain "${chainName}" between route "${base.routeId}" (${base.token.symbol}, decimals=${base.token.decimals}, scale=${formatScaleForLogs(base.token.scale)}) and route "${candidate.routeId}" (${candidate.token.symbol}, decimals=${candidate.token.decimals}, scale=${formatScaleForLogs(candidate.token.scale)}).`,
      );
    }
  }
}

/**
 * Combines multiple warp routes into a single merged WarpCoreConfig and updates
 * each route's deploy config with cross-route crossCollateralRouters.
 */
export async function runWarpRouteCombine({
  context,
  routeIds,
  outputWarpRouteId,
}: {
  context: WriteCommandContext;
  routeIds: string[];
  outputWarpRouteId: string;
}): Promise<void> {
  assert(routeIds.length >= 2, 'At least 2 route IDs are required to combine');
  assert(
    routeIds.every((id) => id.length > 0),
    'Route IDs must be non-empty strings',
  );
  assert(
    new Set(routeIds).size === routeIds.length,
    'Duplicate route IDs are not allowed',
  );

  // 1. Read each route's WarpCoreConfig and deploy config
  const routes: CombineRouteConfig[] = [];

  for (const id of routeIds) {
    const coreConfig = await context.registry.getWarpRoute(id);
    assert(coreConfig, `Warp route "${id}" not found in registry`);
    const deployConfigRaw = await context.registry.getWarpDeployConfig(id);
    const deployConfig = WarpRouteDeployConfigSchema.parse(deployConfigRaw);
    routes.push({
      id,
      coreConfig,
      deployConfig,
    });
  }

  assertCombineRoutesAreValid(routes);

  // 2. For each route, update crossCollateralRouters with routers from other routes
  for (const route of routes) {
    for (const [chain, chainConfig] of Object.entries(
      route.deployConfig,
    ) as Array<[string, HypTokenRouterConfig]>) {
      if (!isCrossCollateralTokenConfig(chainConfig)) continue;

      const crossCollateralRouters: Record<string, Set<string>> = {};

      // Look at all OTHER routes
      for (const otherRoute of routes) {
        if (otherRoute.id === route.id) continue;

        // For each token in the other route, add its router to this route's crossCollateralRouters
        for (const otherToken of otherRoute.coreConfig.tokens) {
          const otherDomain = context.multiProvider
            .getDomainId(otherToken.chainName)
            .toString();
          assert(
            otherToken.addressOrDenom,
            `CrossCollateralRouter token missing addressOrDenom on ${otherToken.chainName}`,
          );
          const otherRouter = addressToBytes32(otherToken.addressOrDenom);

          crossCollateralRouters[otherDomain] ??= new Set();
          crossCollateralRouters[otherDomain].add(otherRouter);
        }
      }

      const reconciledEnrolledRouters = Object.fromEntries(
        Object.entries(crossCollateralRouters).map(([domain, routers]) => [
          domain,
          [...routers],
        ]),
      );

      const routersRemovedByCombine = Object.entries(
        chainConfig.crossCollateralRouters ?? {},
      ).reduce((acc, [domain, routers]) => {
        const enrolledAfterCombine = new Set(
          reconciledEnrolledRouters[domain] ?? [],
        );
        return (
          acc +
          routers.filter((router) => !enrolledAfterCombine.has(router)).length
        );
      }, 0);

      if (routersRemovedByCombine > 0) {
        warnYellow(
          `Combining route "${route.id}" on chain "${chain}" will remove ${routersRemovedByCombine} enrolled router(s) not present in --routes. They will be unenrolled on next "warp apply".`,
        );
      }

      chainConfig.crossCollateralRouters =
        Object.keys(reconciledEnrolledRouters).length > 0
          ? reconciledEnrolledRouters
          : undefined;
    }

    // Write updated deploy config back
    await context.registry.addWarpRouteConfig(route.deployConfig, {
      warpRouteId: route.id,
    });
    log(`Updated deploy config for route "${route.id}"`);
  }

  // 3. Create merged WarpCoreConfig with all tokens
  const mergedConfig: WarpCoreConfig = { tokens: [] };
  const seenTokens = new Set<string>();

  for (const route of routes) {
    for (const token of route.coreConfig.tokens) {
      const key = `${token.chainName}:${token.addressOrDenom}`;
      assert(
        !seenTokens.has(key),
        `Duplicate token ${key} across input routes`,
      );
      seenTokens.add(key);
      mergedConfig.tokens.push({ ...token, connections: [] });
    }
  }

  // Full mesh connections (every token → every other token)
  fullyConnectTokens(mergedConfig, context.multiProvider);

  // 4. Write merged WarpCoreConfig
  const mergedId = outputWarpRouteId;
  await context.registry.addWarpRoute(mergedConfig, { warpRouteId: mergedId });

  logGreen(`✅ Combined ${routes.length} routes into "${mergedId}"`);
  log(
    `Run "warp apply" for each route to apply on-chain enrollment:\n${routes.map((r) => `  hyperlane warp apply --warp-route-id ${r.id}`).join('\n')}`,
  );
}
