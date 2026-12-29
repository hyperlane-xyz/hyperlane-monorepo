import { expect } from 'chai';

import {
  type SvmForkTransaction,
  parseSvmForkConfig,
} from './svm-fork-config.js';

const PRINTABLE = {
  transaction_base58: '3Bxs4h24hBtQy9rw',
  message_base58: '2Uw1bpnsXxu3e',
  computeUnits: 400_000,
  waitForSlotAdvance: true,
  instructions: [{ programAddress: '11111111111111111111111111111111' }],
};

const LEGACY_PRINTABLE = {
  annotation: 'legacy update',
  transaction_base58: '4NCYB3kRT6tiVzTu',
};

const TRANSACTION_WITH_METADATA = {
  chain: 'solanamainnet',
  sender: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin',
  annotation: 'enroll remote routers',
  transaction: PRINTABLE,
};

const EXPECTED_FROM_METADATA: SvmForkTransaction = {
  annotation: 'enroll remote routers',
  transaction_base58: '3Bxs4h24hBtQy9rw',
  message_base58: '2Uw1bpnsXxu3e',
  computeUnits: 400_000,
  waitForSlotAdvance: true,
  instructions: [{ programAddress: '11111111111111111111111111111111' }],
};

const noFileReader = <T>(path: string): T => {
  throw new Error(`Unexpected file read: ${path}`);
};

interface Case {
  name: string;
  entries: unknown[];
  expected: SvmForkTransaction[];
}

const cases: Case[] = [
  {
    name: 'printable transactions',
    entries: [LEGACY_PRINTABLE],
    expected: [LEGACY_PRINTABLE],
  },
  {
    name: 'transactions with metadata',
    entries: [TRANSACTION_WITH_METADATA],
    expected: [EXPECTED_FROM_METADATA],
  },
  {
    name: 'a mix of both formats',
    entries: [LEGACY_PRINTABLE, TRANSACTION_WITH_METADATA],
    expected: [LEGACY_PRINTABLE, EXPECTED_FROM_METADATA],
  },
];

describe('parseSvmForkConfig', () => {
  for (const c of cases) {
    it(`parses inline ${c.name}`, () => {
      const { transactions } = parseSvmForkConfig(
        { transactions: c.entries },
        noFileReader,
      );

      expect(transactions).to.deep.equal(c.expected);
    });

    it(`parses a file of ${c.name}`, () => {
      const readPaths: string[] = [];
      const fileReader = <T>(path: string): T => {
        readPaths.push(path);
        // CAST: test double returning the raw file content the parser validates.
        return c.entries as unknown as T;
      };

      const { transactions } = parseSvmForkConfig(
        { path: 'warp-apply-receipts.json' },
        fileReader,
      );

      expect(readPaths).to.deep.equal(['warp-apply-receipts.json']);
      expect(transactions).to.deep.equal(c.expected);
    });
  }

  it('rejects a transaction with metadata whose transaction is not printable', () => {
    expect(() =>
      parseSvmForkConfig(
        {
          transactions: [
            {
              chain: 'solanamainnet',
              transaction: { instructions: [] },
            },
          ],
        },
        noFileReader,
      ),
    ).to.throw('transaction_base58');
  });
});
