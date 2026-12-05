import { BigNumber, ethers } from 'ethers';
import { join } from 'path';
import YAML from 'yaml';
import { z } from 'zod';

import {
  KeyFunderConfigSchema,
  assertCosmosAddressPrefix,
} from '@hyperlane-xyz/keyfunder';
import { DEFAULT_GITHUB_REGISTRY } from '@hyperlane-xyz/registry';
import { assert, isAddressEvm } from '@hyperlane-xyz/utils';

import { Contexts } from '../../config/contexts.js';
import { DockerImageRepos } from '../../config/docker.js';
import inventoryRebalancerAddresses from '../../config/inventoryRebalancer.json' with { type: 'json' };
import quoteSubmitterAddresses from '../../config/quotesubmitter.json' with { type: 'json' };
import rebalancerAddresses from '../../config/rebalancer.json' with { type: 'json' };
import { getChain, getEnvAddresses } from '../../config/registry.js';
import stableswapInventoryRebalancerAddresses from '../../config/stableswapInventoryRebalancer.json' with { type: 'json' };
import { getAgentConfig } from '../../scripts/agent-utils.js';
import { getEnvironmentConfig } from '../../scripts/core-utils.js';
import { relayerAddresses } from '../agents/key-utils.js';
import { AgentContextConfig } from '../config/agent/agent.js';
import { DeployEnvironment } from '../config/deploy-environment.js';
import { EnvironmentConfig } from '../config/environment.js';
import { DEFAULT_SWEEP_ADDRESS, KeyFunderConfig } from '../config/funding.js';
import { FundableRole, Role } from '../roles.js';
import { NODE_SERVICE_NAMES } from '../utils/consts.js';
import { HelmManager } from '../utils/helm.js';
import {
  getInfraPath,
  isCosmosProtocolChain,
  isEthereumProtocolChain,
} from '../utils/utils.js';

const RC_FUNDING_DISCOUNT_NUMERATOR = BigNumber.from(2);
const RC_FUNDING_DISCOUNT_DENOMINATOR = BigNumber.from(10);

const CONTEXT_VALUES = new Set<string>(Object.values(Contexts));

function isContextValue(value: string): value is Contexts {
  return CONTEXT_VALUES.has(value);
}

type RoleAddresses = Partial<
  Record<DeployEnvironment, Partial<Record<Contexts, string>>>
>;

// Chains to sweep excess funds from (must match fund-keys-from-deployer.ts)
const CHAINS_TO_SWEEP = new Set([
  'arbitrum',
  'avalanche',
  'base',
  'bsc',
  'celo',
  'ethereum',
  'fraxtal',
  'hyperevm',
  'ink',
  'linea',
  'mitosis',
  'optimism',
  'polygon',
  'soneium',
  'unichain',
]);

export class KeyFunderHelmManager extends HelmManager {
  readonly helmReleaseName: string = 'key-funder';
  readonly helmChartPath: string = join(getInfraPath(), './helm/key-funder/');

  constructor(
    readonly config: KeyFunderConfig<string[]>,
    readonly agentConfig: AgentContextConfig,
    readonly registryCommit: string,
    // Per-context chain allowlist for relayer funding. If set for a context,
    // only those chains will be funded for that context's relayer.
    private readonly contextRelayerChains: Partial<
      Record<Contexts, string[]>
    > = {},
  ) {
    super();
  }

  static forEnvironment(
    environment: DeployEnvironment,
    registryCommit: string,
  ): KeyFunderHelmManager {
    const envConfig = getEnvironmentConfig(environment);
    const keyFunderConfig = getKeyFunderConfig(envConfig);
    const agentConfig = getAgentConfig(Contexts.Hyperlane, environment);

    const contextRelayerChains: Partial<Record<Contexts, string[]>> = {};
    for (const [contextStr, roles] of Object.entries(
      keyFunderConfig.contextsAndRolesToFund,
    )) {
      if (!isContextValue(contextStr) || !roles?.includes(Role.Relayer)) {
        continue;
      }
      try {
        const ctxAgentConfig = getAgentConfig(contextStr, environment);
        contextRelayerChains[contextStr] = ctxAgentConfig.contextChainNames[
          Role.Relayer
        ].filter(
          (chain) =>
            isEthereumProtocolChain(chain) || isCosmosProtocolChain(chain),
        );
      } catch {
        // context may not have an agent config in this environment
      }
    }

    return new KeyFunderHelmManager(
      keyFunderConfig,
      agentConfig,
      registryCommit,
      contextRelayerChains,
    );
  }

  get namespace() {
    return this.config.namespace;
  }

  async helmValues() {
    const registryUri = `${DEFAULT_GITHUB_REGISTRY}/tree/${this.registryCommit}`;
    const keyfunderConfig = this.generateKeyfunderYaml();
    const cosmosChains = this.getConfiguredCosmosChains();

    return {
      cronjob: {
        schedule: this.config.cronSchedule,
      },
      hyperlane: {
        runEnv: this.agentConfig.runEnv,
        chains: [...this.getEthereumChains(), ...cosmosChains],
        cosmosChains,
        registryUri,
        keyfunderConfig,
        chainsToSkip: this.config.chainsToSkip,
        skipIgpClaim: false,
        prometheusPushGateway: this.config.prometheusPushGateway,
      },
      image: {
        repository: DockerImageRepos.NODE_SERVICES,
        tag: this.config.docker.tag,
      },
      serviceName: NODE_SERVICE_NAMES.KEYFUNDER,
    };
  }

  private getEthereumChains(): string[] {
    return this.agentConfig.environmentChainNames.filter((chain) =>
      isEthereumProtocolChain(chain),
    );
  }

  private getConfiguredCosmosChains(): string[] {
    const configuredCosmos = this.config.cosmosRoleAddresses;
    if (!configuredCosmos) {
      return [];
    }

    return this.agentConfig.environmentChainNames.filter((chain) => {
      if (this.config.chainsToSkip?.includes(chain)) return false;
      if (!isCosmosProtocolChain(chain)) return false;
      const chainContexts = configuredCosmos[chain];
      if (!chainContexts) return false;
      return Object.values(chainContexts).some(
        (roleMap) => roleMap && Object.values(roleMap).some(Boolean),
      );
    });
  }

  private getChainDecimals(chain: string): number {
    return (
      this.config.erc20GasTokens?.[chain]?.decimals ??
      getChain(chain).nativeToken?.decimals ??
      (isCosmosProtocolChain(chain) ? 6 : 18)
    );
  }

  private generateKeyfunderYaml(): string {
    const environment = this.agentConfig.runEnv;
    const chains: Record<string, ChainYamlConfig> = {};
    const envAddresses = getEnvAddresses(environment);

    const cosmosChains = this.getConfiguredCosmosChains();
    const roles = this.buildRoleConfigs(environment, cosmosChains);

    for (const chain of [...this.getEthereumChains(), ...cosmosChains]) {
      if (this.config.chainsToSkip?.includes(chain)) continue;

      const isCosmos = isCosmosProtocolChain(chain);
      const chainConfig: ChainYamlConfig = {};
      const erc20GasToken = this.config.erc20GasTokens?.[chain];
      if (erc20GasToken) {
        assert(
          !isCosmos,
          `erc20GasTokens is not supported on Cosmos chain ${chain}`,
        );
        chainConfig.erc20GasToken = erc20GasToken;
      }

      const balances = this.getBalancesForChain(chain, roles, isCosmos);
      if (Object.keys(balances).length > 0) {
        chainConfig.balances = balances;
      }

      const igpAddress = envAddresses[chain]?.interchainGasPaymaster;
      const igpThreshold = this.getIgpClaimThreshold(chain);
      if (igpAddress && igpThreshold && Number(igpThreshold) > 0) {
        chainConfig.igp = {
          address: igpAddress,
          claimThreshold: igpThreshold,
        };
      }

      const override = this.config.sweepOverrides?.[chain];
      const shouldSweepEvm =
        !isCosmos &&
        this.config.sweepEnabled !== false &&
        CHAINS_TO_SWEEP.has(chain);
      const shouldSweepCosmos =
        isCosmos &&
        this.config.sweepEnabled !== false &&
        Boolean(override?.sweepAddress) &&
        Boolean(this.config.lowUrgencyKeyFunderBalances?.[chain]);

      if (shouldSweepEvm || shouldSweepCosmos) {
        const sweepThreshold = this.config.lowUrgencyKeyFunderBalances?.[chain];
        if (!sweepThreshold) {
          throw new Error(`Sweep threshold is missing for chain ${chain}`);
        }
        const thresholdNum = Number(sweepThreshold);
        if (!Number.isFinite(thresholdNum) || thresholdNum <= 0) {
          throw new Error(`Sweep threshold is invalid for chain ${chain}`);
        }

        let sweepAddress: string;
        if (isCosmos) {
          assert(
            override?.sweepAddress,
            `Cosmos sweep requires an explicit sweepOverrides.${chain}.sweepAddress`,
          );
          const expectedPrefix = getChain(chain).bech32Prefix;
          assert(
            expectedPrefix,
            `Missing bech32Prefix in metadata for Cosmos chain ${chain}`,
          );
          assertCosmosAddressPrefix(
            override.sweepAddress,
            expectedPrefix,
            chain,
          );
          sweepAddress = override.sweepAddress;
        } else {
          const candidateSweepAddress =
            override?.sweepAddress ?? DEFAULT_SWEEP_ADDRESS;
          assert(
            isAddressEvm(candidateSweepAddress),
            `Invalid EVM sweep address "${candidateSweepAddress}" for chain ${chain}`,
          );
          sweepAddress = candidateSweepAddress;
        }

        chainConfig.sweep = {
          enabled: true,
          address: sweepAddress,
          threshold: sweepThreshold,
          targetMultiplier: override?.targetMultiplier ?? 1.5,
          triggerMultiplier: override?.triggerMultiplier ?? 2.0,
        };
      }

      if (Object.keys(chainConfig).length > 0) {
        chains[chain] = chainConfig;
      }
    }

    const config = {
      version: '1' as const,
      roles,
      chains,
      metrics: {
        jobName: `keyfunder-${environment}`,
        labels: {
          environment,
        },
      },
      chainsToSkip: this.config.chainsToSkip,
    };

    const validationResult = KeyFunderConfigSchema.safeParse(config);
    if (!validationResult.success) {
      throw new Error(
        `Invalid keyfunder config: ${z.prettifyError(validationResult.error)}`,
      );
    }

    return YAML.stringify(validationResult.data);
  }

  private buildRoleConfigs(
    environment: DeployEnvironment,
    cosmosChains: string[],
  ): Record<string, RoleYamlConfig> {
    const roleConfigs: Record<string, RoleYamlConfig> = {};
    const contextsAndRoles = this.config.contextsAndRolesToFund;

    for (const [contextStr, roles] of Object.entries(contextsAndRoles)) {
      if (!isContextValue(contextStr) || !roles) continue;

      for (const role of roles) {
        const evmAddress = this.getAddressForRole(
          environment,
          contextStr,
          role,
        );
        const chainAddresses: Record<string, string> = {};

        for (const cosmosChain of cosmosChains) {
          const cosmosAddr =
            this.config.cosmosRoleAddresses?.[cosmosChain]?.[contextStr]?.[
              role
            ];
          if (!cosmosAddr) continue;

          const expectedPrefix = getChain(cosmosChain).bech32Prefix;
          assert(
            expectedPrefix,
            `Missing bech32Prefix in metadata for Cosmos chain ${cosmosChain}`,
          );
          assertCosmosAddressPrefix(cosmosAddr, expectedPrefix, cosmosChain);
          chainAddresses[cosmosChain] = cosmosAddr;
        }

        const hasCosmosAddresses = Object.keys(chainAddresses).length > 0;
        if (!evmAddress && !hasCosmosAddresses) {
          throw new Error(
            `No address found for role ${role} in context ${contextStr} for environment ${environment}. ` +
              `Ensure the role is configured in the appropriate addresses file.`,
          );
        }

        const roleName = `${contextStr}-${role}`;
        roleConfigs[roleName] = {
          ...(evmAddress ? { address: evmAddress } : {}),
          ...(hasCosmosAddresses ? { chainAddresses } : {}),
        };
      }
    }

    return roleConfigs;
  }

  private getBalancesForChain(
    chain: string,
    roleConfigs: Record<string, RoleYamlConfig>,
    isCosmos: boolean,
  ): Record<string, string> {
    const balances: Record<string, string> = {};
    const contextsAndRoles = this.config.contextsAndRolesToFund;

    for (const [contextStr, roles] of Object.entries(contextsAndRoles)) {
      if (!isContextValue(contextStr) || !roles) continue;

      for (const role of roles) {
        if (role === Role.Relayer) {
          const allowedChains = this.contextRelayerChains[contextStr];
          if (allowedChains && !allowedChains.includes(chain)) continue;
        }

        const roleName = `${contextStr}-${role}`;
        const roleConfig = roleConfigs[roleName];
        if (!roleConfig) continue;

        const targetAddress = isCosmos
          ? roleConfig.chainAddresses?.[chain]
          : (roleConfig.chainAddresses?.[chain] ?? roleConfig.address);
        if (!targetAddress) continue;

        const desiredBalance = this.getDesiredBalanceForRole(chain, role);
        if (desiredBalance && desiredBalance !== '0') {
          const adjustedBalance =
            contextStr === Contexts.ReleaseCandidate
              ? this.applyRcDiscount(desiredBalance, chain)
              : desiredBalance;
          balances[roleName] = adjustedBalance;
        }
      }
    }

    return balances;
  }

  private getAddressForRole(
    environment: DeployEnvironment,
    context: Contexts,
    role: FundableRole,
  ): string | undefined {
    const envAddresses = this.getRoleAddresses(role);
    return envAddresses?.[environment]?.[context];
  }

  private getRoleAddresses(role: FundableRole): RoleAddresses | undefined {
    switch (role) {
      case Role.Relayer:
        return relayerAddresses;
      case Role.Rebalancer:
        return rebalancerAddresses;
      case Role.InventoryRebalancer:
        return inventoryRebalancerAddresses;
      case Role.QuoteSubmitter:
        return quoteSubmitterAddresses;
      case Role.StableswapInventoryRebalancer:
        return stableswapInventoryRebalancerAddresses;
      default:
        return undefined;
    }
  }

  private getDesiredBalanceForRole(
    chain: string,
    role: FundableRole,
  ): string | undefined {
    switch (role) {
      case Role.Relayer:
        return this.config.desiredBalancePerChain[chain];
      case Role.Rebalancer:
        return this.config.desiredRebalancerBalancePerChain?.[chain];
      case Role.InventoryRebalancer:
        return this.config.desiredInventoryRebalancerBalancePerChain?.[chain];
      case Role.QuoteSubmitter:
        return this.config.desiredQuoteSubmitterBalancePerChain?.[chain];
      case Role.StableswapInventoryRebalancer:
        return this.config
          .desiredStableswapInventoryRebalancerBalancePerChain?.[chain];
      default:
        return undefined;
    }
  }

  private getIgpClaimThreshold(chain: string): string | undefined {
    const explicitThreshold = this.config.igpClaimThresholdPerChain?.[chain];
    if (explicitThreshold) {
      return explicitThreshold;
    }

    const desiredRelayerBalance = this.config.desiredBalancePerChain?.[chain];
    if (!desiredRelayerBalance) {
      return undefined;
    }

    // Default threshold is 20% of relayer desired balance, scaled to native decimals.
    const decimals = this.getChainDecimals(chain);
    return ethers.utils.formatUnits(
      ethers.utils.parseUnits(desiredRelayerBalance, decimals).div(5),
      decimals,
    );
  }

  private applyRcDiscount(balance: string, chain: string): string {
    const decimals = this.getChainDecimals(chain);
    const discountedBalance = ethers.utils
      .parseUnits(balance, decimals)
      .mul(RC_FUNDING_DISCOUNT_NUMERATOR)
      .div(RC_FUNDING_DISCOUNT_DENOMINATOR);
    return ethers.utils.formatUnits(discountedBalance, decimals);
  }
}

interface RoleYamlConfig {
  address?: string;
  chainAddresses?: Record<string, string>;
}

interface ChainYamlConfig {
  erc20GasToken?: { address: string; decimals: number };
  balances?: Record<string, string>;
  igp?: {
    address: string;
    claimThreshold: string;
  };
  sweep?: {
    enabled: boolean;
    address: string;
    threshold: string;
    targetMultiplier: number;
    triggerMultiplier: number;
  };
}

export function getKeyFunderConfig(
  coreConfig: EnvironmentConfig,
): KeyFunderConfig<string[]> {
  const keyFunderConfig = coreConfig.keyFunderConfig;
  if (!keyFunderConfig) {
    throw new Error(
      `Environment ${coreConfig.environment} does not have a KeyFunderConfig config`,
    );
  }
  return keyFunderConfig;
}
