import { assert } from '@hyperlane-xyz/utils';

import { TransactionWithMetadata } from '../module.js';

export function assertTransactionMetadata(
  tx: TransactionWithMetadata<unknown>,
  expected: { chain: string; sender: string | undefined },
): void {
  assert(
    tx.chain === expected.chain,
    `Expected chain ${expected.chain}, got ${tx.chain}`,
  );
  assert(
    tx.sender === expected.sender,
    `Expected sender ${expected.sender}, got ${tx.sender}`,
  );
  assert(
    !('annotation' in Object(tx.transaction)),
    'annotation must be on the wrapper, not the transaction',
  );
}
