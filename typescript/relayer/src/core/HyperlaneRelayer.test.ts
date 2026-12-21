import { expect } from 'chai';
import sinon from 'sinon';

import { HyperlaneCore, MultiProvider } from '@hyperlane-xyz/sdk';

import { HyperlaneRelayer } from './HyperlaneRelayer.js';

describe('HyperlaneRelayer backlog', () => {
  afterEach(() => sinon.restore());

  it('yields until the first retry is due, then skips past later retries', async () => {
    const clock = sinon.useFakeTimers();
    const multiProvider = new MultiProvider({});
    const getProvider = sinon
      .stub(multiProvider, 'getProvider')
      .throws('offline');
    let polls = 0;
    const relayer = new HyperlaneRelayer({
      core: new HyperlaneCore({}, multiProvider),
      retryTimeout: 100,
      observer: {
        onEvent(event) {
          // Bound a regression that would otherwise spin forever under fake time.
          if (event.type === 'backlog' && ++polls > 3) relayer.stop();
        },
      },
    });
    const retry = {
      lastAttempt: 0,
      attempts: 2,
      message: '0x' + '00'.repeat(77),
      dispatchTx: '0x01',
    };
    relayer.hydrate({
      ism: {},
      hook: {},
      backlog: [retry, { ...retry, attempts: 1, dispatchTx: '0x02' }],
    });

    relayer.start();
    await clock.tickAsync(99);
    expect(polls).to.equal(1);
    sinon.assert.notCalled(getProvider);
    await clock.tickAsync(1);
    sinon.assert.calledOnce(getProvider);
    expect(relayer.backlog).to.deep.equal([
      retry,
      { ...retry, lastAttempt: 100, dispatchTx: '0x02' },
    ]);
    relayer.stop();
    await clock.tickAsync(1000);
    sinon.assert.calledOnce(getProvider);
  });
});
