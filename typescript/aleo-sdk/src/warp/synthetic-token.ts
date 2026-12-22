import {
  type ArtifactDeployed,
  type ArtifactNew,
  type ArtifactReader,
  ArtifactState,
  type ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type DeployedWarpAddress,
  type RawSyntheticWarpArtifactConfig,
  TokenType,
} from '@hyperlane-xyz/provider-sdk/warp';
import { assert } from '@hyperlane-xyz/utils';

import type { AnyAleoNetworkClient } from '../clients/base.js';
import type { AleoSigner } from '../clients/signer.js';
import { toAleoAddress } from '../utils/helper.crypto.js';
import { fromAleoAddress, getProgramSuffix } from '../utils/helper.js';
import {
  type AleoReceipt,
  type AleoWarpChainConfig,
  type AleoTransactionWithMetadata,
  type OnChainArtifactManagers,
  aleoWarpFieldsToArtifactApi,
} from '../utils/types.js';

import { getSyntheticWarpTokenConfig } from './warp-query.js';
import {
  getCreateSyntheticTokenTx,
  scaleToRemoteDecimals,
  getPostDeploymentUpdateTxs,
  getWarpTokenUpdateTxs,
} from './warp-tx.js';

function withErrorContext(context: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${context}: ${message}`);
}

export class AleoSyntheticTokenReader implements ArtifactReader<
  RawSyntheticWarpArtifactConfig,
  DeployedWarpAddress
> {
  constructor(
    protected readonly aleoClient: AnyAleoNetworkClient,
    protected readonly onChainArtifactManagers: OnChainArtifactManagers,
  ) {}

  async read(
    address: string,
  ): Promise<
    ArtifactDeployed<RawSyntheticWarpArtifactConfig, DeployedWarpAddress>
  > {
    // Fetch token config using internal Aleo types
    const token = await getSyntheticWarpTokenConfig(
      this.aleoClient,
      address,
      this.onChainArtifactManagers.ismManagerAddress,
      this.onChainArtifactManagers.hookManagerAddress,
    ).catch((error: unknown) => {
      throw withErrorContext(
        `Failed to read synthetic warp token ${address} (ismManager=${this.onChainArtifactManagers.ismManagerAddress}, hookManager=${this.onChainArtifactManagers.hookManagerAddress})`,
        error,
      );
    });

    // Convert to provider-sdk artifact format
    const { destinationGas, remoteRouters, interchainSecurityModule, hook } =
      aleoWarpFieldsToArtifactApi(token);
    const config: RawSyntheticWarpArtifactConfig = {
      type: TokenType.synthetic,
      owner: token.owner,
      mailbox: token.mailbox,
      destinationGas,
      remoteRouters,
      interchainSecurityModule,
      hook,
      name: token.name,
      symbol: token.symbol,
      decimals: token.decimals,
      scale: token.scale,
    };

    return {
      artifactState: ArtifactState.DEPLOYED,
      config,
      deployed: {
        address,
      },
    };
  }
}

export class AleoSyntheticTokenWriter
  extends AleoSyntheticTokenReader
  implements
    ArtifactWriter<RawSyntheticWarpArtifactConfig, DeployedWarpAddress>
{
  constructor(
    protected readonly chainConfig: AleoWarpChainConfig,
    aleoClient: AnyAleoNetworkClient,
    private readonly signer: AleoSigner,
  ) {
    super(aleoClient, chainConfig.onChainArtifactManagers);
  }

  async create(
    artifact: ArtifactNew<RawSyntheticWarpArtifactConfig>,
  ): Promise<
    [
      ArtifactDeployed<RawSyntheticWarpArtifactConfig, DeployedWarpAddress>,
      AleoReceipt[],
    ]
  > {
    const { config } = artifact;
    const remoteDecimals = scaleToRemoteDecimals(config.decimals, config.scale);
    const allReceipts: AleoReceipt[] = [];
    const signerAddress = this.signer.getSignerAddress();

    // Get mailbox suffix for deployment
    const { programId: mailboxProgramId } = fromAleoAddress(config.mailbox);
    const mailboxSuffix = getProgramSuffix(mailboxProgramId);

    // Resolve token suffix from preferred setting or generate a collision-free one
    const tokenSuffix = await this.signer.getWarpTokenSuffix('synthetic');

    // Deploy synthetic token program
    const programs = await this.signer
      .deployProgram('hyp_synthetic', mailboxSuffix, tokenSuffix)
      .catch((error: unknown) => {
        throw withErrorContext(
          `Failed to deployProgram(hyp_synthetic) for mailbox ${config.mailbox} (signer=${signerAddress})`,
          error,
        );
      });

    const tokenProgramId = programs['hyp_synthetic'];
    assert(
      tokenProgramId,
      'Expected synthetic token program to be deployed but none was found in deployment mapping',
    );

    // Initialize token
    const initTx = getCreateSyntheticTokenTx(
      tokenProgramId,
      config.name,
      config.symbol,
      config.decimals,
      remoteDecimals,
    );
    const initReceipt = await this.signer
      .sendAndConfirmTransaction(initTx)
      .catch((error: unknown) => {
        throw withErrorContext(
          `Failed to initialize synthetic warp token program ${tokenProgramId} (signer=${signerAddress})`,
          error,
        );
      });
    allReceipts.push(initReceipt);

    const tokenAddress = toAleoAddress(tokenProgramId);

    // Perform post-deployment updates (ISM setup and router enrollment)
    const postDeploymentTxs = getPostDeploymentUpdateTxs(tokenAddress, config);

    for (const tx of postDeploymentTxs) {
      const receipt = await this.signer
        .sendAndConfirmTransaction(tx)
        .catch((error: unknown) => {
          throw withErrorContext(
            `Failed post-deployment step ${tx.programName}.${tx.functionName} for synthetic warp token ${tokenAddress} (signer=${signerAddress})`,
            error,
          );
        });
      allReceipts.push(receipt);
    }

    const deployedArtifact: ArtifactDeployed<
      RawSyntheticWarpArtifactConfig,
      DeployedWarpAddress
    > = {
      artifactState: ArtifactState.DEPLOYED,
      config: artifact.config,
      deployed: {
        address: tokenAddress,
      },
    };

    return [deployedArtifact, allReceipts];
  }

  async update(
    artifact: ArtifactDeployed<
      RawSyntheticWarpArtifactConfig,
      DeployedWarpAddress
    >,
  ): Promise<AleoTransactionWithMetadata[]> {
    // Read current state from chain
    const currentArtifact = await this.read(artifact.deployed.address);

    // Generate update transactions
    return getWarpTokenUpdateTxs(
      this.chainConfig.chainName,
      artifact,
      currentArtifact,
    );
  }
}
