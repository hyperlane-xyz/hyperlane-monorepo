import type {
  ArtifactReader,
  ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import type {
  DeployedMailboxAddress,
  DeployedRawMailboxArtifact,
  IRawMailboxArtifactManager,
  MailboxType,
  RawMailboxArtifactConfigs,
} from '@hyperlane-xyz/provider-sdk/mailbox';

import type { SvmSigner } from '../clients/signer.js';
import { HYPERLANE_SVM_PROGRAM_BYTES } from '../hyperlane/program-bytes.js';
import type { SvmChainConfig, SvmRpc } from '../types.js';

import { SvmMailboxReader, SvmMailboxWriter } from './mailbox.js';

export type SvmMailboxArtifactManagerChainConfig = SvmChainConfig &
  Readonly<{
    domainId: number;
  }>;

export class SvmMailboxArtifactManager implements IRawMailboxArtifactManager {
  constructor(
    private readonly chainConfig: SvmMailboxArtifactManagerChainConfig,
    private readonly rpc: SvmRpc,
  ) {}

  async readMailbox(address: string): Promise<DeployedRawMailboxArtifact> {
    const reader = this.createReader('mailbox');
    return reader.read(address);
  }

  createReader<T extends MailboxType>(
    _type: T,
  ): ArtifactReader<RawMailboxArtifactConfigs[T], DeployedMailboxAddress> {
    return new SvmMailboxReader(this.rpc);
  }

  createWriter<T extends MailboxType>(
    _type: T,
    signer: SvmSigner,
  ): ArtifactWriter<RawMailboxArtifactConfigs[T], DeployedMailboxAddress> {
    // Writers read through the signer's RPC so tx contents derive from
    // the endpoint that submits them, never a failover endpoint that may lag.
    const rpc = signer.getRpc();
    return new SvmMailboxWriter(
      {
        chainName: this.chainConfig.chainName,
        program: { programBytes: HYPERLANE_SVM_PROGRAM_BYTES.mailbox },
        domainId: this.chainConfig.domainId,
      },
      rpc,
      signer,
    );
  }
}
