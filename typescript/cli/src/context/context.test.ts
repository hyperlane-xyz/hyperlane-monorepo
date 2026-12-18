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
    const metadata = {
      ethereum: {
        ...ethereum,
        blockExplorers: ethereum.blockExplorers?.map((explorer) => ({
          ...explorer,
          apiKey: undefined,
        })),
      },
      solanamainnet,
    };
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

    // warp apply prompts for a verification key after deriving its signer.
    const signerProvider = context.multiProtocolProvider.toMultiProvider();
    const explorer = context.chainMetadata.ethereum.blockExplorers?.[0];
    if (!explorer) throw new Error('Expected an Ethereum explorer');
    explorer.apiKey = 'verification-only';
    expect(context.multiProvider.getExplorerApi('ethereum').apiKey).to.equal(
      'verification-only',
    );
    expect(signerProvider.getExplorerApi('ethereum').apiKey).to.be.undefined;
  });
});
