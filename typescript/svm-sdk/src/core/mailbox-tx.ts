import type {
  AccountMeta,
  Address,
  Instruction,
  ReadonlyUint8Array,
  TransactionSigner,
} from '@solana/kit';
import { getAddressCodec } from '@solana/kit';

import {
  concatBytes,
  option,
  u8,
  u32le,
  u64le,
  vecBytes,
} from '../codecs/binary.js';
import {
  SPL_NOOP_PROGRAM_ADDRESS,
  SYSTEM_PROGRAM_ADDRESS,
} from '../constants.js';
import {
  deriveMailboxInboxPda,
  deriveMailboxOutboxPda,
  deriveMailboxProcessAuthorityPda,
  deriveMailboxProcessedMessagePda,
} from '../pda.js';
import {
  buildInstruction,
  readonlyAccount,
  writableAccount,
  writableSigner,
  writableSignerAddress,
} from '../instructions/utils.js';

const ADDRESS_CODEC = getAddressCodec();

/**
 * Borsh enum variant indices for the mailbox Instruction enum.
 * See rust/sealevel/programs/mailbox/src/instruction.rs
 */
enum MailboxInstructionVariant {
  Init = 0,
  InboxProcess = 1,
  InboxSetDefaultIsm = 2,
  InboxGetRecipientIsm = 3,
  // OutboxDispatch = 4,
  // OutboxGetCount = 5,
  // OutboxGetLatestCheckpoint = 6,
  // OutboxGetRoot = 7,
  // GetOwner = 8,
  TransferOwnership = 9,
  ClaimProtocolFees = 10,
}

export interface MailboxInitData {
  localDomain: number;
  defaultIsm: Address;
  maxProtocolFee: bigint;
  protocolFee: {
    fee: bigint;
    beneficiary: Address;
  };
}

function encodeMailboxInit(data: MailboxInitData): Uint8Array {
  return Uint8Array.from(
    concatBytes(
      u8(MailboxInstructionVariant.Init),
      u32le(data.localDomain),
      ADDRESS_CODEC.encode(data.defaultIsm),
      u64le(data.maxProtocolFee),
      u64le(data.protocolFee.fee),
      ADDRESS_CODEC.encode(data.protocolFee.beneficiary),
    ),
  );
}

/**
 * Builds a mailbox Init instruction.
 *
 * Account layout (from Rust init_instruction):
 *  0. [readonly]        System program
 *  1. [writable,signer] Payer
 *  2. [writable]        Inbox PDA
 *  3. [writable]        Outbox PDA
 */
export async function buildInitMailboxInstruction(
  programId: Address,
  payer: TransactionSigner,
  data: MailboxInitData,
): Promise<Instruction> {
  const { address: inboxPda } = await deriveMailboxInboxPda(programId);
  const { address: outboxPda } = await deriveMailboxOutboxPda(programId);
  return buildInstruction(
    programId,
    [
      readonlyAccount(SYSTEM_PROGRAM_ADDRESS),
      writableSigner(payer),
      writableAccount(inboxPda),
      writableAccount(outboxPda),
    ],
    encodeMailboxInit(data),
  );
}

/**
 * Builds a mailbox InboxSetDefaultIsm instruction.
 *
 * Account layout (from Rust set_default_ism_instruction):
 *  0. [writable]        Inbox PDA
 *  1. [readonly]        Outbox PDA
 *  2. [writable,signer] Owner
 */
export async function buildSetDefaultIsmInstruction(
  programId: Address,
  owner: Address,
  newIsm: Address,
): Promise<Instruction> {
  const { address: inboxPda } = await deriveMailboxInboxPda(programId);
  const { address: outboxPda } = await deriveMailboxOutboxPda(programId);
  return buildInstruction(
    programId,
    [
      writableAccount(inboxPda),
      readonlyAccount(outboxPda),
      writableSignerAddress(owner),
    ],
    Uint8Array.from(
      concatBytes(
        u8(MailboxInstructionVariant.InboxSetDefaultIsm),
        ADDRESS_CODEC.encode(newIsm),
      ),
    ),
  );
}

/**
 * Builds a mailbox TransferOwnership instruction.
 *
 * Account layout (from Rust transfer_ownership_instruction):
 *  0. [writable]        Outbox PDA
 *  1. [writable,signer] Current owner
 */
export async function buildTransferMailboxOwnershipInstruction(
  programId: Address,
  owner: Address,
  newOwner: Address | null,
): Promise<Instruction> {
  const { address: outboxPda } = await deriveMailboxOutboxPda(programId);
  return buildInstruction(
    programId,
    [writableAccount(outboxPda), writableSignerAddress(owner)],
    Uint8Array.from(
      concatBytes(
        u8(MailboxInstructionVariant.TransferOwnership),
        option(newOwner, (addr) => ADDRESS_CODEC.encode(addr)),
      ),
    ),
  );
}

/** Claims all outbox lamports above the executing chain's rent minimum.
 * The beneficiary must match the mailbox configuration and need not sign.
 */
export async function buildClaimProtocolFeesInstruction(
  programId: Address,
  beneficiary: Address,
): Promise<Instruction> {
  const { address: outboxPda } = await deriveMailboxOutboxPda(programId);
  return buildInstruction(
    programId,
    [writableAccount(outboxPda), writableAccount(beneficiary)],
    u8(MailboxInstructionVariant.ClaimProtocolFees),
  );
}

/**
 * Builds a mailbox InboxGetRecipientIsm instruction. Simulate it to read the
 * recipient's ISM from return data.
 *
 * Account layout (from Rust inbox_get_recipient_ism):
 *  0. [readonly]  Inbox PDA
 *  1. [readonly]  Recipient program
 *  2..N           Accounts returned by the recipient's
 *                 InterchainSecurityModuleAccountMetas
 */
export async function buildInboxGetRecipientIsmInstruction(
  programId: Address,
  recipient: Address,
  ismGetterAccounts: AccountMeta[],
): Promise<Instruction> {
  const { address: inboxPda } = await deriveMailboxInboxPda(programId);
  return buildInstruction(
    programId,
    [
      readonlyAccount(inboxPda),
      readonlyAccount(recipient),
      ...ismGetterAccounts,
    ],
    Uint8Array.from(
      concatBytes(
        u8(MailboxInstructionVariant.InboxGetRecipientIsm),
        ADDRESS_CODEC.encode(recipient),
      ),
    ),
  );
}

export interface InboxProcessInstructionArgs {
  programId: Address;
  payer: Address;
  /** Encoded HyperlaneMessage. */
  message: ReadonlyUint8Array;
  /** keccak256 of `message`. */
  messageId: ReadonlyUint8Array;
  metadata: ReadonlyUint8Array;
  /** Message recipient program. */
  recipient: Address;
  ism: Address;
  ismGetterAccounts: AccountMeta[];
  ismVerifyAccounts: AccountMeta[];
  handleAccounts: AccountMeta[];
}

/**
 * Builds a mailbox InboxProcess instruction.
 *
 * Account layout (from Rust inbox_process):
 *  0. [writable,signer] Payer
 *  1. [readonly]        System program
 *  2. [writable]        Inbox PDA
 *  3. [readonly]        Recipient process authority PDA
 *  4. [writable]        Processed message PDA
 *  5..N                 Recipient ISM-getter accounts
 *  N+1. [readonly]      SPL noop program (end-of-getter-accounts marker)
 *  N+2. [readonly]      ISM
 *  N+3..M               ISM Verify accounts
 *  M+1. [readonly]      Recipient program (end-of-verify-accounts marker)
 *  M+2..K               Recipient Handle accounts
 */
export async function buildInboxProcessInstruction(
  args: InboxProcessInstructionArgs,
): Promise<Instruction> {
  const { address: inboxPda } = await deriveMailboxInboxPda(args.programId);
  const { address: processAuthority } = await deriveMailboxProcessAuthorityPda(
    args.programId,
    args.recipient,
  );
  const { address: processedMessagePda } =
    await deriveMailboxProcessedMessagePda(args.programId, args.messageId);
  return buildInstruction(
    args.programId,
    [
      writableSignerAddress(args.payer),
      readonlyAccount(SYSTEM_PROGRAM_ADDRESS),
      writableAccount(inboxPda),
      readonlyAccount(processAuthority),
      writableAccount(processedMessagePda),
      ...args.ismGetterAccounts,
      readonlyAccount(SPL_NOOP_PROGRAM_ADDRESS),
      readonlyAccount(args.ism),
      ...args.ismVerifyAccounts,
      readonlyAccount(args.recipient),
      ...args.handleAccounts,
    ],
    Uint8Array.from(
      concatBytes(
        u8(MailboxInstructionVariant.InboxProcess),
        vecBytes(args.metadata),
        vecBytes(args.message),
      ),
    ),
  );
}
