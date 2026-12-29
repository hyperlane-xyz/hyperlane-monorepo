import { utils } from 'ethers';

import { TimelockController__factory } from '@hyperlane-xyz/core';
import { HexString } from '@hyperlane-xyz/utils';

import { TimelockTx } from '../types.js';

export function getTimelockExecutableTransactionFromBatch({
  id,
  data,
  predecessor,
  salt,
}: TimelockTx): HexString {
  const iface = TimelockController__factory.createInterface();
  // CallScheduled does not distinguish schedule from a one-call scheduleBatch.
  // OZ hashes the ABI-encoded arguments, excluding the function selector.
  const matches = (encoded: string) =>
    utils.keccak256(utils.hexDataSlice(encoded, 4)) === id.toLowerCase();
  if (data.length === 1) {
    const [call] = data;
    const single = iface.encodeFunctionData('execute', [
      call.to,
      call.value ?? 0,
      call.data,
      predecessor,
      salt,
    ]);
    if (matches(single)) return single;
  }
  const batch = iface.encodeFunctionData('executeBatch', [
    data.map((call) => call.to),
    data.map((call) => call.value ?? 0),
    data.map((call) => call.data),
    predecessor,
    salt,
  ]);
  if (!matches(batch))
    throw new Error(`Cannot reconstruct timelock operation ${id}`);
  return batch;
}
