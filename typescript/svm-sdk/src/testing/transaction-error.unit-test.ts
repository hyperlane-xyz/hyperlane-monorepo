import type { TransactionError } from '@solana/kit';
import { expect } from 'chai';
import { describe, it } from 'mocha';

import {
  type SimulatedTransactionError,
  normalizeTransactionError,
} from './transaction-error.js';

interface NormalizeCase {
  name: string;
  input: SimulatedTransactionError;
  expected: TransactionError;
}

interface RejectCase {
  name: string;
  input: SimulatedTransactionError;
  message: string;
}

describe('normalizeTransactionError', () => {
  const normalizeCases: NormalizeCase[] = [
    {
      name: 'converts a bigint instruction index and Custom code to numbers',
      input: { InstructionError: [1n, { Custom: 14n }] },
      expected: { InstructionError: [1, { Custom: 14 }] },
    },
    {
      name: 'keeps number instruction index and Custom code',
      input: { InstructionError: [2, { Custom: 11 }] },
      expected: { InstructionError: [2, { Custom: 11 }] },
    },
    {
      name: 'passes a string instruction error through with a numeric index',
      input: { InstructionError: [3n, 'MissingRequiredSignature'] },
      expected: { InstructionError: [3, 'MissingRequiredSignature'] },
    },
    {
      name: 'passes a string transaction error through',
      input: 'AccountInUse',
      expected: 'AccountInUse',
    },
    {
      name: 'converts a bigint DuplicateInstruction index to a number',
      input: { DuplicateInstruction: 4n },
      expected: { DuplicateInstruction: 4 },
    },
    {
      name: 'converts a bigint InsufficientFundsForRent account_index to a number',
      input: { InsufficientFundsForRent: { account_index: 5n } },
      expected: { InsufficientFundsForRent: { account_index: 5 } },
    },
    {
      name: 'converts a bigint ProgramExecutionTemporarilyRestricted account_index to a number',
      input: { ProgramExecutionTemporarilyRestricted: { account_index: 6n } },
      expected: { ProgramExecutionTemporarilyRestricted: { account_index: 6 } },
    },
  ];

  for (const c of normalizeCases) {
    it(c.name, () => {
      expect(normalizeTransactionError(c.input)).to.deep.equal(c.expected);
    });
  }

  const rejectCases: RejectCase[] = [
    {
      name: 'rejects a Custom code above Number.MAX_SAFE_INTEGER',
      input: { InstructionError: [1n, { Custom: 2n ** 60n }] },
      message:
        'Expected a safe integer for InstructionError Custom in a simulated transaction error',
    },
    {
      name: 'rejects an instruction index above Number.MAX_SAFE_INTEGER',
      input: { InstructionError: [2n ** 60n, { Custom: 14n }] },
      message:
        'Expected a safe integer for InstructionError index in a simulated transaction error',
    },
    {
      name: 'rejects an unknown instruction error variant with the serialized error',
      input: { InstructionError: [2n, { BorshIoError: 'x' }] },
      message:
        'Unknown simulated transaction error: {"InstructionError":["2",{"BorshIoError":"x"}]}',
    },
    {
      name: 'rejects an unknown variant with the serialized error',
      input: { UnexpectedVariant: { index: 3n } },
      message:
        'Unknown simulated transaction error: {"UnexpectedVariant":{"index":"3"}}',
    },
  ];

  for (const c of rejectCases) {
    it(c.name, () => {
      expect(() => normalizeTransactionError(c.input))
        .to.throw(Error)
        .with.property('message', c.message);
    });
  }
});
