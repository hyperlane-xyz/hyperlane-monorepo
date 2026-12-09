import {
  ArtifactManagerReadContext,
  ChainMetadataForAltVM,
  getProtocolProvider,
} from '@hyperlane-xyz/provider-sdk';
import {
  ArtifactReader,
  ArtifactState,
} from '@hyperlane-xyz/provider-sdk/artifact';
import { ChainLookup } from '@hyperlane-xyz/provider-sdk/chain';
import { DerivedCoreConfig } from '@hyperlane-xyz/provider-sdk/core';
import { hookArtifactToDerivedConfig } from '@hyperlane-xyz/provider-sdk/hook';
import {
  DeployedMailboxAddress,
  DeployedMailboxArtifact,
  IRawMailboxArtifactManager,
  MailboxOnChain,
  mailboxArtifactToDerivedCoreConfig,
} from '@hyperlane-xyz/provider-sdk/mailbox';
import {
  Logger,
  isEmptyAddress,
  isNullish,
  rootLogger,
} from '@hyperlane-xyz/utils';

import { HookReader, createHookReader } from '../hook/hook-reader.js';
import { IsmReader, createIsmReader } from '../ism/generic-ism.js';
import { ismArtifactToDerivedConfig } from '@hyperlane-xyz/provider-sdk/ism';

/**
 * Factory function to create a CoreArtifactReader instance.
 * Follows pattern of createHookReader() and createIsmReader().
 *
 * @param chainMetadata Chain metadata for target chain
 * @param chainLookup Chain lookup for domain resolution
 * @returns CoreArtifactReader instance
 *
 * @example
 * ```typescript
 * const reader = createCoreReader(chainMetadata, chainLookup);
 * const coreConfig = await reader.deriveCoreConfig(mailboxAddress);
 * ```
 */
export function createCoreReader(
  chainMetadata: ChainMetadataForAltVM,
  chainLookup: ChainLookup,
): CoreArtifactReader {
  const protocolProvider = getProtocolProvider(chainMetadata.protocol);
  const mailboxArtifactManager =
    protocolProvider.createMailboxArtifactManager(chainMetadata);

  return new CoreArtifactReader(
    mailboxArtifactManager,
    chainMetadata,
    chainLookup,
  );
}

/**
 * Core Artifact Reader - composite artifact reader that orchestrates mailbox, ISM, and hook readers.
 *
 * This implements the artifact API pattern at the "composite" level in deploy-sdk.
 * It takes a mailbox address and returns a fully expanded MailboxOnChain artifact with
 * all nested ISM and hook configurations read from the chain.
 *
 * Architecture:
 * - Raw level: IRawMailboxArtifactManager (protocol-specific, in radix-sdk, cosmos-sdk, etc.)
 * - Composite level: CoreArtifactReader (this class, in deploy-sdk)
 *
 * The raw mailbox reader returns UNDERIVED ISM/hook references (just addresses).
 * This composite reader expands them into full DEPLOYED artifacts with complete configs.
 * `context` is passed to the nested ISM and hook readers. See `ArtifactManagerReadContext` (provider-sdk) for `readProvider`.
 */
export class CoreArtifactReader implements ArtifactReader<
  MailboxOnChain,
  DeployedMailboxAddress
> {
  protected readonly logger: Logger = rootLogger.child({
    module: CoreArtifactReader.name,
  });
  protected readonly ismReader: IsmReader;
  protected readonly hookReaderFactory: (mailbox: string) => HookReader;

  constructor(
    protected readonly mailboxArtifactManager: IRawMailboxArtifactManager,
    protected readonly chainMetadata: ChainMetadataForAltVM,
    protected readonly chainLookup: ChainLookup,
    context?: ArtifactManagerReadContext,
  ) {
    const readProvider = context?.readProvider;
    this.ismReader = createIsmReader(
      this.chainMetadata,
      this.chainLookup,
      context,
    );
    this.hookReaderFactory = (mailbox) =>
      createHookReader(
        this.chainMetadata,
        this.chainLookup,
        isNullish(readProvider) ? { mailbox } : { mailbox, readProvider },
      );
  }

  /**
   * Read mailbox configuration and expand all nested ISM/hook configs.
   *
   * Takes a mailbox address, reads the raw mailbox config (which has UNDERIVED ISM/hook references),
   * then recursively reads and expands all nested ISM and hook artifacts.
   *
   * @param mailboxAddress The deployed mailbox address
   * @returns Fully expanded mailbox artifact with all nested configs in DEPLOYED state
   */
  async read(mailboxAddress: string): Promise<DeployedMailboxArtifact> {
    // 1. Read raw mailbox config - returns UNDERIVED ISM/hook references (just addresses)
    const rawMailbox =
      await this.mailboxArtifactManager.readMailbox(mailboxAddress);

    // 2. Expand nested ISM and hooks using specialized readers
    // Hook reader is created per-read with mailbox context (needed for SVM hook detection)
    // Skip reading when address is empty (undefined, null, empty string, or zeroish)
    const hookReader = this.hookReaderFactory(mailboxAddress);

    const defaultIsmAddr = rawMailbox.config.defaultIsm.deployed.address;
    const defaultHookAddr = rawMailbox.config.defaultHook.deployed.address;
    const requiredHookAddr = rawMailbox.config.requiredHook.deployed.address;

    const [defaultIsmArtifact, defaultHookArtifact, requiredHookArtifact] =
      await Promise.all([
        isEmptyAddress(defaultIsmAddr)
          ? rawMailbox.config.defaultIsm
          : this.ismReader.read(defaultIsmAddr),
        isEmptyAddress(defaultHookAddr)
          ? rawMailbox.config.defaultHook
          : hookReader.read(defaultHookAddr),
        isEmptyAddress(requiredHookAddr)
          ? rawMailbox.config.requiredHook
          : hookReader.read(requiredHookAddr),
      ]);

    // 3. Return fully expanded mailbox artifact
    return {
      artifactState: ArtifactState.DEPLOYED,
      config: {
        owner: rawMailbox.config.owner,
        defaultIsm: defaultIsmArtifact,
        defaultHook: defaultHookArtifact,
        requiredHook: requiredHookArtifact,
        contractVersion: rawMailbox.config.contractVersion,
      },
      deployed: rawMailbox.deployed,
    };
  }

  /**
   * Backward compatibility method: convert deployed mailbox artifact to DerivedCoreConfig.
   *
   * This allows CoreArtifactReader to be used as a drop-in replacement for AltVMCoreReader.
   * Existing code expects the deriveCoreConfig() method returning DerivedCoreConfig format.
   *
   * @param mailboxAddress The deployed mailbox address
   * @returns DerivedCoreConfig in the legacy format
   */
  async deriveCoreConfig(mailboxAddress: string): Promise<DerivedCoreConfig> {
    const artifact = await this.read(mailboxAddress);

    return mailboxArtifactToDerivedCoreConfig(artifact, this.chainLookup, {
      ismArtifactToDerivedConfig,
      hookArtifactToDerivedConfig,
    });
  }
}
