import type {
  AltVM,
  ChainMetadataForAltVM,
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
  type Logger,
  type NonEmptyArray,
  assert,
  rootLogger,
} from '@hyperlane-xyz/utils';
import { address as parseAddress } from '@solana/kit';

import { type IRawMailboxArtifactManager } from '@hyperlane-xyz/provider-sdk/mailbox';
import {
  type FeeReadContext,
  type IRawFeeArtifactManager,
} from '@hyperlane-xyz/provider-sdk/fee';
import { type IRawValidatorAnnounceArtifactManager } from '@hyperlane-xyz/provider-sdk/validator-announce';
import { SvmMailboxArtifactManager } from '../core/mailbox-artifact-manager.js';
import { SvmValidatorAnnounceArtifactManager } from '../core/validator-announce-artifact-manager.js';
import { SvmFeeArtifactManager } from '../fee/fee-artifact-manager.js';
import { resolveFeeSalt } from '../fee/types.js';
import { SvmHookArtifactManager } from '../hook/hook-artifact-manager.js';
import { SvmIsmArtifactManager } from '../ism/ism-artifact-manager.js';
import { RpcEndpointCooldowns } from '../rpc-failover.js';
import { createResilientRpc } from '../rpc.js';
import { SvmWarpArtifactManager } from '../warp/warp-artifact-manager.js';
import { SvmImpersonatingSigner } from './impersonating-signer.js';
import { SvmProvider, WARP_DEPLOY_BASE_LAMPORTS } from './provider.js';
import { SvmSigner } from './signer.js';

/**
 * Artifact managers read through a multi-URL resilient RPC client. Low-level
 * writers created by these managers read through the signer's RPC.
 *
 * Known limitation: orchestration layers that read through a manager before
 * delegating to its writers (e.g. deploy-sdk's WarpTokenWriter, HookWriter and
 * CoreWriter, whose inherited `read()` and nested ISM/hook/fee readers build
 * managers from chain metadata alone) still read through the resilient client.
 * If the first RPC URL fails mid-apply and the fallback endpoint lags behind
 * the one the signer submits to, those reads can be stale and lead to wrong
 * orchestration decisions — e.g. a failed immutable-type check, or creating a
 * nested ISM/hook/fee instead of updating it. These orchestration decisions can
 * still change which transactions the low-level writers build. To be fixed
 * separately by letting writer flows build managers that read through the signer.
 */
export class SvmProtocolProvider implements ProtocolProvider {
  /** Shared by the read clients of this provider instance only. */
  private readonly rpcCooldowns = new RpcEndpointCooldowns();
  private readonly logger: Logger = rootLogger.child({
    module: 'SvmProtocolProvider',
  });
  /**
   * Created per instance rather than at module load, so it follows a root
   * logger reconfigured after import (e.g. by the CLI).
   */
  private readonly rpcLogger: Logger = rootLogger.child({
    module: 'svm-resilient-rpc',
  });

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
    context?: { knownDomainIds?: NonEmptyArray<number> },
  ): IRawIsmArtifactManager {
    const rpc = createResilientRpc(
      this.getRpcUrls(chainMetadata),
      this.rpcCooldowns,
      this.rpcLogger,
    );
    return new SvmIsmArtifactManager(rpc, context?.knownDomainIds);
  }

  createHookArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context?: { mailbox?: string },
  ): IRawHookArtifactManager {
    const rpc = createResilientRpc(
      this.getRpcUrls(chainMetadata),
      this.rpcCooldowns,
      this.rpcLogger,
    );
    const mailbox = context?.mailbox
      ? parseAddress(context.mailbox)
      : undefined;
    return new SvmHookArtifactManager(rpc, chainMetadata.domainId, mailbox);
  }

  createWarpArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    _context?: { mailbox?: string },
  ): IRawWarpArtifactManager {
    const rpc = createResilientRpc(
      this.getRpcUrls(chainMetadata),
      this.rpcCooldowns,
      this.rpcLogger,
    );
    return new SvmWarpArtifactManager(rpc, {
      chainName: chainMetadata.name,
    });
  }

  createMailboxArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
  ): IRawMailboxArtifactManager {
    const rpc = createResilientRpc(
      this.getRpcUrls(chainMetadata),
      this.rpcCooldowns,
      this.rpcLogger,
    );
    return new SvmMailboxArtifactManager(rpc, chainMetadata.domainId);
  }

  createValidatorAnnounceArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
  ): IRawValidatorAnnounceArtifactManager {
    const rpc = createResilientRpc(
      this.getRpcUrls(chainMetadata),
      this.rpcCooldowns,
      this.rpcLogger,
    );
    return new SvmValidatorAnnounceArtifactManager(rpc, chainMetadata.domainId);
  }

  createFeeArtifactManager(
    chainMetadata: ChainMetadataForAltVM,
    context: FeeReadContext,
  ): IRawFeeArtifactManager | null {
    const rpc = createResilientRpc(
      this.getRpcUrls(chainMetadata),
      this.rpcCooldowns,
      this.rpcLogger,
    );
    return new SvmFeeArtifactManager(
      rpc,
      context,
      { domainId: chainMetadata.domainId, chainName: chainMetadata.name },
      resolveFeeSalt(chainMetadata.name),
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
   * The first URL must be a valid http(s) URL without embedded credentials
   * (`user:pass@`, which fetch rejects). Invalid backup URLs are skipped with a
   * warning, so configs that only ever used the first URL keep working.
   * Exact duplicate URLs keep only their first occurrence, so a repeated URL
   * doesn't take several failover slots. Messages name the chain and URL
   * index, never the URL (it may embed keys).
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
    const validBackupUrls: string[] = [];
    backupUrls.forEach((url, i) => {
      if (isHttpUrl(url)) {
        validBackupUrls.push(url);
        return;
      }
      this.logger.warn(
        { chain: chainMetadata.name, urlIndex: i + 1 },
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
