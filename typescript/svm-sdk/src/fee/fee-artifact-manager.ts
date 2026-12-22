import { address as parseAddress } from '@solana/kit';

import {
  type DeployedFeeAddress,
  type DeployedFeeArtifact,
  type FeeArtifactConfigs,
  type FeeReadContext,
  FeeType,
  type IRawFeeArtifactManager,
} from '@hyperlane-xyz/provider-sdk/fee';
import type {
  ArtifactReader,
  ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import { assert } from '@hyperlane-xyz/utils';

import type { SvmSigner } from '../clients/signer.js';
import { HYPERLANE_SVM_PROGRAM_BYTES } from '../hyperlane/program-bytes.js';
import type { SvmChainConfig, SvmRpc } from '../types.js';

import {
  SvmCrossCollateralRoutingFeeReader,
  SvmCrossCollateralRoutingFeeWriter,
} from './cross-collateral-routing-fee.js';
import { detectSvmFeeType, fetchFeeAccount } from './fee-query.js';
import { SvmLinearFeeReader, SvmLinearFeeWriter } from './linear-fee.js';
import {
  SvmOffchainQuotedLinearFeeReader,
  SvmOffchainQuotedLinearFeeWriter,
} from './offchain-quoted-linear-fee.js';
import {
  SvmProgressiveFeeReader,
  SvmProgressiveFeeWriter,
} from './progressive-fee.js';
import {
  SvmRegressiveFeeReader,
  SvmRegressiveFeeWriter,
} from './regressive-fee.js';
import { SvmRoutingFeeReader, SvmRoutingFeeWriter } from './routing-fee.js';
import type { SvmFeeWriterChainConfig } from './types.js';

export type SvmFeeArtifactManagerChainConfig = SvmChainConfig &
  Readonly<{
    domainId: number;
    /** Salt for the fee account PDA derivation. */
    salt: Uint8Array;
  }>;

export class SvmFeeArtifactManager implements IRawFeeArtifactManager {
  constructor(
    private readonly chainConfig: SvmFeeArtifactManagerChainConfig,
    private readonly rpc: SvmRpc,
    private readonly context: FeeReadContext,
  ) {}

  async readFee(
    address: string,
    context: FeeReadContext,
  ): Promise<DeployedFeeArtifact> {
    const programId = parseAddress(address);
    const account = await fetchFeeAccount(
      this.rpc,
      programId,
      this.chainConfig.salt,
    );
    assert(account, `Fee account not found for program: ${address}`);

    const feeType = detectSvmFeeType(account.feeData);
    return this.buildReader(feeType, context).read(address);
  }

  createReader<T extends FeeType>(
    type: T,
  ): ArtifactReader<FeeArtifactConfigs[T], DeployedFeeAddress> {
    return this.buildReader(type, this.context);
  }

  createWriter<T extends FeeType>(
    type: T,
    signer: SvmSigner,
  ): ArtifactWriter<FeeArtifactConfigs[T], DeployedFeeAddress> {
    // Writers read through the signer's RPC so tx contents derive from
    // the endpoint that submits them, never a failover endpoint that may lag.
    const rpc = signer.getRpc();
    const writerConfig: SvmFeeWriterChainConfig = {
      chainName: this.chainConfig.chainName,
      program: { programBytes: HYPERLANE_SVM_PROGRAM_BYTES.tokenFee },
      domainId: this.chainConfig.domainId,
      salt: this.chainConfig.salt,
    };

    const writers: {
      [K in FeeType]: () => ArtifactWriter<
        FeeArtifactConfigs[K],
        DeployedFeeAddress
      >;
    } = {
      [FeeType.linear]: () => new SvmLinearFeeWriter(writerConfig, rpc, signer),
      [FeeType.regressive]: () =>
        new SvmRegressiveFeeWriter(writerConfig, rpc, signer),
      [FeeType.progressive]: () =>
        new SvmProgressiveFeeWriter(writerConfig, rpc, signer),
      [FeeType.offchainQuotedLinear]: () =>
        new SvmOffchainQuotedLinearFeeWriter(writerConfig, rpc, signer),
      [FeeType.routing]: () =>
        new SvmRoutingFeeWriter(writerConfig, rpc, signer, this.context),
      [FeeType.crossCollateralRouting]: () =>
        new SvmCrossCollateralRoutingFeeWriter(
          writerConfig,
          rpc,
          signer,
          this.context,
        ),
    };

    return writers[type]();
  }

  private buildReader<T extends FeeType>(
    type: T,
    context: FeeReadContext,
  ): ArtifactReader<FeeArtifactConfigs[T], DeployedFeeAddress> {
    const readers: {
      [K in FeeType]: () => ArtifactReader<
        FeeArtifactConfigs[K],
        DeployedFeeAddress
      >;
    } = {
      [FeeType.linear]: () =>
        new SvmLinearFeeReader(this.rpc, this.chainConfig.salt),
      [FeeType.regressive]: () =>
        new SvmRegressiveFeeReader(this.rpc, this.chainConfig.salt),
      [FeeType.progressive]: () =>
        new SvmProgressiveFeeReader(this.rpc, this.chainConfig.salt),
      [FeeType.offchainQuotedLinear]: () =>
        new SvmOffchainQuotedLinearFeeReader(this.rpc, this.chainConfig.salt),
      [FeeType.routing]: () =>
        new SvmRoutingFeeReader(this.rpc, context, this.chainConfig.salt),
      [FeeType.crossCollateralRouting]: () =>
        new SvmCrossCollateralRoutingFeeReader(
          this.rpc,
          context,
          this.chainConfig.salt,
        ),
    };

    return readers[type]();
  }
}
