import {
  address as parseAddress,
  generateKeyPairSigner,
  isAddress,
  type Address,
  type Instruction,
  type TransactionSigner,
} from '@solana/kit';

import {
  type ArtifactDeployed,
  type ArtifactNew,
  type ArtifactReader,
  ArtifactState,
  type ArtifactWriter,
} from '@hyperlane-xyz/provider-sdk/artifact';
import {
  CompositeIsmNodeType,
  IsmType,
  type CompositeIsmArtifactConfig,
  type CompositeIsmNodeArtifactConfig,
} from '@hyperlane-xyz/provider-sdk/ism';
import {
  assert,
  deepEquals,
  isEmptyAddress,
  rootLogger,
} from '@hyperlane-xyz/utils';

import {
  decodeCompositeIsmStorageAccount,
  decodeDomainIsmStorageAccount,
  type IsmNode,
} from '../accounts/composite-ism.js';
import { encodeH160, encodeH256 } from '../codecs/shared.js';
import { resolveProgram } from '../deploy/resolve-program.js';
import {
  getInitializeCompositeIsmInstruction,
  getPauseCompositeIsmInstruction,
  getRemoveCompositeIsmDomainInstruction,
  getSetCompositeIsmDomainInstruction,
  getTransferCompositeIsmOwnershipInstruction,
  getUnpauseCompositeIsmInstruction,
  getUpdateCompositeIsmConfigInstruction,
} from '../instructions/composite-ism.js';
import {
  MAX_ROUTING_MESSAGE_ID_MULTISIG_THRESHOLD,
  MAX_ROUTING_MESSAGE_ID_MULTISIG_VALIDATORS_PER_DOMAIN,
} from '../instructions/multisig-ism-message-id.js';
import { deriveCompositeIsmStoragePda } from '../pda.js';
import { fetchAccountDataRaw } from '../rpc.js';
import {
  SOLANA_MAX_TRANSACTION_SIZE,
  chunkInstructionsBySize,
  estimateTransactionWireSize,
} from '../tx.js';
import type { SvmSigner } from '../clients/signer.js';
import type {
  AnnotatedSvmTransaction,
  SvmDeployedIsm,
  SvmProgramTarget,
  SvmReceipt,
  SvmRpc,
} from '../types.js';

import {
  fetchCompositeIsmStorageAccount,
  validatorBytesToHex,
} from './ism-query.js';

const DECIMAL_INTEGER_REGEX = /^\d+$/;
const DOMAIN_ID_REGEX = /^(0|[1-9]\d*)$/;
const ZERO_HEX_REGEX = /^0x0+$/i;

const logger = rootLogger.child({ module: 'composite-ism' });

/**
 * Deployment-time configuration for the SVM composite ISM writer.
 * Passed to the writer constructor; separate from the on-chain artifact config.
 */
export type SvmCompositeIsmWriterConfig = Readonly<{
  program: SvmProgramTarget;
}>;

function bytesToH256Hex(bytes: Uint8Array): string {
  return '0x' + Buffer.from(bytes).toString('hex');
}

/**
 * Recursively converts a wire-level `IsmNode` into the Artifact API's
 * `CompositeIsmNodeArtifactConfig` (domain-ID-keyed). `domains` is only
 * attached to whichever `routing`/`fallbackRouting` node is found — the
 * program enforces at most one such node per tree.
 */
function ismNodeToArtifactConfig(
  node: IsmNode,
  domains: Record<number, IsmNode>,
): CompositeIsmNodeArtifactConfig {
  switch (node.kind) {
    case CompositeIsmNodeType.TRUSTED_RELAYER:
      return {
        type: CompositeIsmNodeType.TRUSTED_RELAYER,
        relayer: node.relayer,
      };
    case CompositeIsmNodeType.MULTISIG_MESSAGE_ID:
      return {
        type: CompositeIsmNodeType.MULTISIG_MESSAGE_ID,
        validators: validatorBytesToHex(node.validators),
        threshold: node.threshold,
      };
    case CompositeIsmNodeType.AGGREGATION:
      return {
        type: CompositeIsmNodeType.AGGREGATION,
        threshold: node.threshold,
        subIsms: node.subIsms.map((sub) =>
          ismNodeToArtifactConfig(sub, domains),
        ),
      };
    case CompositeIsmNodeType.TEST:
      return { type: CompositeIsmNodeType.TEST, accept: node.accept };
    case CompositeIsmNodeType.PAUSABLE:
      return { type: CompositeIsmNodeType.PAUSABLE, paused: node.paused };
    case CompositeIsmNodeType.AMOUNT_ROUTING:
      return {
        type: CompositeIsmNodeType.AMOUNT_ROUTING,
        threshold: node.threshold.toString(),
        lower: ismNodeToArtifactConfig(node.lower, domains),
        upper: ismNodeToArtifactConfig(node.upper, domains),
      };
    case CompositeIsmNodeType.RATE_LIMITED:
      return {
        type: CompositeIsmNodeType.RATE_LIMITED,
        maxCapacity: node.maxCapacity.toString(),
        mailbox: node.mailbox,
        recipient: node.recipient ? bytesToH256Hex(node.recipient) : undefined,
      };
    case CompositeIsmNodeType.ROUTING:
      return {
        type: CompositeIsmNodeType.ROUTING,
        domains: convertDomainsToArtifactConfig(domains),
      };
    case CompositeIsmNodeType.FALLBACK_ROUTING:
      return {
        type: CompositeIsmNodeType.FALLBACK_ROUTING,
        fallbackIsm: node.fallbackIsm,
        domains: convertDomainsToArtifactConfig(domains),
      };
  }
}

function convertDomainsToArtifactConfig(
  domains: Record<number, IsmNode>,
): Record<number, CompositeIsmNodeArtifactConfig> | undefined {
  const entries = Object.entries(domains);
  if (entries.length === 0) return undefined;
  const out: Record<number, CompositeIsmNodeArtifactConfig> = {};
  for (const [domainStr, ism] of entries) {
    out[Number(domainStr)] = ismNodeToArtifactConfig(ism, {});
  }
  return out;
}

/**
 * Recursively converts a `CompositeIsmNodeArtifactConfig` (Artifact API,
 * domain-ID-keyed) into a wire-level `IsmNode`, for building instructions.
 * `domains` on `routing`/`fallbackRouting` are stripped (returned separately)
 * since they're never inline on-chain — they're diffed into individual
 * `SetDomainIsm`/`RemoveDomainIsm` instructions instead.
 */
function artifactConfigToIsmNode(
  node: CompositeIsmNodeArtifactConfig,
): IsmNode {
  switch (node.type) {
    case CompositeIsmNodeType.TRUSTED_RELAYER:
      return {
        kind: CompositeIsmNodeType.TRUSTED_RELAYER,
        relayer: parseAddress(node.relayer),
      };
    case CompositeIsmNodeType.MULTISIG_MESSAGE_ID:
      return {
        kind: CompositeIsmNodeType.MULTISIG_MESSAGE_ID,
        validators: node.validators.map((v) => Uint8Array.from(encodeH160(v))),
        threshold: node.threshold,
      };
    case CompositeIsmNodeType.AGGREGATION:
      return {
        kind: CompositeIsmNodeType.AGGREGATION,
        threshold: node.threshold,
        subIsms: node.subIsms.map(artifactConfigToIsmNode),
      };
    case CompositeIsmNodeType.TEST:
      return { kind: CompositeIsmNodeType.TEST, accept: node.accept };
    case CompositeIsmNodeType.PAUSABLE:
      return { kind: CompositeIsmNodeType.PAUSABLE, paused: node.paused };
    case CompositeIsmNodeType.AMOUNT_ROUTING:
      return {
        kind: CompositeIsmNodeType.AMOUNT_ROUTING,
        threshold: BigInt(node.threshold),
        lower: artifactConfigToIsmNode(node.lower),
        upper: artifactConfigToIsmNode(node.upper),
      };
    case CompositeIsmNodeType.RATE_LIMITED: {
      const maxCapacity = BigInt(node.maxCapacity);
      return {
        kind: CompositeIsmNodeType.RATE_LIMITED,
        maxCapacity,
        recipient: node.recipient
          ? Uint8Array.from(encodeH256(node.recipient))
          : null,
        // Mutable state is always reset on Initialize/UpdateConfig — starts
        // full, matching the Rust CLI's `IsmNodeConfig -> IsmNode` `From` impl.
        filledLevel: maxCapacity,
        lastUpdated: 0n,
        mailbox: parseAddress(node.mailbox),
      };
    }
    case CompositeIsmNodeType.ROUTING:
      return { kind: CompositeIsmNodeType.ROUTING };
    case CompositeIsmNodeType.FALLBACK_ROUTING:
      return {
        kind: CompositeIsmNodeType.FALLBACK_ROUTING,
        fallbackIsm: parseAddress(node.fallbackIsm),
      };
  }
}

/** Extracts the (at most one) domains map from a config tree, keyed by domain ID. */
function extractDomains(
  node: CompositeIsmNodeArtifactConfig,
): Record<number, CompositeIsmNodeArtifactConfig> {
  switch (node.type) {
    case CompositeIsmNodeType.ROUTING:
    case CompositeIsmNodeType.FALLBACK_ROUTING:
      return node.domains ?? {};
    case CompositeIsmNodeType.AGGREGATION:
      for (const sub of node.subIsms) {
        const found = extractDomains(sub);
        if (Object.keys(found).length > 0) return found;
      }
      return {};
    case CompositeIsmNodeType.AMOUNT_ROUTING: {
      const lower = extractDomains(node.lower);
      if (Object.keys(lower).length > 0) return lower;
      return extractDomains(node.upper);
    }
    default:
      return {};
  }
}

/**
 * True if a `routing`/`fallbackRouting` node exists anywhere in this tree —
 * mirrors extractDomains'/stripDomains' recursion through
 * aggregation.subIsms and amountRouting.lower/upper, since routing isn't
 * only ever the tree's own top-level type.
 */
function containsRoutingNode(node: CompositeIsmNodeArtifactConfig): boolean {
  switch (node.type) {
    case CompositeIsmNodeType.ROUTING:
    case CompositeIsmNodeType.FALLBACK_ROUTING:
      return true;
    case CompositeIsmNodeType.AGGREGATION:
      return node.subIsms.some(containsRoutingNode);
    case CompositeIsmNodeType.AMOUNT_ROUTING:
      return containsRoutingNode(node.lower) || containsRoutingNode(node.upper);
    default:
      return false;
  }
}

/** True if a `fallbackRouting` node exists anywhere in this subtree. */
function containsFallbackRoutingNode(
  node: CompositeIsmNodeArtifactConfig,
): boolean {
  switch (node.type) {
    case CompositeIsmNodeType.FALLBACK_ROUTING:
      return true;
    case CompositeIsmNodeType.AGGREGATION:
      return node.subIsms.some(containsFallbackRoutingNode);
    case CompositeIsmNodeType.AMOUNT_ROUTING:
      return (
        containsFallbackRoutingNode(node.lower) ||
        containsFallbackRoutingNode(node.upper)
      );
    default:
      return false;
  }
}

const ARTIFACT_U256_MAX = 2n ** 256n - 1n;

function isValidDecimalStringBoundedBy(value: string, max: bigint): boolean {
  return DECIMAL_INTEGER_REGEX.test(value) && BigInt(value) <= max;
}

/**
 * Validates a composite ISM artifact tree against the same semantic rules
 * enforced by the Rust program's validate_config/validate_domain_ism
 * (rust/sealevel/programs/ism/composite-ism/src/processor.rs), mirroring
 * `@hyperlane-xyz/sdk`'s CompositeIsmConfigSchema superRefine checks.
 *
 * The SDK schema only protects config-file/YAML callers parsed through
 * CompositeIsmConfigSchema — a caller constructing a CompositeIsmArtifactConfig
 * directly and calling this writer bypasses that validation entirely. Called
 * before resolveProgram() so an invalid tree is rejected before a program is
 * deployed on-chain.
 */
function assertValidCompositeIsmStructure(
  config: CompositeIsmArtifactConfig,
  programId?: Address,
): void {
  assert(
    isAddress(config.owner) && !isEmptyAddress(config.owner),
    `Composite ISM owner must be a non-zero Sealevel address, got: ${config.owner}`,
  );
  assertValidCompositeIsmArtifactNode(
    config.root,
    false,
    { routingFound: false },
    programId,
  );
}

/**
 * Structure plus the writer-only `multisigMessageId` caps on every node, for
 * trees written in full. Neither the Rust program nor the SDK schema enforces
 * the caps.
 */
export function assertValidCompositeIsmArtifact(
  config: CompositeIsmArtifactConfig,
  programId?: Address,
): void {
  assertValidCompositeIsmStructure(config, programId);
  assertCompositeIsmNodeWithinTransactionCaps(config.root, 'root');
}

/**
 * The routing multisig ISM's per-domain caps, applied to every
 * `multisigMessageId` node. They only constrain what is written, so they are
 * not applied to nodes already on chain.
 */
function assertCompositeIsmNodeWithinTransactionCaps(
  node: CompositeIsmNodeArtifactConfig,
  path: string,
): void {
  switch (node.type) {
    case CompositeIsmNodeType.MULTISIG_MESSAGE_ID:
      assert(
        node.validators.length <=
          MAX_ROUTING_MESSAGE_ID_MULTISIG_VALIDATORS_PER_DOMAIN,
        `Composite ISM multisigMessageId at ${path} has ${node.validators.length} validators, above the enforced cap of ${MAX_ROUTING_MESSAGE_ID_MULTISIG_VALIDATORS_PER_DOMAIN}`,
      );
      assert(
        node.threshold <= MAX_ROUTING_MESSAGE_ID_MULTISIG_THRESHOLD,
        `Composite ISM multisigMessageId at ${path} threshold (${node.threshold}) is above the enforced cap of ${MAX_ROUTING_MESSAGE_ID_MULTISIG_THRESHOLD}`,
      );
      break;
    case CompositeIsmNodeType.AGGREGATION:
      node.subIsms.forEach((sub, i) =>
        assertCompositeIsmNodeWithinTransactionCaps(
          sub,
          `${path}.subIsms[${i}]`,
        ),
      );
      break;
    case CompositeIsmNodeType.AMOUNT_ROUTING:
      assertCompositeIsmNodeWithinTransactionCaps(node.lower, `${path}.lower`);
      assertCompositeIsmNodeWithinTransactionCaps(node.upper, `${path}.upper`);
      break;
    case CompositeIsmNodeType.ROUTING:
    case CompositeIsmNodeType.FALLBACK_ROUTING:
      for (const [domain, domainNode] of Object.entries(node.domains ?? {})) {
        assertCompositeIsmNodeWithinTransactionCaps(
          domainNode,
          compositeIsmDomainPath(domain),
        );
      }
      break;
    case CompositeIsmNodeType.TRUSTED_RELAYER:
    case CompositeIsmNodeType.RATE_LIMITED:
    case CompositeIsmNodeType.PAUSABLE:
    case CompositeIsmNodeType.TEST:
      break;
  }
}

function compositeIsmDomainPath(domain: string | number): string {
  return `domains[${domain}]`;
}

/** A domain map key must be a canonical (no leading zeros, no sign) base-10 u32. */
function isValidDomainKey(key: string): boolean {
  return DOMAIN_ID_REGEX.test(key) && BigInt(key) <= 0xffffffffn;
}

function assertValidCompositeIsmArtifactNode(
  node: CompositeIsmNodeArtifactConfig,
  insideDomainIsm: boolean,
  state: { routingFound: boolean },
  programId?: Address,
): void {
  switch (node.type) {
    case CompositeIsmNodeType.TRUSTED_RELAYER:
      assert(
        isAddress(node.relayer) && !isEmptyAddress(node.relayer),
        `trustedRelayer.relayer must be a non-zero Sealevel address, got: ${node.relayer}`,
      );
      break;
    case CompositeIsmNodeType.MULTISIG_MESSAGE_ID: {
      assert(
        Number.isInteger(node.threshold) &&
          node.threshold >= 1 &&
          node.threshold <= 255 &&
          node.threshold <= node.validators.length,
        `multisigMessageId.threshold (${node.threshold}) must be an integer between 1 and min(255, validators.length)`,
      );
      const seen = new Set<string>();
      for (const validator of node.validators) {
        try {
          encodeH160(validator);
        } catch {
          assert(false, `Invalid H160 validator address: ${validator}`);
        }
        const normalized = validator.toLowerCase();
        assert(
          !seen.has(normalized),
          `Duplicate validator address: ${validator}`,
        );
        seen.add(normalized);
      }
      break;
    }
    case CompositeIsmNodeType.AGGREGATION:
      assert(
        Number.isInteger(node.threshold) &&
          node.threshold >= 1 &&
          node.threshold <= 255 &&
          node.threshold <= node.subIsms.length,
        `aggregation.threshold (${node.threshold}) must be an integer between 1 and min(255, subIsms.length)`,
      );
      node.subIsms.slice(0, -1).forEach((sub) => {
        assert(
          !containsFallbackRoutingNode(sub),
          'fallbackRouting must be the last entry in subIsms',
        );
      });
      node.subIsms.forEach((sub) =>
        assertValidCompositeIsmArtifactNode(
          sub,
          insideDomainIsm,
          state,
          programId,
        ),
      );
      break;
    case CompositeIsmNodeType.AMOUNT_ROUTING:
      assert(
        isValidDecimalStringBoundedBy(node.threshold, ARTIFACT_U256_MAX),
        `amountRouting.threshold (${node.threshold}) must be a base-10 integer string not exceeding u256::MAX`,
      );
      assertValidCompositeIsmArtifactNode(
        node.lower,
        insideDomainIsm,
        state,
        programId,
      );
      assertValidCompositeIsmArtifactNode(
        node.upper,
        insideDomainIsm,
        state,
        programId,
      );
      break;
    case CompositeIsmNodeType.RATE_LIMITED:
      assert(
        isValidDecimalStringBoundedBy(node.maxCapacity, ARTIFACT_U256_MAX) &&
          BigInt(node.maxCapacity) > 0n,
        `rateLimited.maxCapacity (${node.maxCapacity}) must be a non-zero base-10 integer string not exceeding u256::MAX`,
      );
      assert(
        isAddress(node.mailbox) && !isEmptyAddress(node.mailbox),
        `rateLimited.mailbox must be a non-zero Sealevel address, got: ${node.mailbox}`,
      );
      assert(
        node.recipient,
        'rateLimited.recipient is required and must be a non-zero 32-byte address. ' +
          'Warp deploy and warp apply resolve it from the router the ISM protects, so it only has to be ' +
          'written out when this ISM is deployed on its own.',
      );
      if (node.recipient) {
        try {
          encodeH256(node.recipient);
        } catch {
          assert(false, `Invalid H256 recipient: ${node.recipient}`);
        }
        assert(
          !ZERO_HEX_REGEX.test(node.recipient),
          'rateLimited.recipient must be a non-zero address',
        );
      }
      break;
    case CompositeIsmNodeType.ROUTING:
    case CompositeIsmNodeType.FALLBACK_ROUTING:
      assert(
        !insideDomainIsm,
        `${node.type} is not allowed inside a domain override`,
      );
      if (node.type === CompositeIsmNodeType.FALLBACK_ROUTING) {
        assert(
          isAddress(node.fallbackIsm) && !isEmptyAddress(node.fallbackIsm),
          `fallbackRouting.fallbackIsm must be a non-zero Sealevel address, got: ${node.fallbackIsm}`,
        );
        assert(
          !programId || node.fallbackIsm !== programId,
          `fallbackRouting.fallbackIsm must not be the composite ISM's own program ID: ${node.fallbackIsm}`,
        );
      }
      assert(
        !state.routingFound,
        'Only one routing/fallbackRouting node is allowed per tree',
      );
      state.routingFound = true;
      for (const [domainKey, domainNode] of Object.entries(
        node.domains ?? {},
      )) {
        assert(
          isValidDomainKey(domainKey),
          `${node.type}.domains key must be a canonical base-10 u32 domain ID, got: ${domainKey}`,
        );
        assertValidCompositeIsmArtifactNode(domainNode, true, state, programId);
      }
      break;
    case CompositeIsmNodeType.PAUSABLE:
      assert(
        !insideDomainIsm,
        'pausable is not allowed inside a domain override',
      );
      break;
    case CompositeIsmNodeType.TEST:
      break;
  }
}

function assertCompositeIsmRootInstructionFitsSizeLimit(
  instruction: Instruction,
  feePayer: Address,
  action: 'initialize' | 'update',
): void {
  const size = estimateTransactionWireSize(feePayer, [instruction]);
  assert(
    size <= SOLANA_MAX_TRANSACTION_SIZE,
    `Composite ISM root config instruction (${size} bytes) exceeds Solana's ` +
      `${SOLANA_MAX_TRANSACTION_SIZE}-byte transaction size limit — the ISM tree ` +
      `is too large to ${action} in a single instruction.`,
  );
}

/**
 * Prebuilds the root Initialize instruction and every domain SetDomainIsm
 * instruction against a placeholder program address and checks each fits
 * within Solana's transaction size limit. A tree can satisfy every semantic
 * rule in assertValidCompositeIsmArtifact yet still be too large to submit —
 * called before resolveProgram() so that's caught before a program is
 * deployed (and paid for) on-chain, not after. Address byte-width is fixed
 * regardless of value, so a placeholder program ID is sufficient here.
 */
export async function assertCompositeIsmFitsSizeLimit(
  config: CompositeIsmArtifactConfig,
  placeholderProgramId: Address,
  payer: TransactionSigner,
): Promise<void> {
  const rootIsmNode = artifactConfigToIsmNode(stripDomains(config.root));
  const initIx = await getInitializeCompositeIsmInstruction(
    placeholderProgramId,
    payer,
    rootIsmNode,
  );
  assertCompositeIsmRootInstructionFitsSizeLimit(
    initIx,
    payer.address,
    'initialize',
  );

  for (const [domainStr, domainConfig] of Object.entries(
    extractDomains(config.root),
  )) {
    const domainIx = await getSetCompositeIsmDomainInstruction(
      placeholderProgramId,
      payer.address,
      Number(domainStr),
      artifactConfigToIsmNode(domainConfig),
    );
    const domainSize = estimateTransactionWireSize(payer.address, [domainIx]);
    assert(
      domainSize <= SOLANA_MAX_TRANSACTION_SIZE,
      `Composite ISM domain ${domainStr} instruction (${domainSize} bytes) exceeds ` +
        `Solana's ${SOLANA_MAX_TRANSACTION_SIZE}-byte transaction size limit — this ` +
        `domain's nested ISM tree is too large.`,
    );
  }
}

const COMPOSITE_OVERSIZED_DOMAIN_DETAIL =
  ' The nested ISM tree for this domain is too large.';

/**
 * Reads only the storage account: pause/unpause need just the owner, so the
 * domain ISM scan done by `read()` is skipped.
 */
async function fetchCompositeIsmOwner(
  rpc: SvmRpc,
  programId: Address,
): Promise<Address> {
  const storage = await fetchCompositeIsmStorageAccount(rpc, programId);
  assert(storage, `Composite ISM not initialized at program: ${programId}`);
  assert(
    storage.owner,
    `Composite ISM at ${programId} has no owner (ownership renounced) — not supported`,
  );
  return storage.owner;
}

export class SvmCompositeIsmReader implements ArtifactReader<
  CompositeIsmArtifactConfig,
  SvmDeployedIsm
> {
  constructor(protected readonly rpc: SvmRpc) {}

  async read(
    address: string,
  ): Promise<ArtifactDeployed<CompositeIsmArtifactConfig, SvmDeployedIsm>> {
    const programId = parseAddress(address);
    const { address: storagePda } =
      await deriveCompositeIsmStoragePda(programId);
    const raw = await fetchAccountDataRaw(this.rpc, storagePda);
    if (!raw) {
      throw new Error(`Composite ISM not initialized at program: ${programId}`);
    }
    const storage = decodeCompositeIsmStorageAccount(raw);
    if (!storage || !storage.root) {
      throw new Error(`Composite ISM storage empty at program: ${programId}`);
    }
    assert(
      storage.owner,
      `Composite ISM at ${programId} has no owner (ownership renounced) — not supported`,
    );

    const domains = await this.fetchDomainIsms(programId, storagePda);

    return {
      artifactState: ArtifactState.DEPLOYED,
      config: {
        type: IsmType.COMPOSITE,
        owner: storage.owner,
        root: ismNodeToArtifactConfig(storage.root, domains),
      },
      deployed: { address: programId, programId },
    };
  }

  protected async fetchDomainIsms(
    programId: Address,
    storagePda: Address,
  ): Promise<Record<number, IsmNode>> {
    const accounts = await this.rpc
      .getProgramAccounts(programId, { encoding: 'base64' })
      .send();

    const domains: Record<number, IsmNode> = {};
    for (const { pubkey, account } of accounts) {
      if (pubkey === storagePda) continue;
      const raw = Buffer.from(account.data[0], 'base64');
      let decoded;
      try {
        decoded = decodeDomainIsmStorageAccount(raw);
      } catch (error) {
        // This program only ever creates two account shapes (the storage
        // PDA, excluded above, and DomainIsmStorage PDAs), so a decode
        // failure here means corruption or an unrecognized future format —
        // log it rather than silently dropping the domain from the result.
        logger.warn('Failed to decode account as DomainIsmStorage', {
          pubkey,
          error,
        });
        continue;
      }
      if (decoded?.ism) {
        domains[decoded.domain] = decoded.ism;
      }
    }
    return domains;
  }
}

export class SvmCompositeIsmWriter
  extends SvmCompositeIsmReader
  implements ArtifactWriter<CompositeIsmArtifactConfig, SvmDeployedIsm>
{
  constructor(
    private readonly writerConfig: SvmCompositeIsmWriterConfig,
    rpc: SvmRpc,
    private readonly svmSigner: SvmSigner,
  ) {
    super(rpc);
  }

  async create(
    artifact: ArtifactNew<CompositeIsmArtifactConfig>,
  ): Promise<
    [ArtifactDeployed<CompositeIsmArtifactConfig, SvmDeployedIsm>, SvmReceipt[]]
  > {
    const config = artifact.config;
    // A fresh deploy's program address isn't known yet (only resolveProgram()
    // below produces it), so a self-reference in fallbackIsm can only be
    // checked here when targeting an already-existing program.
    assertValidCompositeIsmArtifact(
      config,
      'programId' in this.writerConfig.program
        ? this.writerConfig.program.programId
        : undefined,
    );
    // A placeholder distinct from every account these instructions reference
    // (payer, SYSTEM_PROGRAM_ADDRESS, and any PDA derived from the
    // placeholder itself) — the real program address isn't known until
    // resolveProgram() runs below. A fixed well-known constant here (e.g.
    // SYSTEM_PROGRAM_ADDRESS or the payer's own address) would collide with
    // an account both instruction builders already list explicitly,
    // undercounting the real transaction size once compileTransactionMessage
    // deduplicates the repeated key. A freshly generated address carries no
    // such collision risk.
    const { address: placeholderProgramId } = await generateKeyPairSigner();
    await assertCompositeIsmFitsSizeLimit(
      config,
      placeholderProgramId,
      this.svmSigner.signer,
    );
    const { programAddress, receipts } = await resolveProgram(
      this.writerConfig.program,
      this.svmSigner,
      this.rpc,
    );

    const domains = extractDomains(config.root);
    const rootIsmNode = artifactConfigToIsmNode(stripDomains(config.root));

    const initIx = await getInitializeCompositeIsmInstruction(
      programAddress,
      this.svmSigner.signer,
      rootIsmNode,
    );
    // skipPreflight: right after a fresh deploy, preflight simulation can
    // race the validator's program cache and reject with "Unsupported
    // program id" even though the program is actually live — same
    // workaround as SvmTestIsmWriter.create().
    receipts.push(
      await this.svmSigner.send({
        instructions: [initIx],
        skipPreflight: true,
      }),
    );

    // Domain instructions (and any other admin action) must be sent while
    // this.svmSigner.signer is still the on-chain owner — every mutating
    // instruction's account list requires the CURRENT owner as signer
    // (`ensure_owner_signer` checks against `storage.owner` as of that
    // instruction's execution). Transferring ownership first would leave
    // the deploying signer unauthorized for the domain instructions below,
    // failing them on-chain. Ownership transfer must be the last step.
    const domainEntries = Object.entries(domains);
    if (domainEntries.length > 0) {
      const domainInstructions = await Promise.all(
        domainEntries.map(([domainStr, domainConfig]) =>
          getSetCompositeIsmDomainInstruction(
            programAddress,
            this.svmSigner.signer.address,
            Number(domainStr),
            artifactConfigToIsmNode(domainConfig),
          ),
        ),
      );
      const chunks = chunkInstructionsBySize(
        domainInstructions,
        (ix) => ix,
        this.svmSigner.signer.address,
        0,
        COMPOSITE_OVERSIZED_DOMAIN_DETAIL,
      );
      for (const chunk of chunks) {
        receipts.push(await this.svmSigner.send({ instructions: chunk }));
      }
    }

    const owner = parseAddress(config.owner);
    if (owner !== this.svmSigner.signer.address) {
      const transferIx = await getTransferCompositeIsmOwnershipInstruction(
        programAddress,
        this.svmSigner.signer.address,
        owner,
      );
      receipts.push(await this.svmSigner.send({ instructions: [transferIx] }));
    }

    return [
      {
        artifactState: ArtifactState.DEPLOYED,
        config,
        deployed: { address: programAddress, programId: programAddress },
      },
      receipts,
    ];
  }

  async update(
    artifact: ArtifactDeployed<CompositeIsmArtifactConfig, SvmDeployedIsm>,
  ): Promise<AnnotatedSvmTransaction[]> {
    const programId = artifact.deployed.programId;
    const expected = artifact.config;
    assertValidCompositeIsmStructure(expected, programId);
    const current = await this.read(programId);
    const currentOwner = parseAddress(current.config.owner);

    const transactions: AnnotatedSvmTransaction[] = [];

    const expectedRootStripped = stripDomains(expected.root);
    const currentRootStripped = stripDomains(current.config.root);
    let rootTx: AnnotatedSvmTransaction | undefined;
    if (!deepEqualNode(expectedRootStripped, currentRootStripped)) {
      assertCompositeIsmNodeWithinTransactionCaps(expectedRootStripped, 'root');
      const ix = await getUpdateCompositeIsmConfigInstruction(
        programId,
        currentOwner,
        artifactConfigToIsmNode(expectedRootStripped),
      );
      assertCompositeIsmRootInstructionFitsSizeLimit(
        ix,
        this.svmSigner.signer.address,
        'update',
      );
      rootTx = {
        feePayer: currentOwner,
        instructions: [ix],
        annotation: 'Update composite ISM config',
      };
    }

    const expectedDomains = extractDomains(expected.root);
    // Domain PDAs survive UpdateConfig independently of the current root's
    // shape (a routing root's per-domain overrides are separate accounts
    // that aren't deleted when the root is later updated to a non-routing
    // type) — diff against the raw on-chain domain map, not
    // extractDomains(current.config.root), which is empty whenever the
    // current root itself isn't routing/fallbackRouting (or doesn't nest
    // one), and would otherwise leave stale domains un-removed and silently
    // reactivated the next time the root becomes routing again.
    const { address: storagePda } =
      await deriveCompositeIsmStoragePda(programId);
    const rawCurrentDomains = await this.fetchDomainIsms(programId, storagePda);
    const currentDomains: Record<number, CompositeIsmNodeArtifactConfig> = {};
    for (const [domainStr, ismNode] of Object.entries(rawCurrentDomains)) {
      currentDomains[Number(domainStr)] = ismNodeToArtifactConfig(ismNode, {});
    }

    const domainIxs: {
      instruction: Awaited<
        ReturnType<typeof getSetCompositeIsmDomainInstruction>
      >;
      annotation: string;
    }[] = [];
    for (const [domainStr, domainConfig] of Object.entries(expectedDomains)) {
      const domain = Number(domainStr);
      const currentDomainConfig = currentDomains[domain];
      if (
        currentDomainConfig &&
        deepEqualNode(domainConfig, currentDomainConfig)
      ) {
        continue;
      }
      assertCompositeIsmNodeWithinTransactionCaps(
        domainConfig,
        compositeIsmDomainPath(domain),
      );
      domainIxs.push({
        instruction: await getSetCompositeIsmDomainInstruction(
          programId,
          currentOwner,
          domain,
          artifactConfigToIsmNode(domainConfig),
        ),
        annotation: `Set composite ISM domain ${domain}`,
      });
    }
    for (const domainStr of Object.keys(currentDomains)) {
      const domain = Number(domainStr);
      if (expectedDomains[domain]) continue;
      domainIxs.push({
        instruction: await getRemoveCompositeIsmDomainInstruction(
          programId,
          currentOwner,
          domain,
        ),
        annotation: `Remove composite ISM domain ${domain}`,
      });
    }

    const domainIxChunks = chunkInstructionsBySize(
      domainIxs,
      (item) => item.instruction,
      currentOwner,
      0,
      COMPOSITE_OVERSIZED_DOMAIN_DETAIL,
    );
    const domainTxs: AnnotatedSvmTransaction[] = domainIxChunks.map(
      (chunk) => ({
        feePayer: currentOwner,
        instructions: chunk.map((c) => c.instruction),
        annotation: chunk.map((c) => c.annotation).join(', '),
      }),
    );

    // Ordering matters: activating routing/fallbackRouting from a
    // non-routing tree immediately exposes every domain PDA that currently
    // exists on-chain (including stale ones). If the root update were sent
    // before the domain reconciliation and the domain transactions then
    // failed to send (partial apply), a stale domain would be briefly — or
    // indefinitely — live. Reconcile domains first when routing is being
    // activated; when routing is being disabled (or unchanged), the
    // existing root-then-domains order is fine, since domain PDAs are
    // unreachable once nothing in the tree is routing, regardless of when
    // they're cleaned up. Routing/fallbackRouting can be nested under
    // aggregation/amountRouting (same as extractDomains/stripDomains
    // recurse through), not just at the tree's own top-level type, so
    // activation must be detected with the same recursive walk.
    const activatingRouting =
      !containsRoutingNode(currentRootStripped) &&
      containsRoutingNode(expectedRootStripped);

    if (activatingRouting) {
      transactions.push(...domainTxs);
      if (rootTx) transactions.push(rootTx);
    } else {
      if (rootTx) transactions.push(rootTx);
      transactions.push(...domainTxs);
    }

    // Ownership transfer must be the last transaction: every other
    // instruction above requires the current owner to still be the
    // on-chain owner (`ensure_owner_signer` checks against `storage.owner`
    // at execution time), so transferring first would leave it
    // unauthorized for the root/domain updates built above.
    const expectedOwner = parseAddress(expected.owner);
    if (expectedOwner !== currentOwner) {
      const ix = await getTransferCompositeIsmOwnershipInstruction(
        programId,
        currentOwner,
        expectedOwner,
      );
      transactions.push({
        feePayer: currentOwner,
        instructions: [ix],
        annotation: 'Transfer composite ISM ownership',
      });
    }

    return transactions;
  }

  /**
   * Sets every `Pausable` node in the tree to paused. This is an emergency,
   * out-of-band circuit breaker independent of `update()`'s config diffing —
   * `pausable.paused` is a regular, diffable config field (matching the EVM
   * PausableIsm), so a later `update()` call reconciles the on-chain state
   * back to whatever the expected config says. Pausing via this method
   * without also setting `paused: true` in the expected config means the
   * next `update()` (e.g. from an unrelated `apply`) will unpause it again.
   */
  async pause(programId: Address): Promise<AnnotatedSvmTransaction> {
    const currentOwner = await fetchCompositeIsmOwner(this.rpc, programId);
    const ix = await getPauseCompositeIsmInstruction(programId, currentOwner);
    return {
      feePayer: currentOwner,
      instructions: [ix],
      annotation: 'Pause composite ISM',
    };
  }

  /** Sets every `Pausable` node in the tree to unpaused. */
  async unpause(programId: Address): Promise<AnnotatedSvmTransaction> {
    const currentOwner = await fetchCompositeIsmOwner(this.rpc, programId);
    const ix = await getUnpauseCompositeIsmInstruction(programId, currentOwner);
    return {
      feePayer: currentOwner,
      instructions: [ix],
      annotation: 'Unpause composite ISM',
    };
  }
}

/** Returns a copy of `node` with any `domains` map on it (or nested) stripped. */
function stripDomains(
  node: CompositeIsmNodeArtifactConfig,
): CompositeIsmNodeArtifactConfig {
  switch (node.type) {
    case CompositeIsmNodeType.ROUTING:
      return { type: CompositeIsmNodeType.ROUTING };
    case CompositeIsmNodeType.FALLBACK_ROUTING:
      return {
        type: CompositeIsmNodeType.FALLBACK_ROUTING,
        fallbackIsm: node.fallbackIsm,
      };
    case CompositeIsmNodeType.AGGREGATION:
      return {
        ...node,
        subIsms: node.subIsms.map(stripDomains),
      };
    case CompositeIsmNodeType.AMOUNT_ROUTING:
      return {
        ...node,
        lower: stripDomains(node.lower),
        upper: stripDomains(node.upper),
      };
    default:
      return node;
  }
}

function deepEqualNode(
  a: CompositeIsmNodeArtifactConfig,
  b: CompositeIsmNodeArtifactConfig,
): boolean {
  return deepEquals(normalizeForCompare(a), normalizeForCompare(b));
}

/**
 * Recursively normalizes case/order/formatting-only differences (hex
 * validator addresses, recipient hash, decimal string capacity/threshold) so
 * `deepEqualNode` doesn't report a false "changed" for a node nested
 * anywhere in the tree — not just at the outermost call — which would
 * otherwise make `update()` never converge to a no-op diff for trees
 * containing `multisigMessageId`/`rateLimited` below an
 * `aggregation`/`amountRouting` node. Decimal strings in particular must be
 * canonicalized (e.g. config-supplied `"086400"` vs on-chain `"86400"`) —
 * on-chain `UpdateConfig` resets a `rateLimited` node's `filledLevel` to
 * full capacity, so an uncanonicalized false diff would cause every
 * `apply` to needlessly refill the limiter.
 */
function normalizeForCompare(node: CompositeIsmNodeArtifactConfig): unknown {
  switch (node.type) {
    case CompositeIsmNodeType.MULTISIG_MESSAGE_ID:
      return {
        ...node,
        validators: [...node.validators].map((v) => v.toLowerCase()).sort(),
      };
    case CompositeIsmNodeType.RATE_LIMITED:
      return {
        ...node,
        maxCapacity: BigInt(node.maxCapacity).toString(),
        recipient: node.recipient?.toLowerCase(),
      };
    case CompositeIsmNodeType.AGGREGATION:
      return { ...node, subIsms: node.subIsms.map(normalizeForCompare) };
    case CompositeIsmNodeType.AMOUNT_ROUTING:
      return {
        ...node,
        threshold: BigInt(node.threshold).toString(),
        lower: normalizeForCompare(node.lower),
        upper: normalizeForCompare(node.upper),
      };
    // `pausable` intentionally falls through to default (compared as-is):
    // `paused` is a regular diffable config field here, same as EVM's
    // PausableIsm — see the doc comment on `pause()` above for what that
    // means when mixing the emergency pause()/unpause() methods with
    // config-driven update()/apply().
    default:
      return node;
  }
}
