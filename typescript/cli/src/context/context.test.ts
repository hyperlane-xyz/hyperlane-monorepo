import { expect } from 'chai';
import sinon from 'sinon';

import {
  HttpClientRegistry,
  ethereum,
  solanamainnet,
} from '@hyperlane-xyz/registry';

import { getContext } from './context.js';

describe('getContext', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('reads one metadata snapshot per command for both providers', async () => {
    const metadata = { ethereum, solanamainnet };
    const read = sinon
      .stub(HttpClientRegistry.prototype, 'getMetadata')
      .resolves(metadata);
    const context = await getContext({
      registryUris: ['http://localhost:3001'],
      skipLocalSigner: true,
    });

    expect(read.callCount).to.equal(1);
    expect(context.multiProvider.metadata).to.deep.equal(metadata);
    expect(context.multiProtocolProvider.metadata).to.deep.equal(metadata);
  });
});
