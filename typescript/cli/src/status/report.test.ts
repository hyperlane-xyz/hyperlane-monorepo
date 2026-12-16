import { expect } from 'chai';
import { type DispatchedMessage, type HyperlaneCore } from '@hyperlane-xyz/sdk';

import { collectMessageStatus } from './report.js';

describe('collectMessageStatus', () => {
  const messages = ['delivered', 'pending', 'unknown', 'receipt-error'].map(
    (id) =>
      ({
        id,
        parsed: { origin: 1, destination: 2, destinationChain: 'remote' },
      }) as DispatchedMessage,
  );

  it('preserves order and distinguishes unknown from pending and missing receipts', async () => {
    const core: Pick<HyperlaneCore, 'isDelivered' | 'getProcessedReceipt'> = {
      isDelivered: async (message) => {
        if (message.id === 'unknown') throw new Error('secret RPC URL');
        return message.id !== 'pending';
      },
      getProcessedReceipt: async (message) => {
        if (message.id === 'receipt-error') throw new Error('receipt unavailable');
        if (message.id !== 'delivered') throw new Error('unexpected receipt lookup');
        return { transactionHash: '0xprocessed' } as Awaited<
          ReturnType<HyperlaneCore['getProcessedReceipt']>
        >;
      },
    };
    const result = await collectMessageStatus(messages, core);
    expect(result.map((record) => record.status)).to.deep.equal([
      'delivered',
      'pending',
      'unknown',
      'delivered',
    ]);
    expect(result.map((record) => record.id)).to.deep.equal(
      messages.map((message) => message.id),
    );
    expect(result[0]).to.include({
      processedTx: '0xprocessed',
      receiptStatus: 'available',
    });
    expect(result[2]).to.include({ reason: 'delivery_query_failed' });
    expect(JSON.stringify(result)).not.to.include('secret RPC URL');
    expect(result[3]).to.include({
      processedTx: null,
      receiptStatus: 'unavailable',
    });
  });
});
