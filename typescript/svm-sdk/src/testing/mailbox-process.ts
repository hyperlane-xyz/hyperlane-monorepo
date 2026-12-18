import { keccak_256 } from '@noble/hashes/sha3';
import {
  type AccountMeta,
  type Address,
  type Instruction,
  type TransactionError,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  downgradeRoleToNonSigner,
  getAddressDecoder,
  getBase64EncodedWireTransaction,
  isSignerRole,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
} from '@solana/kit';

import {
  assert,
  eqAddressSol,
  fromHexString,
  parseMessage,
  toHexString,
} from '@hyperlane-xyz/utils';

import {
  buildInboxGetRecipientIsmInstruction,
  buildInboxProcessInstruction,
} from '../core/mailbox-tx.js';
import {
  encodeInterchainSecurityModuleInterfaceInstruction,
  encodeMessageRecipientInterfaceInstruction,
} from '../instructions/interfaces.js';
import { buildInstruction, writableAccount } from '../instructions/utils.js';
import {
  deriveIsmVerifyAccountMetasPda,
  deriveMailboxProcessedMessagePda,
  deriveRecipientHandleAccountMetasPda,
  deriveRecipientIsmAccountMetasPda,
} from '../pda.js';
import {
  ZERO_BLOCKHASH,
  simulateInstructionAccountMetas,
  simulateInstructionForReturnData,
} from '../simulation.js';
import { getComputeBudgetInstructions } from '../tx.js';
import type { SvmRpc } from '../types.js';

// Mirrors MAX_VAM_ITERATIONS in rust/main/chains/hyperlane-sealevel/src/provider.rs.
const MAX_VERIFY_ACCOUNT_METAS_ITERATIONS = 10;

const addressDecoder = getAddressDecoder();

export interface BuildMailboxProcessArgs {
  rpc: SvmRpc;
  mailbox: string;
  /** Fee payer of the process transaction; also the simulation payer. */
  payer: string;
  /** Encoded HyperlaneMessage, as dispatched on the origin chain. */
  message: Uint8Array;
  metadata: Uint8Array;
}

export interface BuiltMailboxProcess {
  instruction: Instruction;
  ism: Address;
  recipient: Address;
  processedMessagePda: Address;
}

export interface InstructionsSimulation {
  /** Integers inside (instruction index, `Custom` code) arrive as bigints at runtime despite the `number` typing. */
  err: TransactionError | null;
  logs: readonly string[];
}

function accountMetasEqual(a: AccountMeta[], b: AccountMeta[]): boolean {
  return (
    a.length === b.length &&
    a.every((meta, i) => {
      const other = b[i];
      return (
        other !== undefined &&
        eqAddressSol(meta.address, other.address) &&
        meta.role === other.role
      );
    })
  );
}

/**
 * Mirrors the relayer's `sanitize_dynamic_accounts`: dynamically returned
 * accounts are never signers of the outer transaction (the mailbox re-signs
 * its per-ISM process authority inside the Verify CPI), and must not alias
 * the payer.
 */
function sanitizeDynamicAccounts(
  metas: AccountMeta[],
  payer: Address,
): AccountMeta[] {
  return metas.map((meta) => {
    assert(
      !eqAddressSol(meta.address, payer),
      `Dynamic account metas contain the payer ${payer}`,
    );
    return isSignerRole(meta.role)
      ? { address: meta.address, role: downgradeRoleToNonSigner(meta.role) }
      : meta;
  });
}

async function resolveIsmVerifyAccountMetas(args: {
  rpc: SvmRpc;
  ism: Address;
  payer: Address;
  message: Uint8Array;
  metadata: Uint8Array;
}): Promise<AccountMeta[]> {
  const { address: vamPda } = await deriveIsmVerifyAccountMetasPda(args.ism);
  const data = encodeInterchainSecurityModuleInterfaceInstruction({
    type: 'verifyAccountMetas',
    data: { metadata: args.metadata, message: args.message },
  });
  let accounts: AccountMeta[] = [writableAccount(vamPda)];
  for (let i = 0; i < MAX_VERIFY_ACCOUNT_METAS_ITERATIONS; i += 1) {
    const result = await simulateInstructionAccountMetas({
      rpc: args.rpc,
      ix: buildInstruction(args.ism, accounts, data),
      payer: args.payer,
    });
    if (accountMetasEqual(result, accounts)) return result;
    accounts = result;
  }
  throw new Error(
    `ISM ${args.ism} verify account metas did not converge within ${MAX_VERIFY_ACCOUNT_METAS_ITERATIONS} iterations`,
  );
}

/**
 * Builds a mailbox InboxProcess instruction for `message` the way the relayer
 * does: resolves the recipient's ISM-getter accounts, the recipient's ISM, the
 * ISM's Verify accounts and the recipient's Handle accounts via simulation.
 */
export async function buildMailboxProcessInstruction(
  args: BuildMailboxProcessArgs,
): Promise<BuiltMailboxProcess> {
  const mailbox = address(args.mailbox);
  const payer = address(args.payer);
  const parsed = parseMessage(toHexString(Buffer.from(args.message)));
  const recipient = addressDecoder.decode(
    Uint8Array.from(fromHexString(parsed.recipient)),
  );
  const messageId = keccak_256(args.message);

  const { address: ismGetterPda } =
    await deriveRecipientIsmAccountMetasPda(recipient);
  const ismGetterAccounts = sanitizeDynamicAccounts(
    await simulateInstructionAccountMetas({
      rpc: args.rpc,
      ix: buildInstruction(
        recipient,
        [writableAccount(ismGetterPda)],
        encodeMessageRecipientInterfaceInstruction({
          type: 'interchainSecurityModuleAccountMetas',
        }),
      ),
      payer,
    }),
    payer,
  );

  const ismReturnData = await simulateInstructionForReturnData({
    rpc: args.rpc,
    ix: await buildInboxGetRecipientIsmInstruction(
      mailbox,
      recipient,
      ismGetterAccounts,
    ),
    payer,
  });
  assert(
    ismReturnData.length >= 32,
    `InboxGetRecipientIsm for ${recipient} returned ${ismReturnData.length} bytes, expected a 32-byte pubkey`,
  );
  const ism = addressDecoder.decode(ismReturnData.subarray(0, 32));

  const ismVerifyAccounts = sanitizeDynamicAccounts(
    await resolveIsmVerifyAccountMetas({
      rpc: args.rpc,
      ism,
      payer,
      message: args.message,
      metadata: args.metadata,
    }),
    payer,
  );

  const { address: handlePda } =
    await deriveRecipientHandleAccountMetasPda(recipient);
  const handleAccounts = sanitizeDynamicAccounts(
    await simulateInstructionAccountMetas({
      rpc: args.rpc,
      ix: buildInstruction(
        recipient,
        [writableAccount(handlePda)],
        encodeMessageRecipientInterfaceInstruction({
          type: 'handleAccountMetas',
          data: {
            origin: parsed.origin,
            sender: Uint8Array.from(fromHexString(parsed.sender)),
            message: Uint8Array.from(fromHexString(parsed.body)),
          },
        }),
      ),
      payer,
    }),
    payer,
  );

  const instruction = await buildInboxProcessInstruction({
    programId: mailbox,
    payer,
    message: args.message,
    messageId,
    metadata: args.metadata,
    recipient,
    ism,
    ismGetterAccounts,
    ismVerifyAccounts,
    handleAccounts,
  });
  const { address: processedMessagePda } =
    await deriveMailboxProcessedMessagePda(mailbox, messageId);

  return { instruction, ism, recipient, processedMessagePda };
}

/**
 * Simulates `[setComputeUnitLimit(computeUnits), ...instructions]` without
 * signature verification and returns the raw error and program logs, so
 * callers can assert on the exact failure.
 */
export async function simulateInstructionsWithLogs(args: {
  rpc: SvmRpc;
  instructions: Instruction[];
  payer: string;
  computeUnits: number;
}): Promise<InstructionsSimulation> {
  const message = appendTransactionMessageInstructions(
    [...getComputeBudgetInstructions(args.computeUnits), ...args.instructions],
    setTransactionMessageLifetimeUsingBlockhash(
      { blockhash: ZERO_BLOCKHASH, lastValidBlockHeight: 0n },
      setTransactionMessageFeePayer(
        address(args.payer),
        createTransactionMessage({ version: 0 }),
      ),
    ),
  );
  const wire = getBase64EncodedWireTransaction(compileTransaction(message));
  const { value } = await args.rpc
    .simulateTransaction(wire, {
      encoding: 'base64',
      commitment: 'confirmed',
      sigVerify: false,
      replaceRecentBlockhash: true,
    })
    .send();
  return { err: value.err, logs: value.logs ?? [] };
}
