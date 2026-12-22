import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect } from 'chai';

import { ProtocolType, SubmitterType } from '@hyperlane-xyz/provider-sdk';
import { SealevelSigner } from '@hyperlane-xyz/sealevel-sdk';

import { AltVMFileSubmitter } from './AltVMFileSubmitter.js';

describe('AltVMFileSubmitter', () => {
  it('exports unstamped Sealevel governance as v0 on a v1-default chain', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'svm-file-submitter-'));
    try {
      const signer = await SealevelSigner.connectWithSigner(
        {
          name: 'local',
          chainId: 1,
          domainId: 1,
          protocol: ProtocolType.Sealevel,
          rpcUrls: [{ http: 'http://127.0.0.1:1' }],
          maxSupportedTransactionVersion: 1,
          sealevelTransactionVersion: 1,
          sealevelV1TransactionsEnabled: true,
        },
        '01'.repeat(32),
      );
      const filepath = join(directory, 'transactions.json');
      const submitter = new AltVMFileSubmitter(signer, {
        type: SubmitterType.File,
        chain: 'local',
        filepath,
      });
      const transaction = {
        instructions: [],
        heapSize: 256 * 1024,
        loadedAccountsDataSizeLimit: 128 * 1024,
      };
      await submitter.submit({
        chain: 'local',
        sender: undefined,
        annotation: 'Set heap size',
        transaction,
      });
      const expected = await signer.transactionToPrintableJson({
        ...transaction,
        version: 0,
      });
      const [written] = JSON.parse(await readFile(filepath, 'utf8'));
      expect(written).to.deep.equal({
        chain: 'local',
        annotation: 'Set heap size',
        transaction: JSON.parse(JSON.stringify(expected)),
      });
      expect(written).not.to.have.property('sender');
      expect(written.transaction).not.to.have.property('annotation');
      expect(expected.instructions).to.have.length(2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('writes the sender when known and appends to existing transactions', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'svm-file-submitter-'));
    try {
      const signer = await SealevelSigner.connectWithSigner(
        {
          name: 'local',
          chainId: 1,
          domainId: 1,
          protocol: ProtocolType.Sealevel,
          rpcUrls: [{ http: 'http://127.0.0.1:1' }],
        },
        '01'.repeat(32),
      );
      const sender = signer.getSignerAddress();
      const filepath = join(directory, 'transactions.json');
      const submitter = new AltVMFileSubmitter(signer, {
        type: SubmitterType.File,
        chain: 'local',
        filepath,
      });
      const transaction = { instructions: [] };

      await submitter.submit({ chain: 'local', sender, transaction });
      await submitter.submit({
        chain: 'local',
        sender: undefined,
        transaction,
      });

      const expected = JSON.parse(
        JSON.stringify(await signer.transactionToPrintableJson(transaction)),
      );
      expect(JSON.parse(await readFile(filepath, 'utf8'))).to.deep.equal([
        { chain: 'local', sender, transaction: expected },
        { chain: 'local', transaction: expected },
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
