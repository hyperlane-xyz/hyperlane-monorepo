import { expect } from 'chai';

import { AnnotatedTx, TransactionWithMetadata, TxReceipt } from './module.js';
import { AltVMJsonRpcSubmitter } from './submitter.js';
import { MockSigner } from './test/AltVMMockSigner.js';

class RecordingSigner extends MockSigner {
  readonly sent: AnnotatedTx[] = [];
  readonly sentBatches: AnnotatedTx[][] = [];

  constructor(private readonly batching: boolean) {
    super();
  }

  override supportsTransactionBatching(): boolean {
    return this.batching;
  }

  override async sendAndConfirmTransaction(
    transaction: AnnotatedTx,
  ): Promise<TxReceipt> {
    this.sent.push(transaction);
    return { hash: `tx-${this.sent.length}` };
  }

  override async sendAndConfirmBatchTransactions(
    transactions: AnnotatedTx[],
  ): Promise<TxReceipt> {
    this.sentBatches.push(transactions);
    return { hash: 'batch' };
  }
}

const transactions: TransactionWithMetadata[] = [
  {
    chain: 'testchain',
    sender: '0xowner',
    annotation: 'first',
    transaction: { to: '0xa', data: '0x01' },
  },
  {
    chain: 'testchain',
    sender: undefined,
    transaction: { to: '0xb', data: '0x02' },
  },
];

describe('AltVMJsonRpcSubmitter', () => {
  it('sends the raw transaction of each entry one by one', async () => {
    const signer = new RecordingSigner(false);
    const submitter = new AltVMJsonRpcSubmitter(signer, { chain: 'testchain' });

    const receipts = await submitter.submit(...transactions);

    expect(signer.sent).to.deep.equal([
      { to: '0xa', data: '0x01' },
      { to: '0xb', data: '0x02' },
    ]);
    expect(signer.sentBatches).to.deep.equal([]);
    expect(receipts).to.deep.equal([{ hash: 'tx-1' }, { hash: 'tx-2' }]);
  });

  it('sends the raw transactions as one batch when the signer batches', async () => {
    const signer = new RecordingSigner(true);
    const submitter = new AltVMJsonRpcSubmitter(signer, { chain: 'testchain' });

    const receipts = await submitter.submit(...transactions);

    expect(signer.sentBatches).to.deep.equal([
      [
        { to: '0xa', data: '0x01' },
        { to: '0xb', data: '0x02' },
      ],
    ]);
    expect(signer.sent).to.deep.equal([]);
    expect(receipts).to.deep.equal([{ hash: 'batch' }]);
  });

  it('returns no receipts for no transactions', async () => {
    const signer = new RecordingSigner(true);
    const submitter = new AltVMJsonRpcSubmitter(signer, { chain: 'testchain' });

    expect(await submitter.submit()).to.deep.equal([]);
    expect(signer.sent).to.deep.equal([]);
    expect(signer.sentBatches).to.deep.equal([]);
  });
});
