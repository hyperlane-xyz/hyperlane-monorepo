import type {
  Address,
  Instruction,
  ProgramDerivedAddress,
  Rpc,
  SolanaRpcApi,
  TransactionSigner,
} from '@solana/kit';

import type { DeployedHookAddress } from '@hyperlane-xyz/provider-sdk/hook';
import type { DeployedIsmAddress } from '@hyperlane-xyz/provider-sdk/ism';
import type { TransactionWithMetadata } from '@hyperlane-xyz/provider-sdk/module';
import { isNullish } from '@hyperlane-xyz/utils';

import type { IgpFeeConfig } from './codecs/igp.js';
import type { InstructionAccountMeta } from './instructions/utils.js';

export type SvmInstruction = Instruction;

export type SvmRpc = Rpc<SolanaRpcApi>;

export interface SvmTransaction {
  /** Override the chain's default sending version. V1 requires chain opt-in. */
  version?: 0 | 1;
  /** Price per CU; v1 converts this to a total lamport fee, rounding up. */
  priorityFeeMicroLamports?: number;
  /** Fee payer for the compiled transaction.
   *  Used to set the correct signer in the serialized transaction
   *  output (e.g. a Squads vault instead of the local keypair).
   */
  feePayer?: Address;
  instructions: SvmInstruction[];
  computeUnits?: number;
  /** Requested heap frame in bytes (32-256 KiB, in 1 KiB increments). */
  heapSize?: number;
  /** Loaded account data budget in bytes; v1 defaults to the legacy 64 MiB maximum. */
  loadedAccountsDataSizeLimit?: number;
  additionalSigners?: TransactionSigner[];
  /** Skip preflight simulation.
   *  Some transactions that include account creation might fail the simulation check.
   */
  skipPreflight?: boolean;
  /**
   * ALT addresses to compress the compiled v0 message against. The signer
   * fetches each table's on-chain entries and assembles the
   * `AddressesByLookupTableAddress` map kit's compiler expects, so callers
   * only need to track the ALT pubkey — not its contents.
   */
  addressLookupTables?: Address[];
  /**
   * Block until the cluster slot advances past the slot this transaction
   * confirmed in before the signer reports it done. Lets a caller guarantee
   * the next transaction it sends executes in a strictly later slot — e.g. an
   * Upgrade must not share the slot its program-data was extended in, and a
   * program is not invocable in the slot it is upgraded. A generic delivery
   * hint: the signer has no notion of what the transaction does.
   */
  waitForSlotAdvance?: boolean;
}

export interface SvmReceipt {
  signature: string;
  slot?: bigint;
  meta?: {
    logMessages?: readonly string[];
  };
}

/** Structural interface matching @solana/web3.js Keypair. */
export interface LegacyKeypair {
  secretKey: Uint8Array;
}

/**
 * Mixin for legacy @solana/web3.js Keypair extra signers.
 * Used at the signer boundary to accept extra signers from SDK adapters
 * that still use the legacy Transaction format.
 */
export type WithExtraSigners<T> = T & {
  extraSigners?: readonly LegacyKeypair[];
};

export type AnnotatedSvmTransaction = SvmTransaction & {
  annotation?: string;
};

export type SvmTransactionWithMetadata =
  TransactionWithMetadata<SvmTransaction>;

/** Transaction input for the submission pipeline — feePayer is provided by the signer. */
export type SendableSvmTransaction = Omit<SvmTransaction, 'feePayer'>;

/** Shape returned by `buildPrintableTransaction`. */
export interface PrintableSvmTransaction {
  annotation?: string;
  instructions: PrintableSvmInstruction[];
  computeUnits?: number;
  transaction_base58: string;
  message_base58: string;
  /**
   * Carried over from `SvmTransaction.waitForSlotAdvance`. A live signer
   * enforces this itself, but exported (file/Squads) transactions are signed
   * and submitted by an external executor: when true, that executor MUST wait
   * for the cluster slot to advance past this transaction's confirmation slot
   * before submitting the next transaction, otherwise the loader rejects an
   * extend→upgrade→config sequence sharing a slot.
   */
  waitForSlotAdvance?: boolean;
}

export interface PrintableSvmInstruction {
  programAddress: Address;
  accounts?: readonly InstructionAccountMeta[];
  data?: string;
}

/**
 * Chain-scoped data passed as the first constructor parameter of artifact
 * managers and writers.
 */
export type SvmChainConfig = Readonly<{
  chainName: string;
}>;

/**
 * Deployment-time configuration for ISM writers.
 * Passed to the writer constructor; separate from the on-chain artifact config.
 */
export type SvmIsmWriterChainConfig = SvmChainConfig &
  Readonly<{
    program: SvmProgramTarget;
    /**
     * Candidate origin domains probed when reading a routing message-id
     * multisig ISM, whose per-domain accounts can't be enumerated. Empty for
     * ISM writers that don't read per-domain accounts.
     */
    knownDomainIds: readonly number[];
  }>;

/**
 * Specifies how to obtain a deployed program address:
 * - `{ programId }` — use an already-deployed program
 * - `{ programBytes }` — deploy a fresh binary via BPF Loader v3
 */
export type SvmProgramTarget =
  | { programId: Address }
  | { programBytes: Uint8Array };

/** Type guard: target carries program bytes (deploy/upgrade case). */
export function hasProgramBytes(
  target: SvmProgramTarget,
): target is { programBytes: Uint8Array } {
  return 'programBytes' in target;
}

/** ISM deployed data — the address IS the program. */
export interface SvmDeployedIsm extends DeployedIsmAddress {
  programId: Address;
}

/** Base hook deployed data — references the owning program. */
export interface SvmDeployedHook extends DeployedHookAddress {
  programId: Address;
}

/** IGP hook deployed data — account-level artifact within an IGP program. */
export interface SvmDeployedIgpHook extends SvmDeployedHook {
  igpPda: Address;
  overheadIgpPda?: Address;
  /** Full on-chain IgpFeeConfig (signers + domainId + minIssuedAt) when set. */
  feeConfig?: IgpFeeConfig;
}

/**
 * Narrow the abstract `DeployedHookAddress` (returned by
 * `IRawHookArtifactManager.readHook`) to the Sealevel IGP variant. `igpPda`
 * is a required field on Sealevel IGP hook artifacts, so its presence as an
 * own property is the runtime discriminator — non-IGP Sealevel hooks and
 * non-Sealevel impls fail the check.
 */
export function isSvmDeployedIgpHook(
  deployed: DeployedHookAddress,
): deployed is SvmDeployedIgpHook {
  return !isNullish(deployed) && 'igpPda' in deployed;
}

export interface PdaWithBump {
  pda: ProgramDerivedAddress;
  address: Address;
  bump: number;
}
