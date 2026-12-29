import type {
  AltVM,
  ArtifactManagerReadContext,
  ChainMetadataForAltVM,
  FeeArtifactManagerContext,
  ITransactionSubmitter,
  MinimumRequiredGasByAction,
  ProtocolProvider,
  SignerConfig,
  TransactionSubmitterConfig,
} from '@hyperlane-xyz/provider-sdk';
import {
  AltVMImpersonatedSubmitter,
  AltVMJsonRpcSubmitter,
  SubmitterType,
} from '@hyperlane-xyz/provider-sdk';
import type { IProvider } from '@hyperlane-xyz/provider-sdk/altvm';
import type { IRawHookArtifactManager } from '@hyperlane-xyz/provider-sdk/hook';
import type { IRawIsmArtifactManager } from '@hyperlane-xyz/provider-sdk/ism';
import type {
  AnnotatedTx,
  TxReceipt,
} from '@hyperlane-xyz/provider-sdk/module';
import { type IRawWarpArtifactManager } from '@hyperlane-xyz/provider-sdk/warp';
import {
  type NonEmptyArray,
  assert,
  isNullish,
  rootLogger,
} from '@hyperlane-xyz/utils';
import { address as parseAddress } from '@solana/kit';

import { type IRawMailboxArtifactManager } from '@hyperlane-xyz/provider-sdk/mailbox';
import { type IRawFeeArtifactManager } from '@hyperlane-xyz/provider-sdk/fee';
import { type IRawValidatorAnnounceArtifactManager } from '@hyperlane-xyz/provider-sdk/validator-announce';
import { SvmMailboxArtifactManager } from '../core/mailbox-artifact-manager.js';
import { SvmValidatorAnnounceArtifactManager } from '../core/validator-announce-artifact-manager.js';
import { SvmFeeArtifactManager } from '../fee/fee-artifact-manager.js';
import { resolveFeeSalt } from '../fee/types.js';
import { SvmHookArtifactManager } from '../hook/hook-artifact-manager.js';
import { SvmIsmArtifactManager } from '../ism/ism-artifact-manager.js';
import { RpcEndpointCooldowns } from '../rpc-failover.js';
import { createResilientRpc } from '../rpc.js';
import type { SvmRpc } from '../types.js';
import { SvmWarpArtifactManager } from '../warp/warp-artifact-manager.js';
import { SvmImpersonatingSigner } from './impersonating-signer.js';
import { SvmProvider, WARP_DEPLOY_BASE_LAMPORTS } from './provider.js';
import { SvmSigner } from './signer.js';

/**
 * Artifact managers read through a multi-URL resilient RPC client, unless the
 * caller passes a `readProvider`: then they read through that provider's RPC.
 * Write flows (e.g. deploy-sdk's writer factories) pass the signer, so their
 * reads never come from a failover endpoint that may lag behind the one the
 * signer submits to. Low-level writers created by these managers always read
 * through the signer's RPC.
 */
export class SvmProtocolProvider implements ProtocolProvider {
  /** Shared by the read clients of this provider instance only. */
  private readonly rpcCooldowns = new RpcEndpointCooldowns();

  createProvider(chainMetadata: ChainMetadataForAltVM): Promise<IProvider> {
    return SvmProvider.connect(chainMetadata);
  }

  async createSigner(
    chainMetadata: ChainMetadataForAltVM,
    config: SignerConfig,
  ): Promise<AltVM.ISigner<AnnotatedTx, TxReceipt>> {
    return SvmSigner.connectWithSigner(chainMetadata, config.privateKey);
  }

  async createSubmitter<TConfig extends TransactionSubmitterConfig>(
    chainMetadata: ChainMetadataForAltVM,
    config: TConfig,
  ): Promise<ITransactionSubmitter> {
    const submitterConfig: TransactionSubmitterConfig = config;
    const { chain } = submitterConfig;

    switch (submitterConfig.type) {
      case SubmitterType.JsonRpc: {
        const signer = await SvmSigner.connectWithSigner(
          chainMetadata,
          submitterConfig.privateKey,
        );
        return new AltVMJsonRpcSubmitter(signer, { chain });
      }
      case SubmitterType.ImpersonatedAccount: {
        const signer = await SvmImpersonatingSigner.create(
          chainMetadata,
          submitterConfig.userAddress,
        );
        return new AltVMImpersonatedSubmitter(signer, { chain });
      }
      case SubmitterType.File:
        throw new Error(
          `File submission is a Node/CLI-layer concern and is not available via the browser-safe Sealevel provider (submitter type: ${submitterConfig.type})`,
        );
      default: {
        const _exhaustive: never = submitterConfig;
        throw new Error(`Unhandled submitter type: ${_exhaustive}`);
      }
    }
  }

  createIsmArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: {
      knownDomainIds?: NonEmptyArray<number>;
    } & ArtifactManagerReadContext,
  ): IRawIsmArtifactManager {
    const rpc = this.resolveReadRpc(chainMetadata, context);
    return new SvmIsmArtifactManager(
      {
        chainName: chainMetadata.name,
        knownDomainIds: context?.knownDomainIds,
      },
      rpc,
    );
  }

  createHookArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: { mailbox?: string } & ArtifactManagerReadContext,
  ): IRawHookArtifactManager {
    const rpc = this.resolveReadRpc(chainMetadata, context);
    const mailbox = context?.mailbox
      ? parseAddress(context.mailbox)
      : undefined;
    return new SvmHookArtifactManager(
      {
        chainName: chainMetadata.name,
        domainId: chainMetadata.domainId,
        addresses: { mailbox },
      },
      rpc,
    );
  }

  createWarpArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: { mailbox?: string } & ArtifactManagerReadContext,
  ): IRawWarpArtifactManager {
    const rpc = this.resolveReadRpc(chainMetadata, context);
    return new SvmWarpArtifactManager({ chainName: chainMetadata.name }, rpc);
  }

  createMailboxArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: ArtifactManagerReadContext,
  ): IRawMailboxArtifactManager {
    const rpc = this.resolveReadRpc(chainMetadata, context);
    return new SvmMailboxArtifactManager(
      { chainName: chainMetadata.name, domainId: chainMetadata.domainId },
      rpc,
    );
  }

  createValidatorAnnounceArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: ArtifactManagerReadContext,
  ): IRawValidatorAnnounceArtifactManager {
    const rpc = this.resolveReadRpc(chainMetadata, context);
    return new SvmValidatorAnnounceArtifactManager(rpc, chainMetadata.domainId);
  }

  createFeeArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context: FeeArtifactManagerContext,
  ): IRawFeeArtifactManager | null {
    const rpc = this.resolveReadRpc(chainMetadata, context);
    return new SvmFeeArtifactManager(
      {
        chainName: chainMetadata.name,
        domainId: chainMetadata.domainId,
        salt: resolveFeeSalt(chainMetadata.name),
      },
      rpc,
      { knownRoutersPerDomain: context.knownRoutersPerDomain },
    );
  }

  getMinGas(): MinimumRequiredGasByAction {
    return {
      CORE_DEPLOY_GAS: 10_000_000_000n,
      // Base-router case: ~2.6 SOL covers program account rent + token PDA
      // rent + ATA payer funding. Feature-heavy deploys (cross-collateral,
      // fee program, custom ISM/hook) need more — use getMinGasForWarpDeploy
      // for the composable equivalent.
      WARP_DEPLOY_GAS: WARP_DEPLOY_BASE_LAMPORTS,
      TEST_SEND_GAS: 0n,
      AVS_GAS: 0n,
      ISM_DEPLOY_GAS: 0n,
      HOOK_DEPLOY_GAS: 0n,
    };
  }

  /**
   * The RPC of the caller's `readProvider` when one is given, else the
   * failover read client. A `readProvider` that is not a Sealevel provider is
   * rejected rather than silently replaced by the failover client.
   */
  private resolveReadRpc(
    chainMetadata: ChainMetadataForAltVM,
    context: ArtifactManagerReadContext | undefined,
  ): SvmRpc {
    const readProvider = context?.readProvider;
    if (isNullish(readProvider)) return this.createReadRpc(chainMetadata);
    assert(
      readProvider instanceof SvmProvider,
      `Read provider for chain ${chainMetadata.name} is not a Sealevel provider`,
    );
    return readProvider.getRpc();
  }

  /**
   * Read client over every RPC URL of the chain, sharing this provider's
   * cooldowns. Its logger is created with the client, not at module load or
   * provider construction, so a root logger reconfigured after either (e.g.
   * by the CLI) is honored.
   */
  private createReadRpc(chainMetadata: ChainMetadataForAltVM): SvmRpc {
    return createResilientRpc(
      this.getRpcUrls(chainMetadata),
      this.rpcCooldowns,
      rootLogger.child({ module: 'svm-resilient-rpc' }),
    );
  }

  /**
   * The first URL must be a valid http(s) URL without embedded credentials
   * (`user:pass@`, which fetch rejects). Invalid backup URLs are skipped with a
   * warning, so configs that only ever used the first URL keep working.
   * Exact duplicate URLs keep only their first occurrence, so a repeated URL
   * doesn't take several failover slots. Messages name the chain and the
   * URL's index in the chain metadata `rpcUrls`, never the URL (it may embed
   * keys). The logger is created per call, as in `createReadRpc`.
   */
  private getRpcUrls(
    chainMetadata: ChainMetadataForAltVM,
  ): NonEmptyArray<string> {
    const [firstUrl, ...backupUrls] = (chainMetadata.rpcUrls ?? []).map(
      (rpc) => rpc.http,
    );
    assert(firstUrl !== undefined, 'At least one RPC URL is required');
    assert(
      isHttpUrl(firstUrl),
      `The first RPC URL must be a valid http(s) URL for chain ${chainMetadata.name}`,
    );
    const logger = rootLogger.child({ module: 'SvmProtocolProvider' });
    const validBackupUrls: string[] = [];
    backupUrls.forEach((url, i) => {
      if (isHttpUrl(url)) {
        validBackupUrls.push(url);
        return;
      }
      logger.warn(
        { chain: chainMetadata.name, metadataRpcUrlIndex: i + 1 },
        'Skipping backup RPC URL that is not a valid http(s) URL',
      );
    });
    const uniqueBackupUrls = [...new Set(validBackupUrls)].filter(
      (url) => url !== firstUrl,
    );
    return [firstUrl, ...uniqueBackupUrls];
  }
}

function isHttpUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch (error: unknown) {
    if (error instanceof TypeError) return false;
    throw error;
  }
  // fetch refuses URLs with userinfo; credentials in the path/query are fine.
  if (url.username !== '' || url.password !== '') return false;
  return url.protocol === 'http:' || url.protocol === 'https:';
}
