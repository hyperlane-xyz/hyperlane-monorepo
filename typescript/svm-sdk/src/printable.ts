import {
  type Address,
  type AddressesByLookupTableAddress,
  type Blockhash,
  type Transaction,
  getBase58Decoder,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  isSignerRole,
  isWritableRole,
} from '@solana/kit';
import { z } from 'zod';

import { assert, eqAddressSol } from '@hyperlane-xyz/utils';

import { COMPUTE_BUDGET_PROGRAM_ID } from './constants.js';
import {
  DEFAULT_BLOCKHASH,
  SOLANA_MAX_TRANSACTION_SIZE,
  buildUnsignedTransactionBytes,
  prependComputeUnitLimit,
} from './tx.js';

/**
 * The printable form of a transaction written by the file submitter (see
 * `buildPrintableTransaction`). `transaction_base58` is the authoritative
 * compiled transaction; the other fields describe it.
 */
export const PrintableSvmTransactionSchema = z.object({
  annotation: z.string().optional(),
  instructions: z.array(z.unknown()).optional(),
  computeUnits: z.number().optional(),
  transaction_base58: z.string(),
  message_base58: z.string().optional(),
  waitForSlotAdvance: z.boolean().optional(),
});

export type ParsedPrintableSvmTransaction = z.infer<
  typeof PrintableSvmTransactionSchema
>;

const PrintableSvmInstructionSchema = z.object({
  programAddress: z.string(),
  accounts: z
    .array(z.object({ address: z.string(), role: z.number().int() }))
    .optional(),
  data: z.string().optional(),
});

export function isPrintableSvmTransaction(
  value: unknown,
): value is ParsedPrintableSvmTransaction {
  return PrintableSvmTransactionSchema.safeParse(value).success;
}

const base58Encoder = getBase58Encoder();
const base58Decoder = getBase58Decoder();
const transactionDecoder = getTransactionDecoder();
const compiledMessageDecoder = getCompiledTransactionMessageDecoder();
const compiledMessageEncoder = getCompiledTransactionMessageEncoder();

// SetComputeUnitLimit discriminator of the ComputeBudget program.
const SET_COMPUTE_UNIT_LIMIT = 2;

function decodeWire(printable: ParsedPrintableSvmTransaction) {
  const { messageBytes } = transactionDecoder.decode(
    base58Encoder.encode(printable.transaction_base58),
  );
  const compiled = compiledMessageDecoder.decode(messageBytes);
  assert(
    compiled.version === 0,
    `Expected a v0 printable transaction, got version ${compiled.version}`,
  );
  return { messageBytes, compiled };
}

type V0CompiledMessage = ReturnType<typeof decodeWire>['compiled'];

/** The address and role the compiled message gives an account index. */
function getWireAccount(
  compiled: V0CompiledMessage,
  index: number,
  addressesByLookupTableAddress: AddressesByLookupTableAddress | undefined,
): { address?: Address; signer: boolean; writable: boolean } {
  const { header, staticAccounts } = compiled;
  if (index < staticAccounts.length) {
    const signer = index < header.numSignerAccounts;
    const writable = signer
      ? index < header.numSignerAccounts - header.numReadonlySignerAccounts
      : index < staticAccounts.length - header.numReadonlyNonSignerAccounts;
    return { address: staticAccounts[index], signer, writable };
  }

  // Loaded accounts follow the static ones: every table's writable indexes,
  // then every table's readonly indexes.
  const lookups = compiled.addressTableLookups ?? [];
  const loaded = [
    ...lookups.flatMap(({ lookupTableAddress, writableIndexes }) =>
      writableIndexes.map((tableIndex) => ({
        lookupTableAddress,
        tableIndex,
        writable: true,
      })),
    ),
    ...lookups.flatMap(({ lookupTableAddress, readonlyIndexes }) =>
      readonlyIndexes.map((tableIndex) => ({
        lookupTableAddress,
        tableIndex,
        writable: false,
      })),
    ),
  ];
  const entry = loaded[index - staticAccounts.length];
  assert(entry, `Account index ${index} is out of range of the message`);
  const table = addressesByLookupTableAddress?.[entry.lookupTableAddress];
  if (!table) {
    return { signer: false, writable: entry.writable };
  }
  const address = table[entry.tableIndex];
  assert(
    address,
    `Account ${entry.tableIndex} of lookup table ${entry.lookupTableAddress} does not exist`,
  );
  return { address, signer: false, writable: entry.writable };
}

/**
 * Asserts that the readable fields of a printable transaction describe the
 * transaction it signs: `message_base58` is the message of
 * `transaction_base58`, and `instructions` are its instructions, with the
 * same programs, data and accounts, none claiming a signer or writable role
 * the message does not give it. Accounts loaded from lookup tables are
 * compared when `addressesByLookupTableAddress` holds their tables.
 */
export function assertPrintableSvmTransactionMatchesWire(
  printable: ParsedPrintableSvmTransaction,
  addressesByLookupTableAddress?: AddressesByLookupTableAddress,
): void {
  const { messageBytes, compiled } = decodeWire(printable);
  if (printable.message_base58 !== undefined) {
    assert(
      printable.message_base58 === base58Decoder.decode(messageBytes),
      'message_base58 is not the message of transaction_base58',
    );
  }
  if (printable.instructions === undefined) return;

  const instructions = z
    .array(PrintableSvmInstructionSchema)
    .parse(printable.instructions);
  assert(
    instructions.length === compiled.instructions.length,
    `instructions has ${instructions.length} instruction(s), transaction_base58 has ${compiled.instructions.length}`,
  );
  instructions.forEach((instruction, index) => {
    const wire = compiled.instructions[index];
    assert(wire, `Instruction ${index} is not in transaction_base58`);
    const programAddress = compiled.staticAccounts[wire.programAddressIndex];
    assert(
      programAddress &&
        eqAddressSol(programAddress, instruction.programAddress),
      `Instruction ${index} has the program ${instruction.programAddress}, transaction_base58 has ${programAddress}`,
    );
    assert(
      Buffer.from(wire.data ?? new Uint8Array()).toString('hex') ===
        (instruction.data ?? ''),
      `Instruction ${index} has other data than transaction_base58`,
    );
    const accounts = instruction.accounts ?? [];
    const wireIndices = wire.accountIndices ?? [];
    assert(
      accounts.length === wireIndices.length,
      `Instruction ${index} has ${accounts.length} account(s), transaction_base58 has ${wireIndices.length}`,
    );
    accounts.forEach((account, accountIndex) => {
      const wireIndex = wireIndices[accountIndex];
      assert(
        wireIndex !== undefined,
        `Account ${accountIndex} of instruction ${index} is not in transaction_base58`,
      );
      const wireAccount = getWireAccount(
        compiled,
        wireIndex,
        addressesByLookupTableAddress,
      );
      assert(
        !wireAccount.address ||
          eqAddressSol(wireAccount.address, account.address),
        `Account ${accountIndex} of instruction ${index} is ${account.address}, transaction_base58 has ${wireAccount.address}`,
      );
      assert(
        !isSignerRole(account.role) || wireAccount.signer,
        `Account ${account.address} of instruction ${index} is a signer, but not in transaction_base58`,
      );
      assert(
        !isWritableRole(account.role) || wireAccount.writable,
        `Account ${account.address} of instruction ${index} is writable, but not in transaction_base58`,
      );
    });
  });
}

/**
 * The accounts that must sign a printable transaction, fee payer first.
 */
export function getPrintableSvmTransactionSigners(
  printable: ParsedPrintableSvmTransaction,
): Address[] {
  const { compiled } = decodeWire(printable);
  return compiled.staticAccounts.slice(0, compiled.header.numSignerAccounts);
}

/** The address lookup tables the compiled message loads accounts from. */
export function getPrintableSvmTransactionLookupTables(
  printable: ParsedPrintableSvmTransaction,
): Address[] {
  const { compiled } = decodeWire(printable);
  return (compiled.addressTableLookups ?? []).map(
    ({ lookupTableAddress }) => lookupTableAddress,
  );
}

function setsComputeUnitLimit(compiled: V0CompiledMessage): boolean {
  return compiled.instructions.some(({ programAddressIndex, data }) => {
    const program = compiled.staticAccounts[programAddressIndex];
    return (
      program !== undefined &&
      eqAddressSol(program, COMPUTE_BUDGET_PROGRAM_ID) &&
      data?.[0] === SET_COMPUTE_UNIT_LIMIT
    );
  });
}

/**
 * The unsigned transaction of a printable transaction with `latestBlockhash`
 * as its lifetime. Its message is kept as compiled, unless the printable
 * transaction has `computeUnits` and its message sets no compute unit limit:
 * then a SetComputeUnitLimit instruction is prepended, as the Squads UI does,
 * and the message is recompiled against the same lookup tables, which
 * `addressesByLookupTableAddress` must hold. The fee payer and the signers
 * are kept either way.
 */
export function getPrintableSvmTransactionWithBlockhash(
  printable: ParsedPrintableSvmTransaction,
  latestBlockhash: Readonly<{
    blockhash: Blockhash;
    lastValidBlockHeight: bigint;
  }>,
  addressesByLookupTableAddress?: AddressesByLookupTableAddress,
): Transaction {
  const { compiled } = decodeWire(printable);
  const { computeUnits } = printable;

  if (computeUnits === undefined || setsComputeUnitLimit(compiled)) {
    const wireBytes = buildUnsignedTransactionBytes(
      compiled.header.numSignerAccounts,
      compiledMessageEncoder.encode({
        version: compiled.version,
        header: compiled.header,
        staticAccounts: compiled.staticAccounts,
        instructions: compiled.instructions,
        addressTableLookups: compiled.addressTableLookups,
        lifetimeToken: latestBlockhash.blockhash,
      }),
    );
    assert(
      wireBytes.length <= SOLANA_MAX_TRANSACTION_SIZE,
      `The transaction is ${wireBytes.length} bytes, over the ${SOLANA_MAX_TRANSACTION_SIZE}-byte limit`,
    );
    return transactionDecoder.decode(wireBytes);
  }

  const recompiled = prependComputeUnitLimit({
    compiled,
    computeUnits,
    addressesByLookupTableAddress,
    lifetime: latestBlockhash,
  });
  const wireBytes = buildUnsignedTransactionBytes(
    recompiled.header.numSignerAccounts,
    compiledMessageEncoder.encode(recompiled),
  );
  assert(
    wireBytes.length <= SOLANA_MAX_TRANSACTION_SIZE,
    `Adding the compute unit limit of ${computeUnits} makes the transaction ${wireBytes.length} bytes, over the ${SOLANA_MAX_TRANSACTION_SIZE}-byte limit`,
  );
  return transactionDecoder.decode(wireBytes);
}

/**
 * Asserts that a printable transaction can be sent: every lookup table its
 * message loads accounts from is in `lookupTables`, its readable fields
 * describe its message, including the accounts loaded from those tables (see
 * assertPrintableSvmTransactionMatchesWire), and its message can be built
 * with the compute unit limit it carries (see
 * getPrintableSvmTransactionWithBlockhash).
 */
export function assertPrintableSvmTransactionSendable(
  printable: ParsedPrintableSvmTransaction,
  lookupTables: AddressesByLookupTableAddress | undefined,
): void {
  for (const lookupTable of getPrintableSvmTransactionLookupTables(printable)) {
    assert(
      lookupTables?.[lookupTable],
      `Lookup table ${lookupTable} of the transaction was not resolved`,
    );
  }
  assertPrintableSvmTransactionMatchesWire(printable, lookupTables);
  getPrintableSvmTransactionWithBlockhash(
    printable,
    { blockhash: DEFAULT_BLOCKHASH, lastValidBlockHeight: 0n },
    lookupTables,
  );
}
