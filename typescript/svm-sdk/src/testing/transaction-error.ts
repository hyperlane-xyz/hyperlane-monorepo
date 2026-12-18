import type { TransactionError } from '@solana/kit';

import { assert, stringifyObject } from '@hyperlane-xyz/utils';

type WireInteger = number | bigint;

type KitInstructionError = Extract<
  TransactionError,
  { InstructionError: unknown }
>['InstructionError'][1];

interface UnknownTransactionErrorVariant {
  readonly [variant: string]: unknown;
  readonly DuplicateInstruction?: never;
  readonly InstructionError?: never;
  readonly InsufficientFundsForRent?: never;
  readonly ProgramExecutionTemporarilyRestricted?: never;
}

interface UnknownInstructionErrorVariant {
  readonly [variant: string]: unknown;
  readonly Custom?: never;
}

/**
 * A `TransactionError` as decoded by the RPC client: integers arrive as
 * bigints despite kit's `number` typing, and a validator may return a
 * transaction or instruction error variant kit does not type.
 */
export type SimulatedTransactionError =
  | Extract<TransactionError, string>
  | { DuplicateInstruction: WireInteger }
  | {
      InstructionError: [
        WireInteger,
        (
          | Extract<KitInstructionError, string>
          | { Custom: WireInteger }
          | UnknownInstructionErrorVariant
        ),
      ];
    }
  | { InsufficientFundsForRent: { account_index: WireInteger } }
  | { ProgramExecutionTemporarilyRestricted: { account_index: WireInteger } }
  | UnknownTransactionErrorVariant;

function toSafeNumber(value: unknown, field: string): number {
  assert(
    (typeof value === 'number' || typeof value === 'bigint') &&
      Number.isSafeInteger(Number(value)),
    `Expected a safe integer for ${field} in a simulated transaction error`,
  );
  return Number(value);
}

export function normalizeTransactionError(
  err: SimulatedTransactionError,
): TransactionError {
  if (typeof err === 'string') return err;
  if ('InstructionError' in err && err.InstructionError) {
    const [index, ixError] = err.InstructionError;
    const normalizedIndex = toSafeNumber(index, 'InstructionError index');
    if (typeof ixError === 'string') {
      return { InstructionError: [normalizedIndex, ixError] };
    }
    if ('Custom' in ixError && ixError.Custom !== undefined) {
      return {
        InstructionError: [
          normalizedIndex,
          { Custom: toSafeNumber(ixError.Custom, 'InstructionError Custom') },
        ],
      };
    }
  }
  if ('DuplicateInstruction' in err && err.DuplicateInstruction !== undefined) {
    return {
      DuplicateInstruction: toSafeNumber(
        err.DuplicateInstruction,
        'DuplicateInstruction',
      ),
    };
  }
  if ('InsufficientFundsForRent' in err && err.InsufficientFundsForRent) {
    return {
      InsufficientFundsForRent: {
        account_index: toSafeNumber(
          err.InsufficientFundsForRent.account_index,
          'InsufficientFundsForRent account_index',
        ),
      },
    };
  }
  if (
    'ProgramExecutionTemporarilyRestricted' in err &&
    err.ProgramExecutionTemporarilyRestricted
  ) {
    return {
      ProgramExecutionTemporarilyRestricted: {
        account_index: toSafeNumber(
          err.ProgramExecutionTemporarilyRestricted.account_index,
          'ProgramExecutionTemporarilyRestricted account_index',
        ),
      },
    };
  }
  throw new Error(
    `Unknown simulated transaction error: ${stringifyObject(err, 'json')}`,
  );
}
