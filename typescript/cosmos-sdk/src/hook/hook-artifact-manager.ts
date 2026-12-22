import { QueryClient } from '@cosmjs/stargate';
import { connectComet } from '@cosmjs/tendermint-rpc';

import { AltVM } from '@hyperlane-xyz/provider-sdk';
import {
  type ArtifactReader,
  type ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type DeployedHookAddress,
  type DeployedHookArtifact,
  type HookType,
  type IRawHookArtifactManager,
  type RawHookArtifactConfigs,
  altVmHookTypeToProviderHookType,
  throwUnsupportedHookType,
} from '@hyperlane-xyz/provider-sdk/hook';
import { LazyAsync, assert } from '@hyperlane-xyz/utils';

import { type CosmosNativeSigner } from '../clients/signer.js';
import { setupPostDispatchExtension } from '../hyperlane/post_dispatch/query.js';
import { type CosmosChainConfig } from '../utils/types.js';

import { type CosmosHookQueryClient, getHookType } from './hook-query.js';
import { CosmosIgpHookReader, CosmosIgpHookWriter } from './igp-hook.js';
import {
  CosmosMerkleTreeHookReader,
  CosmosMerkleTreeHookWriter,
} from './merkle-tree-hook.js';

export type CosmosHookArtifactManagerChainConfig = CosmosChainConfig &
  Readonly<{
    rpcUrls: [string, ...string[]];
    nativeTokenDenom: string;
    addresses: Readonly<{
      // Required only on deployments
      mailbox?: string;
    }>;
  }>;

/**
 * Cosmos Hook Artifact Manager implementing IRawHookArtifactManager.
 *
 * This manager:
 * - Lazily initializes the query client on first use
 * - Provides factory methods for creating readers and writers
 * - Supports IGP and MerkleTree hook types
 *
 * Design: Uses lazy initialization to keep the constructor synchronous while
 * deferring the async query client creation until actually needed.
 */
export class CosmosHookArtifactManager implements IRawHookArtifactManager {
  private readonly query = new LazyAsync(() => this.createQuery());

  constructor(
    private readonly chainConfig: CosmosHookArtifactManagerChainConfig,
  ) {}

  /**
   * Lazy initialization - creates query client on first use.
   * Subsequent calls return the cached promise.
   */
  private getQuery(): Promise<CosmosHookQueryClient> {
    return this.query.get();
  }

  /**
   * Creates a Cosmos query client with PostDispatch extension.
   */
  private async createQuery(): Promise<CosmosHookQueryClient> {
    const cometClient = await connectComet(this.chainConfig.rpcUrls[0]);
    return QueryClient.withExtensions(cometClient, setupPostDispatchExtension);
  }

  /**
   * Read a hook of unknown type from the blockchain.
   *
   * @param address - Address of the hook to read
   * @returns Deployed hook artifact with configuration
   */
  async readHook(address: string): Promise<DeployedHookArtifact> {
    const query = await this.getQuery();
    const altVMType = await getHookType(query, address);
    const reader = this.createReaderWithQuery(
      altVmHookTypeToProviderHookType(altVMType),
      query,
    );
    return reader.read(address);
  }

  /**
   * Factory method to create type-specific hook readers.
   *
   * @param type - Hook type to create reader for
   * @returns Type-specific hook reader
   */
  createReader<T extends HookType>(
    type: T,
  ): ArtifactReader<RawHookArtifactConfigs[T], DeployedHookAddress> {
    // For synchronous createReader, we return a wrapper that will initialize lazily
    return {
      read: async (address: string) => {
        const query = await this.getQuery();
        const reader = this.createReaderWithQuery(type, query);
        return reader.read(address);
      },
    } satisfies ArtifactReader<RawHookArtifactConfigs[T], DeployedHookAddress>;
  }

  /**
   * Internal helper to create type-specific hook readers with query client.
   *
   * @param type - Hook type to create reader for
   * @param query - Query client to use for reading
   * @returns Type-specific hook reader
   */
  private createReaderWithQuery<T extends HookType>(
    type: T,
    query: CosmosHookQueryClient,
  ): ArtifactReader<RawHookArtifactConfigs[T], DeployedHookAddress> {
    const readers: Partial<{
      [K in HookType]: () => ArtifactReader<
        RawHookArtifactConfigs[K],
        DeployedHookAddress
      >;
    }> = {
      [AltVM.HookType.MERKLE_TREE]: () => new CosmosMerkleTreeHookReader(query),
      [AltVM.HookType.INTERCHAIN_GAS_PAYMASTER]: () =>
        new CosmosIgpHookReader(query),
    };

    const reader = readers[type];
    if (!reader) {
      return throwUnsupportedHookType(type, 'Cosmos');
    }
    return reader();
  }

  /**
   * Factory method to create type-specific hook writers.
   *
   * @param type - Hook type to create writer for
   * @param signer - Signer to use for writing transactions
   * @returns Type-specific hook writer
   */
  createWriter<T extends HookType>(
    type: T,
    signer: CosmosNativeSigner,
  ): ArtifactWriter<RawHookArtifactConfigs[T], DeployedHookAddress> {
    // For synchronous createWriter, we return a wrapper that will initialize lazily
    return {
      read: async (address: string) => {
        const query = await this.getQuery();
        const writer = this.createWriterWithQuery(type, query, signer);
        return writer.read(address);
      },
      create: async (artifact) => {
        const query = await this.getQuery();
        const writer = this.createWriterWithQuery(type, query, signer);
        return writer.create(artifact);
      },
      update: async (artifact) => {
        const query = await this.getQuery();
        const writer = this.createWriterWithQuery(type, query, signer);
        return writer.update(artifact);
      },
    } satisfies ArtifactWriter<RawHookArtifactConfigs[T], DeployedHookAddress>;
  }

  /**
   * Internal helper to create type-specific hook writers with query client and signer.
   *
   * @param type - Hook type to create writer for
   * @param query - Query client to use for reading
   * @param signer - Signer to use for writing
   * @returns Type-specific hook writer
   */
  private createWriterWithQuery<T extends HookType>(
    type: T,
    query: CosmosHookQueryClient,
    signer: CosmosNativeSigner,
  ): ArtifactWriter<RawHookArtifactConfigs[T], DeployedHookAddress> {
    const writers: Partial<{
      [K in HookType]: () => ArtifactWriter<
        RawHookArtifactConfigs[K],
        DeployedHookAddress
      >;
    }> = {
      [AltVM.HookType.MERKLE_TREE]: () => {
        assert(
          this.chainConfig.addresses.mailbox,
          `Mailbox needs to be defined to deploy a ${AltVM.HookType.MERKLE_TREE} hook`,
        );
        return new CosmosMerkleTreeHookWriter(
          query,
          signer,
          this.chainConfig.addresses.mailbox,
        );
      },
      [AltVM.HookType.INTERCHAIN_GAS_PAYMASTER]: () => {
        return new CosmosIgpHookWriter(
          {
            chainName: this.chainConfig.chainName,
            nativeTokenDenom: this.chainConfig.nativeTokenDenom,
          },
          query,
          signer,
        );
      },
    };

    const writer = writers[type];
    if (!writer) {
      return throwUnsupportedHookType(type, 'Cosmos');
    }
    return writer();
  }
}
