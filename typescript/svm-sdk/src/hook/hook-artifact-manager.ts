import { address as parseAddress, type Address } from '@solana/kit';

import { HookType } from '@hyperlane-xyz/provider-sdk/altvm';
import type {
  ArtifactReader,
  ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type DeployedHookArtifact,
  type IRawHookArtifactManager,
  type RawHookArtifactConfigs,
  throwUnsupportedHookType,
} from '@hyperlane-xyz/provider-sdk/hook';
import { assert } from '@hyperlane-xyz/utils';

import type { SvmSigner } from '../clients/signer.js';
import { HYPERLANE_SVM_PROGRAM_BYTES } from '../hyperlane/program-bytes.js';
import type {
  SvmChainConfig,
  SvmDeployedHook,
  SvmDeployedIgpHook,
  SvmRpc,
} from '../types.js';

import { detectHookType } from './hook-query.js';
import {
  DEFAULT_IGP_SALT,
  SvmIgpHookReader,
  SvmIgpHookWriter,
} from './igp-hook.js';
import {
  SvmMerkleTreeHookReader,
  SvmMerkleTreeHookWriter,
} from './merkle-tree-hook.js';

export type HookAccountDecoder = 'igpProgramData' | 'igp' | 'overheadIgp';

export type SvmHookArtifactManagerChainConfig = SvmChainConfig &
  Readonly<{
    domainId: number;
    /** Salt for the IGP account PDA derivation. Defaults to `DEFAULT_IGP_SALT`. */
    salt?: Uint8Array;
    addresses: Readonly<{
      mailbox?: Address;
    }>;
  }>;

export class SvmHookArtifactManager implements IRawHookArtifactManager {
  private readonly salt: Uint8Array;

  constructor(
    private readonly chainConfig: SvmHookArtifactManagerChainConfig,
    private readonly rpc: SvmRpc,
  ) {
    this.salt = chainConfig.salt ?? DEFAULT_IGP_SALT;
  }

  async readHook(address: string): Promise<DeployedHookArtifact> {
    const addr = parseAddress(address);
    const hookType = await detectHookType(this.rpc, addr);

    if (hookType !== null) {
      return this.createReader(this.altVmToTypeKey(hookType)).read(address);
    }

    // The only other supported hook on SVM is the merkle tree hook, which IS
    // the mailbox program. Validate the address matches before assuming.
    const { mailbox } = this.chainConfig.addresses;
    assert(
      mailbox,
      'Mailbox address is required to detect merkle tree hooks on SVM',
    );
    assert(
      addr === mailbox,
      `Unknown hook address ${address}: not an IGP program; expected the configured mailbox (${mailbox}) for Merkle detection`,
    );
    return this.createReader('merkleTreeHook').read(address);
  }

  createReader<T extends keyof RawHookArtifactConfigs>(
    type: T,
  ): ArtifactReader<
    RawHookArtifactConfigs[T],
    SvmDeployedHook | SvmDeployedIgpHook
  > {
    const readers: Partial<{
      [K in keyof RawHookArtifactConfigs]: () => ArtifactReader<
        RawHookArtifactConfigs[K],
        SvmDeployedHook | SvmDeployedIgpHook
      >;
    }> = {
      merkleTreeHook: () => new SvmMerkleTreeHookReader(this.rpc),
      interchainGasPaymaster: () => new SvmIgpHookReader(this.rpc, this.salt),
    };
    const factory = readers[type];
    if (!factory) {
      return throwUnsupportedHookType(type, 'Sealevel');
    }
    return factory();
  }

  createWriter<T extends keyof RawHookArtifactConfigs>(
    type: T,
    signer: SvmSigner,
  ): ArtifactWriter<
    RawHookArtifactConfigs[T],
    SvmDeployedHook | SvmDeployedIgpHook
  > {
    // Writers read through the signer's RPC so tx contents derive from
    // the endpoint that submits them, never a failover endpoint that may lag.
    const rpc = signer.getRpc();
    const writers: Partial<{
      [K in keyof RawHookArtifactConfigs]: () => ArtifactWriter<
        RawHookArtifactConfigs[K],
        SvmDeployedHook | SvmDeployedIgpHook
      >;
    }> = {
      merkleTreeHook: () => {
        const { mailbox } = this.chainConfig.addresses;
        assert(
          mailbox,
          'Mailbox address is required to create a merkle tree hook writer on SVM',
        );
        return new SvmMerkleTreeHookWriter(
          { mailboxAddress: mailbox },
          rpc,
          signer,
        );
      },
      interchainGasPaymaster: () =>
        new SvmIgpHookWriter(
          {
            chainName: this.chainConfig.chainName,
            program: { programBytes: HYPERLANE_SVM_PROGRAM_BYTES.igp },
            domainId: this.chainConfig.domainId,
            salt: this.salt,
          },
          rpc,
          signer,
        ),
    };
    const factory = writers[type];
    if (!factory) {
      return throwUnsupportedHookType(type, 'Sealevel');
    }
    return factory();
  }

  private altVmToTypeKey(hookType: HookType): keyof RawHookArtifactConfigs {
    switch (hookType) {
      case HookType.MERKLE_TREE:
        return 'merkleTreeHook';
      case HookType.INTERCHAIN_GAS_PAYMASTER:
        return 'interchainGasPaymaster';
      default:
        throw new Error(`Unsupported hook type on Solana: ${hookType}`);
    }
  }
}
