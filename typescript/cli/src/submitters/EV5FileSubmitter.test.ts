import { expect } from 'chai';
import { BigNumber } from 'ethers';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { readYamlOrJson, writeYamlOrJson } from '../utils/files.js';

import { EV5FileSubmitter } from './EV5FileSubmitter.js';

describe('EV5FileSubmitter', () => {
  const sender = '0x1111111111111111111111111111111111111111';
  const transaction = {
    chainId: 31337,
    to: '0x2222222222222222222222222222222222222222',
    data: '0x12345678',
  };

  let dir: string;
  let filepath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hyperlane-file-submitter-'));
    filepath = join(dir, 'transactions.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true });
  });

  it('writes transactions with their metadata', async () => {
    await new EV5FileSubmitter({ chain: 'anvil2', filepath }).submit({
      chain: 'anvil2',
      sender,
      annotation: 'set ISM',
      transaction,
    });

    expect(readYamlOrJson(filepath)).to.deep.equal([
      { chain: 'anvil2', sender, annotation: 'set ISM', transaction },
    ]);
  });

  it('omits an unknown sender and a missing annotation', async () => {
    await new EV5FileSubmitter({ chain: 'anvil2', filepath }).submit({
      chain: 'anvil2',
      sender: undefined,
      transaction,
    });

    const [entry] = readYamlOrJson<object[]>(filepath);
    expect(entry).to.deep.equal({ chain: 'anvil2', transaction });
    expect(entry).to.not.have.property('sender');
    expect(entry).to.not.have.property('annotation');
  });

  it('serializes BigNumber values as decimal strings', async () => {
    await new EV5FileSubmitter({ chain: 'anvil2', filepath }).submit({
      chain: 'anvil2',
      sender,
      transaction: {
        chainId: transaction.chainId,
        to: transaction.to,
        data: transaction.data,
        value: BigNumber.from(5),
      },
    });

    expect(readYamlOrJson(filepath)).to.deep.equal([
      {
        chain: 'anvil2',
        sender,
        transaction: {
          chainId: transaction.chainId,
          to: transaction.to,
          data: transaction.data,
          value: '5',
        },
      },
    ]);
  });

  it('appends to the transactions already in the file', async () => {
    writeYamlOrJson(filepath, [transaction]);

    await new EV5FileSubmitter({ chain: 'anvil2', filepath }).submit({
      chain: 'anvil2',
      sender,
      transaction,
    });

    expect(readYamlOrJson(filepath)).to.deep.equal([
      transaction,
      { chain: 'anvil2', sender, transaction },
    ]);
  });
});
