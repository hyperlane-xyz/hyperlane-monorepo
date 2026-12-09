import { type NonEmptyArray, assert } from '@hyperlane-xyz/utils';

import { IProvider, ISigner } from './altvm.js';
import type { ChainMetadataForAltVM } from './chain.js';
import { IRawHookArtifactManager } from './hook.js';
import { IRawIsmArtifactManager } from './ism.js';
import { IRawMailboxArtifactManager } from './mailbox.js';
import { MinimumRequiredGasByAction } from './mingas.js';
import { AnnotatedTx, TxReceipt } from './module.js';
import { ProtocolType } from './protocolType.js';
import {
  ITransactionSubmitter,
  JsonRpcSubmitterConfig,
  TransactionSubmitterConfig,
} from './submitter.js';
import { type FeeReadContext, IRawFeeArtifactManager } from './fee.js';
import { IRawWarpArtifactManager } from './warp.js';
import { IRawValidatorAnnounceArtifactManager } from './validator-announce.js';

export type SignerConfig = Pick<
  JsonRpcSubmitterConfig,
  'privateKey' | 'accountAddress'
>;

/**
 * Optional read connection shared by every artifact manager factory.
 * A protocol may use `readProvider` to make the manager's readers read
 * through the caller's connection instead of one built from the chain
 * metadata.
 */
export interface ArtifactManagerReadContext {
  readProvider?: IProvider;
}

/**
 * Context of {@link ProtocolProvider.createFeeArtifactManager}: the fee read
 * context plus the optional read provider. Only the {@link FeeReadContext}
 * part is the fee readers' read context.
 */
export type FeeArtifactManagerContext = FeeReadContext &
  ArtifactManagerReadContext;

/**
 * Interface describing the artifacts that should be implemented in a specific protocol
 * implementation
 */
export interface ProtocolProvider {
  createProvider(chainMetadata: ChainMetadataForAltVM): Promise<IProvider>;
  createSigner(
    chainMetadata: ChainMetadataForAltVM,
    config: SignerConfig,
  ): Promise<ISigner<AnnotatedTx, TxReceipt>>;

  createSubmitter<TConfig extends TransactionSubmitterConfig>(
    chainMetadata: ChainMetadataForAltVM,
    config: TConfig,
  ): Promise<ITransactionSubmitter>;

  /**
   * Creates an ISM artifact manager for reading and deploying ISM configurations.
   * This factory method enables the protocol-specific instantiation of artifact managers
   * that handle ISM operations using the Artifact API pattern.
   *
   * @param chainMetadata Chain metadata for the target chain
   * @param context Optional context. `knownDomainIds` lists the origin domains a
   * reader should probe for ISMs that hold per-domain state which cannot be
   * enumerated from chain (e.g. routingMessageIdMultisigIsm).
   * See {@link ArtifactManagerReadContext} for `readProvider`
   * @returns A protocol-specific ISM artifact manager
   */
  createIsmArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: {
      knownDomainIds?: NonEmptyArray<number>;
    } & ArtifactManagerReadContext,
  ): IRawIsmArtifactManager;

  /**
   * Creates a Hook artifact manager for the protocol.
   * The artifact manager provides protocol-specific readers and writers
   * that handle Hook operations using the Artifact API pattern.
   *
   * @param chainMetadata Chain metadata for the target chain
   * @param context Optional deployment context (mailbox address, etc.) needed by some hook types.
   * See {@link ArtifactManagerReadContext} for `readProvider`
   * @returns A protocol-specific Hook artifact manager
   */
  createHookArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: { mailbox?: string } & ArtifactManagerReadContext,
  ): IRawHookArtifactManager;

  /**
   * Creates a Warp artifact manager for the protocol.
   * The artifact manager provides protocol-specific readers and writers
   * that handle warp token operations using the Artifact API pattern.
   *
   * @param chainMetadata Chain metadata for the target chain
   * @param context Optional deployment context (mailbox address, etc.).
   * See {@link ArtifactManagerReadContext} for `readProvider`
   * @returns A protocol-specific Warp artifact manager
   */
  createWarpArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: { mailbox?: string } & ArtifactManagerReadContext,
  ): IRawWarpArtifactManager;

  /**
   * Creates a Mailbox artifact manager for the protocol.
   * The artifact manager provides protocol-specific readers and writers
   * that handle Mailbox operations using the Artifact API pattern.
   *
   * @param chainMetadata Chain metadata for the target chain
   * @param context Optional context.
   * See {@link ArtifactManagerReadContext} for `readProvider`
   * @returns A protocol-specific Mailbox artifact manager
   */
  createMailboxArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: ArtifactManagerReadContext,
  ): IRawMailboxArtifactManager;

  /**
   * Creates a Validator Announce artifact manager for the protocol.
   * The artifact manager provides protocol-specific readers and writers
   * that handle Validator Announce operations using the Artifact API pattern.
   *
   * Not all protocols support validator announce (e.g., Cosmos does not).
   *
   * @param chainMetadata Chain metadata for the target chain
   * @param context Optional context.
   * See {@link ArtifactManagerReadContext} for `readProvider`
   * @returns A protocol-specific Validator Announce artifact manager, or null if not supported
   */
  createValidatorAnnounceArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: ArtifactManagerReadContext,
  ): IRawValidatorAnnounceArtifactManager | null;

  /**
   * Creates a Fee artifact manager for the protocol.
   * The artifact manager provides protocol-specific readers and writers
   * that handle fee operations using the Artifact API pattern.
   *
   * Not all protocols support fee programs.
   *
   * @param chainMetadata Chain metadata for the target chain
   * @param context Fee read context with known routers per domain.
   * See {@link ArtifactManagerReadContext} for `readProvider`
   * @returns A protocol-specific Fee artifact manager, or null if not supported
   */
  createFeeArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context: FeeArtifactManagerContext,
  ): IRawFeeArtifactManager | null;

  getMinGas(): MinimumRequiredGasByAction;
}

/**
 * Registry for managing protocol providers.
 */
export class ProtocolProviderRegistry {
  private protocols = new Map<ProtocolType, () => ProtocolProvider>();

  hasProtocol(protocol: ProtocolType): boolean {
    return this.protocols.has(protocol);
  }

  listProtocols(): ProtocolType[] {
    return Array.from(this.protocols.keys());
  }

  registerProtocol(
    protocol: ProtocolType,
    factory: () => ProtocolProvider,
  ): void {
    assert(
      !this.hasProtocol(protocol),
      `Protocol '${protocol}' is already registered`,
    );

    this.protocols.set(protocol, factory);
  }

  getProtocolProvider(protocol: ProtocolType): ProtocolProvider {
    const factory = this.protocols.get(protocol);
    assert(
      factory,
      `Protocol '${protocol}' is not registered. Available protocols: ${this.listProtocols().join(', ') || 'none'}`,
    );

    return factory();
  }
}

// Singleton registry instance
const protocolRegistry = new ProtocolProviderRegistry();

/**
 * Register a protocol provider implementation.
 *
 * @param protocol The protocol type to register
 * @param factory Factory function that creates a ProtocolProvider instance
 */
export const registerProtocol =
  protocolRegistry.registerProtocol.bind(protocolRegistry);

/**
 * Get a protocol provider instance by protocol type.
 *
 * @param protocol The protocol type (e.g., ProtocolType.Ethereum, ProtocolType.Sealevel, ProtocolType.Radix)
 * @returns A new {@link ProtocolProvider} instance
 * @throws Error if the protocol is not registered
 */
export const getProtocolProvider =
  protocolRegistry.getProtocolProvider.bind(protocolRegistry);

/**
 * Check if a protocol provider is registered.
 *
 * @param protocol The protocol type
 * @returns true if the protocol is registered
 */
export const hasProtocol = protocolRegistry.hasProtocol.bind(protocolRegistry);

/**
 * List all registered protocol provider types.
 *
 * @returns Array of protocol types
 */
export const listProtocols =
  protocolRegistry.listProtocols.bind(protocolRegistry);
