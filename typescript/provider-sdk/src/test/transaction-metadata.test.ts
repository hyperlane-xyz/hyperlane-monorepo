import { expect } from 'chai';

import { TransactionWithMetadata } from '../module.js';

import { assertTransactionMetadata } from './transaction-metadata.js';

const CHAIN = 'test1';
const SENDER = '0x1111111111111111111111111111111111111111';

interface Case {
  name: string;
  tx: TransactionWithMetadata<unknown>;
  expectedError: string;
}

describe('assertTransactionMetadata', () => {
  it('passes when chain and sender match and the transaction has no annotation', () => {
    expect(() => {
      assertTransactionMetadata(
        {
          chain: CHAIN,
          sender: SENDER,
          annotation: 'Set owner',
          transaction: { data: '0x' },
        },
        { chain: CHAIN, sender: SENDER },
      );
    }).not.to.throw();
  });

  it('passes when the sender is expected to be undefined', () => {
    expect(() => {
      assertTransactionMetadata(
        { chain: CHAIN, sender: undefined, transaction: { data: '0x' } },
        { chain: CHAIN, sender: undefined },
      );
    }).not.to.throw();
  });

  const cases: Case[] = [
    {
      name: 'wrong chain',
      tx: { chain: 'test2', sender: SENDER, transaction: { data: '0x' } },
      expectedError: 'Expected chain test1, got test2',
    },
    {
      name: 'wrong sender',
      tx: {
        chain: CHAIN,
        sender: '0x2222222222222222222222222222222222222222',
        transaction: { data: '0x' },
      },
      expectedError:
        'Expected sender 0x1111111111111111111111111111111111111111, got 0x2222222222222222222222222222222222222222',
    },
    {
      name: 'annotation inside the transaction',
      tx: {
        chain: CHAIN,
        sender: SENDER,
        transaction: { data: '0x', annotation: 'Set owner' },
      },
      expectedError: 'annotation must be on the wrapper, not the transaction',
    },
  ];

  for (const c of cases) {
    it(`throws on ${c.name}`, () => {
      let thrown: unknown;
      try {
        assertTransactionMetadata(c.tx, { chain: CHAIN, sender: SENDER });
      } catch (error: unknown) {
        thrown = error;
      }
      expect(thrown).to.be.instanceOf(Error);
      expect(thrown).to.have.property('message', c.expectedError);
    });
  }
});
