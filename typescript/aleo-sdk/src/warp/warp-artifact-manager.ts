import {
  type ArtifactReader,
  type ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type DeployedRawWarpArtifact,
  type DeployedWarpAddress,
  type IRawWarpArtifactManager,
  type RawWarpArtifactConfigs,
  type WarpType,
} from '@hyperlane-xyz/provider-sdk/warp';

import type { AnyAleoNetworkClient } from '../clients/base.js';
import type { AleoSigner } from '../clients/signer.js';
import { providerWarpTokenTypeFromAleoTokenType } from '../utils/helper.js';
import { type AleoWarpChainConfig } from '../utils/types.js';

import {
  AleoCollateralTokenReader,
  AleoCollateralTokenWriter,
} from './collateral-token.js';
import {
  AleoNativeTokenReader,
  AleoNativeTokenWriter,
} from './native-token.js';
import {
  AleoSyntheticTokenReader,
  AleoSyntheticTokenWriter,
} from './synthetic-token.js';
import { getAleoWarpTokenType } from './warp-query.js';

export class AleoWarpArtifactManager implements IRawWarpArtifactManager {
  constructor(
    private readonly chainConfig: AleoWarpChainConfig,
    private readonly aleoClient: AnyAleoNetworkClient,
  ) {}

  supportsHookUpdates(): boolean {
    return true;
  }

  async readWarpToken(address: string): Promise<DeployedRawWarpArtifact> {
    // Detect warp token type first
    const aleoTokenType = await getAleoWarpTokenType(this.aleoClient, address);

    // Convert to provider-sdk WarpType
    const warpType = providerWarpTokenTypeFromAleoTokenType(aleoTokenType);

    // Get the appropriate reader and read the token
    const reader = this.createReader(warpType);
    return reader.read(address);
  }

  createReader<T extends WarpType>(
    type: T,
  ): ArtifactReader<RawWarpArtifactConfigs[T], DeployedWarpAddress> {
    const readers: {
      [K in WarpType]: () => ArtifactReader<
        RawWarpArtifactConfigs[K],
        DeployedWarpAddress
      >;
    } = {
      native: () =>
        new AleoNativeTokenReader(
          this.aleoClient,
          this.chainConfig.onChainArtifactManagers,
        ),
      collateral: () =>
        new AleoCollateralTokenReader(
          this.aleoClient,
          this.chainConfig.onChainArtifactManagers,
        ),
      synthetic: () =>
        new AleoSyntheticTokenReader(
          this.aleoClient,
          this.chainConfig.onChainArtifactManagers,
        ),
      crossCollateral: () => {
        throw new Error('Cross-collateral tokens are not supported on Aleo');
      },
    };

    return readers[type]();
  }

  createWriter<T extends WarpType>(
    type: T,
    signer: AleoSigner,
  ): ArtifactWriter<RawWarpArtifactConfigs[T], DeployedWarpAddress> {
    const writers: {
      [K in WarpType]: () => ArtifactWriter<
        RawWarpArtifactConfigs[K],
        DeployedWarpAddress
      >;
    } = {
      native: () =>
        new AleoNativeTokenWriter(this.chainConfig, this.aleoClient, signer),
      collateral: () =>
        new AleoCollateralTokenWriter(
          this.chainConfig,
          this.aleoClient,
          signer,
        ),
      synthetic: () =>
        new AleoSyntheticTokenWriter(this.chainConfig, this.aleoClient, signer),
      crossCollateral: () => {
        throw new Error('Cross-collateral tokens are not supported on Aleo');
      },
    };

    return writers[type]();
  }
}
