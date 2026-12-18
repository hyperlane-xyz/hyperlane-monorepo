import { expect } from 'chai';
import { constants, utils } from 'ethers';

import { TimelockController__factory } from '@hyperlane-xyz/core';

import { getTimelockExecutableTransactionFromBatch } from './utils.js';

describe('timelock execution', () => {
  const iface = TimelockController__factory.createInterface();
  const call = {
    to: constants.AddressZero,
    data: '0x1234',
    value: constants.One,
  };
  const predecessor = utils.id('previous');
  const salt = utils.id('salt');

  for (const batch of [false, true]) {
    const method = batch ? 'executeBatch' : 'execute';
    it(`reconstructs ${method} from a single scheduled event`, () => {
      const args = [call.to, call.value, call.data];
      const id = utils.keccak256(
        utils.defaultAbiCoder.encode(
          [
            ...(batch
              ? ['address[]', 'uint256[]', 'bytes[]']
              : ['address', 'uint256', 'bytes']),
            'bytes32',
            'bytes32',
          ],
          [...(batch ? args.map((arg) => [arg]) : args), predecessor, salt],
        ),
      );
      const encoded = getTimelockExecutableTransactionFromBatch({
        id,
        data: [call],
        delay: 1,
        predecessor,
        salt,
      });
      expect(iface.parseTransaction({ data: encoded }).name).to.equal(method);
    });
  }
  it('rejects inconsistent event data', () => {
    expect(() =>
      getTimelockExecutableTransactionFromBatch({
        id: constants.HashZero,
        data: [call],
        delay: 1,
        predecessor,
        salt,
      }),
    ).to.throw('Cannot reconstruct');
  });
});
