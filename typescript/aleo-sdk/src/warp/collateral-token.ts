import {
  type ArtifactDeployed,
  type ArtifactNew,
  type ArtifactReader,
  ArtifactState,
  type ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type DeployedWarpAddress,
  type RawCollateralWarpArtifactConfig,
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

import { getCollateralWarpTokenConfig } from './warp-query.js';
import {
  getCreateCollateralTokenTx,
  getPostDeploymentUpdateTxs,
  getWarpTokenUpdateTxs,
} from './warp-tx.js';

function withErrorContext(context: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`${context}: ${message}`);
}

export class AleoCollateralTokenReader implements ArtifactReader<
  RawCollateralWarpArtifactConfig,
  DeployedWarpAddress
> {
  constructor(
    protected readonly aleoClient: AnyAleoNetworkClient,
    protected readonly onChainArtifactManagers: OnChainArtifactManagers,
  ) {}

  async read(
    address: string,
  ): Promise<
    ArtifactDeployed<RawCollateralWarpArtifactConfig, DeployedWarpAddress>
  > {
    // Fetch token config using internal Aleo types
    const token = await getCollateralWarpTokenConfig(
      this.aleoClient,
      address,
      this.onChainArtifactManagers.ismManagerAddress,
      this.onChainArtifactManagers.hookManagerAddress,
    ).catch((error: unknown) => {
      throw withErrorContext(
        `Failed to read collateral warp token ${address} (ismManager=${this.onChainArtifactManagers.ismManagerAddress}, hookManager=${this.onChainArtifactManagers.hookManagerAddress})`,
        error,
      );
    });

    // Convert to provider-sdk artifact format
    const { destinationGas, remoteRouters, interchainSecurityModule, hook } =
      aleoWarpFieldsToArtifactApi(token);
    const config: RawCollateralWarpArtifactConfig = {
      type: TokenType.collateral,
      owner: token.owner,
      mailbox: token.mailbox,
      destinationGas,
      remoteRouters,
      interchainSecurityModule,
      hook,
      token: token.token,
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

export class AleoCollateralTokenWriter
  extends AleoCollateralTokenReader
  implements
    ArtifactWriter<RawCollateralWarpArtifactConfig, DeployedWarpAddress>
{
  constructor(
    protected readonly chainConfig: AleoWarpChainConfig,
    aleoClient: AnyAleoNetworkClient,
    private readonly signer: AleoSigner,
  ) {
    super(aleoClient, chainConfig.onChainArtifactManagers);
  }

  async create(
    artifact: ArtifactNew<RawCollateralWarpArtifactConfig>,
  ): Promise<
    [
      ArtifactDeployed<RawCollateralWarpArtifactConfig, DeployedWarpAddress>,
      AleoReceipt[],
    ]
  > {
    const { config } = artifact;
    const allReceipts: AleoReceipt[] = [];
    const signerAddress = this.signer.getSignerAddress();

    // Get mailbox suffix for deployment
    const { programId: mailboxProgramId } = fromAleoAddress(config.mailbox);
    const mailboxSuffix = getProgramSuffix(mailboxProgramId);

    // Resolve token suffix from preferred setting or generate a collision-free one
    const tokenSuffix = await this.signer.getWarpTokenSuffix('collateral');

    // Deploy collateral token program
    const programs = await this.signer
      .deployProgram('hyp_collateral', mailboxSuffix, tokenSuffix)
      .catch((error: unknown) => {
        throw withErrorContext(
          `Failed to deployProgram(hyp_collateral) for mailbox ${config.mailbox} (signer=${signerAddress})`,
          error,
        );
      });

    const tokenProgramId = programs['hyp_collateral'];
    assert(
      tokenProgramId,
      'Expected collateral token program to be deployed but none was found in deployment mapping',
    );

    // Initialize token
    const initTx = await getCreateCollateralTokenTx(
      this.aleoClient,
      tokenProgramId,
      config.token,
    );
    const initReceipt = await this.signer
      .sendAndConfirmTransaction(initTx)
      .catch((error: unknown) => {
        throw withErrorContext(
          `Failed to initialize collateral warp token program ${tokenProgramId} (token=${config.token}, signer=${signerAddress})`,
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
            `Failed post-deployment step ${tx.programName}.${tx.functionName} for collateral warp token ${tokenAddress} (signer=${signerAddress})`,
            error,
          );
        });
      allReceipts.push(receipt);
    }

    const deployedArtifact: ArtifactDeployed<
      RawCollateralWarpArtifactConfig,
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
      RawCollateralWarpArtifactConfig,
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
