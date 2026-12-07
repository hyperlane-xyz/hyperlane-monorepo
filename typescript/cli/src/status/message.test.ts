import { expect } from 'chai';
import sinon from 'sinon';

import { HyperlaneCore, type DispatchedMessage, type MultiProvider } from '@hyperlane-xyz/sdk';

import type { CommandContext } from '../context/types.js';
import { filterRelayableMessages, getMessageStatusRecords } from './message.js';

describe('filterRelayableMessages', () => {
  function createMockMessage(
    id: string,
    destinationChain?: string,
  ): DispatchedMessage {
    return {
      id,
      message: '0x',
      parsed: {
        version: 0,
        nonce: 0,
        origin: 1,
        sender: '0x0000000000000000000000000000000000000001',
        destination: 2,
        recipient: '0x0000000000000000000000000000000000000002',
        body: '0x',
        destinationChain,
      },
    } as unknown as DispatchedMessage;
  }

  function createMockMultiProvider(signersForChains: string[]): MultiProvider {
    return {
      tryGetSigner: (chain: string) => {
        if (signersForChains.includes(chain)) {
          return {} as any; // Return a truthy value to indicate signer exists
        }
        return undefined;
      },
    } as unknown as MultiProvider;
  }

  it('returns message as relayable when signer exists for destination', () => {
    const message = createMockMessage('msg1', 'ethereum');
    const multiProvider = createMockMultiProvider(['ethereum']);

    const result = filterRelayableMessages([message], multiProvider);

    expect(result.relayable).to.have.lengthOf(1);
    expect(result.relayable[0].id).to.equal('msg1');
    expect(result.skipped).to.have.lengthOf(0);
  });

  it('returns message as skipped when no signer exists for destination', () => {
    const message = createMockMessage('msg1', 'celestia');
    const multiProvider = createMockMultiProvider(['ethereum']);

    const result = filterRelayableMessages([message], multiProvider);

    expect(result.relayable).to.have.lengthOf(0);
    expect(result.skipped).to.have.lengthOf(1);
    expect(result.skipped[0].id).to.equal('msg1');
  });

  it('returns message as skipped when destinationChain is undefined', () => {
    const message = createMockMessage('msg1', undefined);
    const multiProvider = createMockMultiProvider(['ethereum']);

    const result = filterRelayableMessages([message], multiProvider);

    expect(result.relayable).to.have.lengthOf(0);
    expect(result.skipped).to.have.lengthOf(1);
  });

  it('correctly partitions multiple messages', () => {
    const msg1 = createMockMessage('msg1', 'ethereum');
    const msg2 = createMockMessage('msg2', 'celestia');
    const msg3 = createMockMessage('msg3', 'arbitrum');
    const msg4 = createMockMessage('msg4', undefined);

    const multiProvider = createMockMultiProvider(['ethereum', 'arbitrum']);

    const result = filterRelayableMessages(
      [msg1, msg2, msg3, msg4],
      multiProvider,
    );

    expect(result.relayable).to.have.lengthOf(2);
    expect(result.relayable.map((m) => m.id)).to.deep.equal(['msg1', 'msg3']);
    expect(result.skipped).to.have.lengthOf(2);
    expect(result.skipped.map((m) => m.id)).to.deep.equal(['msg2', 'msg4']);
  });

  it('returns empty arrays when no messages provided', () => {
    const multiProvider = createMockMultiProvider([]);

    const result = filterRelayableMessages([], multiProvider);

    expect(result.relayable).to.have.lengthOf(0);
    expect(result.skipped).to.have.lengthOf(0);
  });
});

describe('getMessageStatusRecords', () => {
  const receipt = { transactionHash: 'dispatch' };
  const message = { id: 'wanted', parsed: { destinationChain: 'destination' } };
  let lookup: sinon.SinonStub;
  let receiptLookup: sinon.SinonStub;
  let delivered: sinon.SinonStub;
  let processed: sinon.SinonStub;
  let context: CommandContext;

  beforeEach(() => {
    lookup = sinon.stub().resolves(receipt);
    receiptLookup = sinon.stub().resolves(receipt);
    delivered = sinon.stub().resolves(true);
    processed = sinon.stub().resolves({ transactionHash: 'processed' });
    sinon.stub(HyperlaneCore, 'fromAddressesMap').returns({
      tryGetDispatchTx: lookup,
      getDispatchedMessages: () => [message],
      isDelivered: delivered,
      getProcessedReceipt: processed,
    } as unknown as HyperlaneCore);
    context = {
      registry: { getAddresses: async () => ({}) },
      multiProvider: {
        getProvider: () => ({ getTransactionReceipt: receiptLookup }),
      },
    } as unknown as CommandContext;
  });

  afterEach(() => sinon.restore());

  it('reports missing transaction receipts as not_found', async () => {
    receiptLookup.resolves(null);
    expect(await getMessageStatusRecords({
      context, origin: 'origin', dispatchTx: 'dispatch',
    })).to.deep.equal({ status: 'not_found', messages: [] });
  });

  it('distinguishes no matching dispatch event from RPC failure', async () => {
    lookup.resolves(null);
    const options = { context, origin: 'origin', messageId: 'wanted' };
    expect((await getMessageStatusRecords(options)).status).to.equal('not_found');
    lookup.rejects(new Error('RPC unavailable'));
    expect((await getMessageStatusRecords(options)).status).to.equal('unknown');
  });

  it('filters unrelated messages', async () => {
    expect(await getMessageStatusRecords({
      context, origin: 'origin', dispatchTx: 'dispatch', messageId: 'other',
    })).to.deep.equal({ status: 'not_found', messages: [] });
    expect(delivered.called).to.equal(false);
  });

  it('reports delivery RPC failure as unknown', async () => {
    delivered.rejects(new Error('RPC unavailable'));
    const report = await getMessageStatusRecords({
      context, origin: 'origin', dispatchTx: 'dispatch',
    });
    expect(report.status).to.equal('unknown');
    expect(report.messages[0].status).to.equal('unknown');
  });

  it('preserves confirmed delivery when processed receipt lookup fails', async () => {
    processed.rejects(new Error('RPC unavailable'));
    const report = await getMessageStatusRecords({
      context, origin: 'origin', dispatchTx: 'dispatch',
    });
    expect(report.status).to.equal('ok');
    expect(report.messages[0].status).to.equal('delivered');
    expect(report.messages[0].processedTx).to.equal(null);
  });
});
