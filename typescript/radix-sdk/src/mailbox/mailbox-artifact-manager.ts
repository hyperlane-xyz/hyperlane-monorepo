import { GatewayApiClient } from '@radixdlt/babylon-gateway-api-sdk';

import {
  ArtifactReader,
  ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  DeployedMailboxAddress,
  IRawMailboxArtifactManager,
  MailboxType,
  RawMailboxArtifactConfigs,
} from '@hyperlane-xyz/provider-sdk/mailbox';

import { RadixSigner } from '../clients/signer.js';
import { RadixBase } from '../utils/base.js';

import {
  RadixMailboxReader,
  RadixMailboxWriter,
  type RadixMailboxChainConfig,
} from './mailbox.js';

export class RadixMailboxArtifactManager implements IRawMailboxArtifactManager {
  constructor(
    private readonly chainConfig: RadixMailboxChainConfig,
    private readonly gateway: GatewayApiClient,
    private readonly base: RadixBase,
  ) {}

  async readMailbox(address: string) {
    const reader = this.createReader('mailbox');
    return reader.read(address);
  }

  createReader<T extends MailboxType>(
    _type: T,
  ): ArtifactReader<RawMailboxArtifactConfigs[T], DeployedMailboxAddress> {
    const readers: {
      [K in MailboxType]: () => ArtifactReader<
        RawMailboxArtifactConfigs[K],
        DeployedMailboxAddress
      >;
    } = {
      mailbox: () => new RadixMailboxReader(this.gateway),
    };

    return readers[_type]();
  }

  createWriter<T extends MailboxType>(
    _type: T,
    signer: RadixSigner,
  ): ArtifactWriter<RawMailboxArtifactConfigs[T], DeployedMailboxAddress> {
    const baseSigner = signer.getBaseSigner();
    const writers: {
      [K in MailboxType]: () => ArtifactWriter<
        RawMailboxArtifactConfigs[K],
        DeployedMailboxAddress
      >;
    } = {
      mailbox: () =>
        new RadixMailboxWriter(
          this.chainConfig,
          this.gateway,
          baseSigner,
          this.base,
        ),
    };

    return writers[_type]();
  }
}
