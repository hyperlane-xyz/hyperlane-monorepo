import {
  address,
  createNoopSigner,
  isSignerRole,
  isWritableRole,
} from '@solana/kit';
import { PublicKey, TransactionInstruction } from '@solana/web3.js';
import { resolve } from 'path';

import { ArtifactState } from '@hyperlane-xyz/provider-sdk/artifact';
import {
  type CompositeIsmArtifactConfig,
  assertIsmSupportedAsMailboxDefault,
  ismConfigToArtifact,
} from '@hyperlane-xyz/provider-sdk/ism';
import {
  type ChainMap,
  type ChainMetadataManager,
  type ChainName,
  CompositeIsmConfigSchema,
  type CompositeIsmNodeConfig,
  CompositeIsmNodeType,
  type CompositeMultisigMessageIdNodeConfig,
  type CompositeRoutingNodeConfig,
  IsmType,
  altVmChainLookup,
} from '@hyperlane-xyz/sdk';
import {
  type AnnotatedSealevelTransaction,
  CompositeIsmInstructionKind,
  SealevelCompositeIsmWriter,
  SealevelSigner,
  createRpc,
  decodeCompositeIsmInstruction,
  detectIsmType,
  getProgramUpgradeAuthority,
} from '@hyperlane-xyz/sealevel-sdk';
import { assert, eqAddressSol } from '@hyperlane-xyz/utils';
import { readJson } from '@hyperlane-xyz/utils/fs';

import { Contexts } from '../../config/contexts.js';
import type { DeployEnvironment } from '../config/deploy-environment.js';
import { getSquadsKeys } from '../config/squads.js';

import { getMonorepoRoot } from './utils.js';

export enum SvmIsmType {
  Multisig = 'multisig',
  Composite = 'composite',
}

// Leave room for validator signatures in legacy synthetic warp deliveries.
export const LEGACY_MULTISIG_MAX_THRESHOLD = 4;

export function ismConfigDir(environment: DeployEnvironment, type: SvmIsmType) {
  return resolve(
    getMonorepoRoot(),
    'rust/sealevel/environments',
    environment,
    type === SvmIsmType.Composite ? 'composite-ism' : 'multisig-ism-message-id',
  );
}

export function ismConfigPath(
  environment: DeployEnvironment,
  chain: ChainName,
  type: SvmIsmType,
  context = Contexts.Hyperlane,
): string {
  const file =
    type === SvmIsmType.Composite
      ? 'composite-ism-config.json'
      : 'multisig-config.json';
  return resolve(ismConfigDir(environment, type), chain, context, file);
}

export function buildCompositeConfig(
  input: unknown,
  vault: string,
  metadata: ChainMetadataManager,
): CompositeIsmArtifactConfig {
  const config = CompositeIsmConfigSchema.parse(input);
  assert(
    eqAddressSol(config.owner, vault),
    `Expected composite ISM owner to be Squads vault ${vault}`,
  );

  // The generic converter skips unresolved origins. Require a unique domain
  // for every configured route before spending funds on a new program.
  const domains = new Set<number>();
  const artifact = ismConfigToArtifact(config, {
    ...altVmChainLookup(metadata),
    getDomainId(chain) {
      const domain = metadata.getDomainId(chain);
      assert(!domains.has(domain), `Duplicate domain ${domain} for ${chain}`);
      domains.add(domain);
      return domain;
    },
  });
  assert(
    artifact.config.type === IsmType.COMPOSITE,
    'Expected a composite ISM',
  );
  assertIsmSupportedAsMailboxDefault(artifact, 'SVM mailbox default ISM');
  return artifact.config;
}

// Both ISMs use the same instruction discriminator. Resolve the actual
// program type before interpreting any governance instruction.
export async function getDefaultIsmType(
  metadata: ChainMetadataManager,
  chain: ChainName,
  programId: string,
) {
  const type = await detectIsmType(
    createRpc(metadata.getRpcUrl(chain)),
    address(programId),
  );
  assert(
    type === IsmType.COMPOSITE || type === IsmType.ROUTING_MESSAGE_ID_MULTISIG,
    `Unsupported default ISM ${programId} on ${chain}: ${type}`,
  );
  return type === IsmType.COMPOSITE
    ? SvmIsmType.Composite
    : SvmIsmType.Multisig;
}

// Build unsigned instructions using the vault as the on-chain owner. The
// Squads proposer signs the outer transaction separately.
export async function getCompositeUpdates(
  metadata: ChainMetadataManager,
  environment: DeployEnvironment,
  chain: ChainName,
  program: string,
  context = Contexts.Hyperlane,
) {
  const programId = address(program);
  const vault = address(getSquadsKeys(chain).vault.toBase58());
  const config = buildCompositeConfig(
    readJson(ismConfigPath(environment, chain, SvmIsmType.Composite, context)),
    vault,
    metadata,
  );
  const signer = await SealevelSigner.connectWithSigner(
    metadata.getChainMetadata(chain),
    createNoopSigner(vault),
  );
  const rpc = signer.getRpc();
  const authority = await getProgramUpgradeAuthority(rpc, programId);
  assert(
    authority === vault,
    `Unexpected upgrade authority for ${program}: ${authority}`,
  );
  const writer = new SealevelCompositeIsmWriter(
    { program: { programId } },
    rpc,
    signer,
  );
  return writer.update({
    artifactState: ArtifactState.DEPLOYED,
    deployed: { address: programId, programId },
    config,
  });
}

// A validator refresh must never reset an emergency pause or change ownership.
// Validate the entire diff before submitting the first Squads proposal.
export function compositeDomainInstructions(
  changes: AnnotatedSealevelTransaction[],
) {
  return changes.flatMap((tx) =>
    tx.instructions.map((ix) => {
      const data = Buffer.from(ix.data ?? []);
      const { kind } = decodeCompositeIsmInstruction(data);
      assert(
        kind === CompositeIsmInstructionKind.SetDomainIsm ||
          kind === CompositeIsmInstructionKind.RemoveDomainIsm,
        `Unexpected ${CompositeIsmInstructionKind[kind]} during composite validator update`,
      );
      return new TransactionInstruction({
        programId: new PublicKey(ix.programAddress),
        keys: (ix.accounts ?? []).map(({ address, role }) => ({
          pubkey: new PublicKey(address),
          isSigner: isSignerRole(role),
          isWritable: isWritableRole(role),
        })),
        data,
      });
    }),
  );
}

// Refuse to flatten custom domain policies into validator lists.
export function getMultisigRoutingNode(root: CompositeIsmNodeConfig) {
  const nodes =
    root.type === CompositeIsmNodeType.AGGREGATION ? root.subIsms : [root];
  const routing = nodes.find(
    (
      node,
    ): node is CompositeRoutingNodeConfig & {
      domains: ChainMap<CompositeMultisigMessageIdNodeConfig>;
    } =>
      node.type === CompositeIsmNodeType.ROUTING &&
      !!node.domains &&
      Object.values(node.domains).every(
        (child) => child.type === CompositeIsmNodeType.MULTISIG_MESSAGE_ID,
      ),
  );
  assert(routing, 'Expected a routing node with message-ID multisigs');
  return routing;
}
