import {
  AltVM,
  ArtifactManagerReadContext,
  ChainMetadataForAltVM,
  getProtocolProvider,
} from '@hyperlane-xyz/provider-sdk';
import {
  ArtifactDeployed,
  ArtifactReader,
  isArtifactDeployed,
} from '@hyperlane-xyz/provider-sdk/artifact';
import { ChainLookup } from '@hyperlane-xyz/provider-sdk/chain';
import {
  DeployedIsmAddress,
  DeployedIsmArtifact,
  DerivedIsmConfig,
  IRawIsmArtifactManager,
  IsmArtifactConfig,
  ismArtifactToDerivedConfig,
  RawRoutingIsmArtifactConfig,
  RoutingIsmArtifactConfig,
} from '@hyperlane-xyz/provider-sdk/ism';
import {
  Logger,
  type NonEmptyArray,
  isNonEmptyArray,
  isNullish,
  rootLogger,
} from '@hyperlane-xyz/utils';

/**
 * Builds the ISM artifact manager context: the chain lookup's known domain
 * ids, plus `context.readProvider` when one is given. Fields without a value
 * are omitted, and no context is returned when neither is set.
 */
export function createIsmArtifactManagerContext(
  chainLookup: ChainLookup,
  context?: ArtifactManagerReadContext,
):
  | ({ knownDomainIds?: NonEmptyArray<number> } & ArtifactManagerReadContext)
  | undefined {
  const readProvider = context?.readProvider;
  const knownDomainIds = [...chainLookup.getKnownDomainIds()];
  const hasKnownDomainIds = isNonEmptyArray(knownDomainIds);
  if (isNullish(readProvider)) {
    return hasKnownDomainIds ? { knownDomainIds } : undefined;
  }
  return hasKnownDomainIds
    ? { knownDomainIds, readProvider }
    : { readProvider };
}

/**
 * Factory function to create an IsmReader instance.
 * This helper centralizes the creation of artifact managers and ISM readers,
 * making it easier to instantiate readers across the codebase.
 *
 * @param chainMetadata Chain metadata for the target chain (protocol type is extracted from metadata.protocol)
 * @param chainLookup Chain lookup interface for resolving chain names and domain IDs
 * @param context Optional context. See `ArtifactManagerReadContext` (provider-sdk) for `readProvider`
 * @returns An IsmReader instance
 *
 * @example
 * ```typescript
 * const reader = createIsmReader(chainMetadata, chainLookup);
 * const ismConfig = await reader.read(ismAddress);
 * ```
 */
export function createIsmReader(
  chainMetadata: ChainMetadataForAltVM,
  chainLookup: ChainLookup,
  context?: ArtifactManagerReadContext,
): IsmReader {
  const protocolProvider = getProtocolProvider(chainMetadata.protocol);
  const artifactManager: IRawIsmArtifactManager =
    protocolProvider.createIsmArtifactManager(
      chainMetadata,
      createIsmArtifactManagerContext(chainLookup, context),
    );

  return new IsmReader(artifactManager, chainLookup);
}

/**
 * Generic ISM Reader that can read any ISM type by detecting its type
 * and recursively expanding nested ISMs (e.g., for routing ISMs).
 */
export class IsmReader implements ArtifactReader<
  IsmArtifactConfig,
  DeployedIsmAddress
> {
  protected readonly logger: Logger = rootLogger.child({
    module: IsmReader.name,
  });

  constructor(
    protected readonly artifactManager: IRawIsmArtifactManager,
    protected readonly chainLookup: ChainLookup,
  ) {}

  async read(address: string): Promise<DeployedIsmArtifact> {
    // Read once via readIsm() - detects type
    const { artifactState, config, deployed } =
      await this.artifactManager.readIsm(address);

    // For routing ISMs, expand nested domain ISMs recursively
    if (config.type === AltVM.IsmType.ROUTING) {
      return this.expandRoutingIsm({ artifactState, config, deployed });
    }

    if (config.type === AltVM.IsmType.AGGREGATION) {
      const modules: DeployedIsmArtifact[] = [];
      for (const module of config.modules) {
        modules.push(
          isArtifactDeployed(module)
            ? module
            : await this.read(module.deployed.address),
        );
      }
      return { artifactState, config: { ...config, modules }, deployed };
    }

    // For non-routing ISMs, the raw and expanded configs are identical
    return {
      artifactState,
      config,
      deployed,
    };
  }

  /**
   * Expands a raw routing ISM config by recursively reading the domain ISMs.
   * Takes a pre-read raw artifact to avoid double reading.
   */
  private async expandRoutingIsm(
    rawArtifact: ArtifactDeployed<
      RawRoutingIsmArtifactConfig,
      DeployedIsmAddress
    >,
  ): Promise<ArtifactDeployed<RoutingIsmArtifactConfig, DeployedIsmAddress>> {
    const { artifactState, config, deployed } = rawArtifact;
    const domains: Record<number, DeployedIsmArtifact> = {};

    for (const [domainId, domainIsmConfig] of Object.entries(config.domains)) {
      if (!this.chainLookup.getChainName(parseInt(domainId))) {
        this.logger.warn(
          `Skipping derivation of unknown ${AltVM.IsmType.ROUTING} domain ${domainId}`,
        );
        continue;
      }

      let nestedIsm: DeployedIsmArtifact;
      if (isArtifactDeployed(domainIsmConfig)) {
        // Already a full deployed artifact, use as-is
        nestedIsm = domainIsmConfig;
      } else {
        // ArtifactUnderived - recursively read using self to get full config
        nestedIsm = await this.read(domainIsmConfig.deployed.address);
      }

      domains[parseInt(domainId)] = nestedIsm;
    }

    return {
      artifactState,
      config: {
        type: AltVM.IsmType.ROUTING,
        owner: config.owner,
        domains,
      },
      deployed,
    };
  }

  /**
   * Backward compatibility method that converts DeployedIsmArtifact to DerivedIsmConfig.
   * This allows IsmReader to be used as a drop-in replacement for the old AltVMIsmReader.
   */
  async deriveIsmConfig(address: string): Promise<DerivedIsmConfig> {
    const artifact = await this.read(address);
    return ismArtifactToDerivedConfig(artifact, this.chainLookup);
  }
}
