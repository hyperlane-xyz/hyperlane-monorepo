import { address, type Rpc, type SolanaRpcApi } from '@solana/kit';

import type {
  ArtifactReader,
  ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import type {
  DeployedRawWarpArtifact,
  DeployedWarpAddress,
  IRawWarpArtifactManager,
  RawWarpArtifactConfigs,
  WarpType,
} from '@hyperlane-xyz/provider-sdk/warp';
import type { SvmSigner } from '../clients/signer.js';
import { resolveFeeSalt } from '../fee/types.js';
import { HYPERLANE_SVM_PROGRAM_BYTES } from '../hyperlane/program-bytes.js';
import type { SvmChainConfig } from '../types.js';
import {
  SvmCollateralTokenReader,
  SvmCollateralTokenWriter,
} from './collateral-token.js';
import {
  SvmCrossCollateralTokenReader,
  SvmCrossCollateralTokenWriter,
} from './cross-collateral-token.js';
import { SvmNativeTokenReader, SvmNativeTokenWriter } from './native-token.js';
import {
  SvmSyntheticTokenReader,
  SvmSyntheticTokenWriter,
} from './synthetic-token.js';
import { detectWarpTokenType } from './warp-query.js';

export type SvmWarpArtifactManagerChainConfig = SvmChainConfig &
  Readonly<{
    /** Lamports funded into the ATA payer PDA. Defaults to 0.1 SOL. */
    ataPayerFundingAmount?: bigint;
    /** Salt for fee account PDA derivation. Resolved from the chain name if unset. */
    feeSalt?: Uint8Array;
  }>;

export class SvmWarpArtifactManager implements IRawWarpArtifactManager {
  private readonly ataPayerFundingAmount: bigint;
  private readonly feeSalt: Uint8Array;

  constructor(
    private readonly chainConfig: SvmWarpArtifactManagerChainConfig,
    private readonly rpc: Rpc<SolanaRpcApi>,
  ) {
    this.ataPayerFundingAmount =
      chainConfig.ataPayerFundingAmount ?? 100_000_000n;
    this.feeSalt = chainConfig.feeSalt ?? resolveFeeSalt(chainConfig.chainName);
  }

  async readWarpToken(tokenAddress: string): Promise<DeployedRawWarpArtifact> {
    const tokenType = await detectWarpTokenType(
      this.rpc,
      address(tokenAddress),
    );

    const reader = this.createReader(tokenType);
    return reader.read(tokenAddress);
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
      native: () => new SvmNativeTokenReader(this.rpc),
      synthetic: () => new SvmSyntheticTokenReader(this.rpc),
      collateral: () => new SvmCollateralTokenReader(this.rpc),
      crossCollateral: () => new SvmCrossCollateralTokenReader(this.rpc),
    };

    return readers[type]();
  }

  createWriter<T extends WarpType>(
    type: T,
    signer: SvmSigner,
  ): ArtifactWriter<RawWarpArtifactConfigs[T], DeployedWarpAddress> {
    // Writers read through the signer's RPC so tx contents derive from
    // the endpoint that submits them, never a failover endpoint that may lag.
    const rpc = signer.getRpc();
    const writers: {
      [K in WarpType]: () => ArtifactWriter<
        RawWarpArtifactConfigs[K],
        DeployedWarpAddress
      >;
    } = {
      native: () =>
        new SvmNativeTokenWriter(
          {
            chainName: this.chainConfig.chainName,
            program: { programBytes: HYPERLANE_SVM_PROGRAM_BYTES.tokenNative },
            ataPayerFundingAmount: this.ataPayerFundingAmount,
            feeSalt: this.feeSalt,
          },
          rpc,
          signer,
        ),
      synthetic: () =>
        new SvmSyntheticTokenWriter(
          {
            chainName: this.chainConfig.chainName,
            program: {
              programBytes: HYPERLANE_SVM_PROGRAM_BYTES.tokenSynthetic,
            },
            ataPayerFundingAmount: this.ataPayerFundingAmount,
            feeSalt: this.feeSalt,
          },
          rpc,
          signer,
        ),
      collateral: () =>
        new SvmCollateralTokenWriter(
          {
            chainName: this.chainConfig.chainName,
            program: {
              programBytes: HYPERLANE_SVM_PROGRAM_BYTES.tokenCollateral,
            },
            ataPayerFundingAmount: this.ataPayerFundingAmount,
            feeSalt: this.feeSalt,
          },
          rpc,
          signer,
        ),
      crossCollateral: () =>
        new SvmCrossCollateralTokenWriter(
          {
            chainName: this.chainConfig.chainName,
            program: {
              programBytes: HYPERLANE_SVM_PROGRAM_BYTES.tokenCrossCollateral,
            },
            ataPayerFundingAmount: this.ataPayerFundingAmount,
            feeSalt: this.feeSalt,
          },
          rpc,
          signer,
        ),
    };

    return writers[type]();
  }

  supportsHookUpdates(): boolean {
    return true;
  }
}
