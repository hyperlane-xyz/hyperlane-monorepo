/**
 * Deploy a release candidate from the hyperlane context and hand ownership
 * and program upgrade authority to the chain's Squads vault.
 *
 *   pnpm tsx scripts/sealevel-helpers/deploy-svm-ism.ts -e mainnet3 --chains sonicsvm eclipsemainnet --type multisig
 *   pnpm tsx scripts/sealevel-helpers/deploy-svm-ism.ts -e mainnet3 --chains solanamainnet --type composite
 *
 * Both types set default_ism in core/program-ids.json after handoff.
 * Run update-multisig-ism-config.ts to propose the mailbox change through
 * Squads and update the registry after the proposal executes.
 */
import { existsSync } from 'fs';

import bs58 from 'bs58';
import chalk from 'chalk';
import path from 'path';
import { pathToFileURL } from 'url';

import {
  type SealevelDeployedIsm,
  SealevelIsmArtifactManager,
  SealevelSigner,
  getProgramUpgradeAuthority,
  getSetUpgradeAuthorityInstruction,
} from '@hyperlane-xyz/sealevel-sdk';
import {
  ArtifactState,
  type ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type CompositeIsmArtifactConfig,
  type DomainMultisigConfig,
  type RoutingMessageIdMultisigIsmArtifactConfig,
} from '@hyperlane-xyz/provider-sdk/ism';
import {
  ChainMetadataManager,
  type ChainName,
  IsmType,
} from '@hyperlane-xyz/sdk';
import {
  ProtocolType,
  assert,
  eqAddressSol,
  nonEmptyArray,
  rootLogger,
} from '@hyperlane-xyz/utils';
import { mergeJson, readJson, writeJson } from '@hyperlane-xyz/utils/fs';
import { address } from '@solana/kit';
import { Contexts } from '../../config/contexts.js';
import { getChain, getChainMetadata } from '../../config/registry.js';
import { getDeployerKey } from '../../src/agents/key-utils.js';
import { chainsToSkip } from '../../src/config/chain.js';
import { DeployEnvironment } from '../../src/config/deploy-environment.js';
import { squadsConfigs } from '../../src/config/squads.js';
import {
  SvmMultisigConfigMap,
  coreProgramIdsPath,
  loadCoreProgramIds,
} from '../../src/utils/sealevel.js';
import {
  buildCompositeConfig,
  ismConfigPath,
  SvmIsmType,
} from '../../src/utils/svm-ism.js';
import { chainIsProtocol } from '../../src/utils/utils.js';
import { getAgentConfig, getArgs, withChains } from '../agent-utils.js';
import { getEnvironmentConfig } from '../core-utils.js';

const logger = rootLogger.child({ module: 'deploy-svm-ism' });

type SvmIsmConfig =
  | CompositeIsmArtifactConfig
  | RoutingMessageIdMultisigIsmArtifactConfig;

/**
 * Load the SVM deployer key from GCP and return a base58-encoded keypair string
 * suitable for SealevelSigner.connectWithSigner.
 */
async function loadDeployerKey(
  environment: DeployEnvironment,
): Promise<string> {
  const agentConfig = getAgentConfig(Contexts.Hyperlane, environment);
  const key = getDeployerKey(agentConfig, 'solanamainnet');
  await key.fetch();
  const keypairBytes = key.privateKeyForProtocol(ProtocolType.Sealevel);
  return bs58.encode(keypairBytes);
}

/**
 * Convert the hyperlane-context multisig config (keyed by chain name with
 * IsmType) into the svm-sdk's routing message-id multisig ISM domains map
 * (keyed by domain ID).
 */
function buildDomainMap(
  config: SvmMultisigConfigMap,
): Record<number, DomainMultisigConfig> {
  const domains: Record<number, DomainMultisigConfig> = {};
  for (const [remoteChain, entry] of Object.entries(config)) {
    const meta = getChain(remoteChain);
    domains[meta.domainId] = {
      validators: nonEmptyArray(entry.validators),
      threshold: entry.threshold,
    };
  }
  return domains;
}

export async function deployOrResumeIsm(
  writer: Pick<
    ArtifactWriter<SvmIsmConfig, SealevelDeployedIsm>,
    'create' | 'update'
  >,
  config: SvmIsmConfig,
  programIdsPath: string,
) {
  let programId: SealevelDeployedIsm['programId'];
  if (existsSync(programIdsPath)) {
    const existing = readJson<{ program_id: string }>(programIdsPath);
    programId = address(existing.program_id);
    logger.info(chalk.gray(`  Already deployed: ${programId}`));
  } else {
    const [deployed, receipts] = await writer.create({
      artifactState: ArtifactState.NEW,
      config,
    });
    programId = deployed.deployed.programId;
    logger.info(
      chalk.green(
        `  Deployed + configured: ${programId} (${receipts.length} txs)`,
      ),
    );
    writeJson(programIdsPath, { program_id: programId });
  }

  // Both writers transfer ownership during create. Verify it and the
  // configuration before promoting a new or resumed candidate.
  const changes = await writer.update({
    artifactState: ArtifactState.DEPLOYED,
    config,
    deployed: { address: programId, programId },
  });
  assert(
    changes.length === 0,
    `ISM ${programId} differs from the expected owner or configuration: ${changes.map((tx) => tx.annotation).join(', ')}`,
  );
  return programId;
}

export function recordIsmDeployment(
  hyperlaneDir: string,
  coreIdsPath: string,
  programId: SealevelDeployedIsm['programId'],
) {
  writeJson(path.join(hyperlaneDir, 'program-ids.json'), {
    program_id: programId,
  });
  mergeJson(coreIdsPath, { default_ism: programId });
}

// ── Per-chain processing ───────────────────────────────────────────────

async function processChain(
  chain: ChainName,
  environment: DeployEnvironment,
  deployerKeyBase58: string,
  type: SvmIsmType,
) {
  const coreProgramIds = loadCoreProgramIds(environment, chain);
  const chainMeta = getChain(chain);
  const squadsConfig = squadsConfigs[chain];
  if (!squadsConfig) throw new Error(`No Squads config for ${chain}`);
  const vaultAddress = address(squadsConfig.vault);

  // Connect svm-sdk signer
  const signer = await SealevelSigner.connectWithSigner(
    chainMeta,
    deployerKeyBase58,
  );
  const rpc = signer.getRpc();
  const deployerAddress = address(signer.getSignerAddress());

  logger.info(chalk.cyan(`\n${'='.repeat(60)}`));
  logger.info(chalk.cyan.bold(`Chain: ${chain}`));
  logger.info(chalk.cyan(`${'='.repeat(60)}`));
  logger.info(chalk.gray(`  Mailbox:      ${coreProgramIds.mailbox}`));
  logger.info(chalk.gray(`  Squads vault: ${vaultAddress}`));
  logger.info(chalk.gray(`  Deployer:     ${deployerAddress}`));

  const configPath = ismConfigPath(environment, chain, type);
  const hyperlaneDir = path.dirname(configPath);
  const programIdsPath = path.resolve(
    hyperlaneDir,
    '..',
    Contexts.ReleaseCandidate,
    'program-ids.json',
  );
  logger.info(chalk.gray(`  Config: ${configPath}`));
  const config: SvmIsmConfig =
    type === SvmIsmType.Composite
      ? buildCompositeConfig(
          readJson(configPath),
          vaultAddress,
          new ChainMetadataManager(getChainMetadata()),
        )
      : {
          type: IsmType.ROUTING_MESSAGE_ID_MULTISIG,
          owner: vaultAddress,
          domains: buildDomainMap(readJson(configPath)),
        };
  const manager = new SealevelIsmArtifactManager(
    rpc,
    config.type === IsmType.ROUTING_MESSAGE_ID_MULTISIG
      ? nonEmptyArray(Object.keys(config.domains).map(Number))
      : undefined,
  );
  const writer = manager.createWriter(config.type, signer);
  const programAddress = await deployOrResumeIsm(
    writer,
    config,
    programIdsPath,
  );

  logger.info(chalk.yellow('Set upgrade authority'));

  const currentAuthority = await getProgramUpgradeAuthority(
    rpc,
    programAddress,
  );
  if (currentAuthority && eqAddressSol(currentAuthority, vaultAddress)) {
    logger.info(chalk.gray('  Already set to vault'));
  } else {
    assert(
      currentAuthority && eqAddressSol(currentAuthority, deployerAddress),
      `Unexpected upgrade authority for ${programAddress}: ${currentAuthority}`,
    );
    const authIx = await getSetUpgradeAuthorityInstruction(
      programAddress,
      deployerAddress,
      vaultAddress,
    );
    const authReceipt = await signer.send({ instructions: [authIx] });
    logger.info(
      chalk.green(
        `  Upgrade auth -> ${vaultAddress}: ${authReceipt.signature}`,
      ),
    );
  }

  recordIsmDeployment(
    hyperlaneDir,
    coreProgramIdsPath(environment, chain),
    programAddress,
  );
  logger.info(
    `Set default_ism to ${programAddress} in core/program-ids.json. Run update-multisig-ism-config.ts to propose the mailbox change through Squads.`,
  );

  return programAddress;
}

// ── Main ───────────────────────────────────────────────────────────────

async function main() {
  const {
    environment,
    chains: chainsArg,
    type,
  } = await withChains(getArgs()).option('type', {
    choices: Object.values(SvmIsmType),
    demandOption: true,
    describe: 'SVM ISM program to deploy',
  }).argv;

  const envConfig = getEnvironmentConfig(environment);
  const chains =
    !chainsArg || chainsArg.length === 0
      ? envConfig.supportedChainNames.filter(
          (c) =>
            chainIsProtocol(c, ProtocolType.Sealevel) &&
            !chainsToSkip.includes(c) &&
            (type === SvmIsmType.Multisig ||
              existsSync(ismConfigPath(environment, c, type))),
        )
      : chainsArg;
  assert(chains.length > 0, `No Sealevel chains selected for ${environment}`);
  for (const chain of chains) {
    assert(
      envConfig.supportedChainNames.includes(chain),
      `Unsupported chain for ${environment}: ${chain}`,
    );
    assert(
      chainIsProtocol(chain, ProtocolType.Sealevel),
      `Expected Sealevel chain, got ${chain}`,
    );
    assert(
      !chainsToSkip.includes(chain),
      `Chain is skipped for Sealevel deploys: ${chain}`,
    );
  }

  logger.info(
    chalk.cyan.bold(
      `Deploy rc ${type} ISM on ${chains.join(', ')} (${environment})`,
    ),
  );

  // Load deployer key from GCP
  logger.info('Loading deployer key from GCP...');
  const deployerKeyBase58 = await loadDeployerKey(environment);
  logger.info(chalk.gray('Deployer key loaded'));

  const results = [];
  for (const chain of chains) {
    try {
      const programId = await processChain(
        chain,
        environment,
        deployerKeyBase58,
        type,
      );
      results.push({ chain, programId });
    } catch (error) {
      logger.error(chalk.red(`Failed ${chain}:`), error);
      results.push({ chain, programId: undefined });
    }
  }

  console.table(results);
  const failedChains = results.filter((r) => !r.programId).map((r) => r.chain);
  assert(
    failedChains.length === 0,
    `Deployment failed for chains: ${failedChains.join(', ')}`,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((err) => {
    logger.error('Fatal error:', err);
    process.exit(1);
  });
}
