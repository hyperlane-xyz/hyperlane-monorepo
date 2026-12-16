import type {
  BankExtension,
  QueryClient,
  SigningStargateClient,
} from '@cosmjs/stargate';
import type { CometClient } from '@cosmjs/tendermint-rpc';
import { expect } from 'chai';
import sinon from 'sinon';

import type { PostDispatchExtension } from '@hyperlane-xyz/cosmos-sdk/runtime';
import { ProtocolType } from '@hyperlane-xyz/utils';

import type { ChainMetadata } from '../../metadata/chainMetadataTypes.js';

import { connectCosmosChainClient } from './keyfunder.js';

const TEST_PRIVKEY_HEX = `0x${'01'.repeat(32)}`;
const COSMOS_NATIVE_IGP_ID = `0x${'ab'.repeat(32)}`;

function createCelestiaMetadata(chainId = 'celestia'): ChainMetadata {
  return {
    name: 'celestia',
    chainId,
    domainId: 1128614981,
    protocol: ProtocolType.CosmosNative,
    bech32Prefix: 'celestia',
    slip44: 118,
    rpcUrls: [{ http: 'https://celestia-rpc.example.com' }],
    restUrls: [{ http: 'https://celestia-rest.example.com' }],
    grpcUrls: [{ http: 'https://celestia-grpc.example.com:443' }],
    nativeToken: {
      name: 'Celestia',
      symbol: 'TIA',
      decimals: 6,
      denom: 'utia',
    },
    gasPrice: { amount: '0.002', denom: 'utia' },
  };
}

describe('Cosmos keyfunder SDK client', () => {
  afterEach(() => {
    sinon.restore();
  });

  it('disconnects the Comet client and throws before creating a signing client when RPC chainId mismatches metadata', async () => {
    const disconnect = sinon.spy();
    const status = sinon.stub().resolves({
      nodeInfo: { network: 'mocha-4' },
    });
    const fakeCometClient = {
      status,
      disconnect,
    } as unknown as CometClient;
    const connectCometFn = sinon.stub().resolves(fakeCometClient);
    const createStargateSigningClient = sinon.stub();

    let caughtError: unknown;
    try {
      await connectCosmosChainClient(
        createCelestiaMetadata('celestia'),
        TEST_PRIVKEY_HEX,
        {
          connectCometFn,
          createStargateSigningClient,
        },
      );
    } catch (error) {
      caughtError = error;
    }

    expect(caughtError).to.be.instanceOf(Error);
    expect((caughtError as Error).message).to.include(
      'Cosmos RPC chain ID mismatch for celestia',
    );
    expect((caughtError as Error).message).to.include(
      'expected "celestia", got "mocha-4"',
    );
    sinon.assert.calledOnce(disconnect);
    sinon.assert.notCalled(createStargateSigningClient);
  });

  it('connects when RPC chainId matches metadata and validates CosmosNative IGP fee denom against nativeToken.denom', async () => {
    const disconnect = sinon.spy();
    const signingDisconnect = sinon.spy();
    const register = sinon.spy();
    const fakeCometClient = {
      status: sinon.stub().resolves({
        nodeInfo: { network: 'celestia' },
      }),
      disconnect,
    } as unknown as CometClient;
    const fakeSigningClient = {
      registry: { register },
      disconnect: signingDisconnect,
    } as unknown as SigningStargateClient;

    const igpStub = sinon.stub();
    const fakeQueryClient = {
      bank: { balance: sinon.stub() },
      postDispatch: { Igp: igpStub },
    } as unknown as QueryClient & BankExtension & PostDispatchExtension;

    const client = await connectCosmosChainClient(
      createCelestiaMetadata('celestia'),
      TEST_PRIVKEY_HEX,
      {
        connectCometFn: sinon.stub().resolves(fakeCometClient),
        createStargateSigningClient: sinon.stub().resolves(fakeSigningClient),
        createNativeQueryClient: () => fakeQueryClient,
      },
    );

    sinon.assert.notCalled(disconnect);
    sinon.assert.calledOnce(register);

    // Matching native denom returns claimable balance in native base units.
    igpStub.resolves({
      igp: {
        denom: 'utia',
        claimable_fees: [{ denom: 'utia', amount: '5000000' }],
      },
    });
    const nativeBalance =
      await client.getIgpClaimableBalance(COSMOS_NATIVE_IGP_ID);
    expect(nativeBalance.toString()).to.equal('5000000');

    // Empty igp.denom falls back to nativeToken.denom cleanly.
    igpStub.resolves({
      igp: {
        denom: '',
        claimable_fees: [{ denom: 'utia', amount: '2500000' }],
      },
    });
    const fallbackBalance =
      await client.getIgpClaimableBalance(COSMOS_NATIVE_IGP_ID);
    expect(fallbackBalance.toString()).to.equal('2500000');

    // Mismatched fee denom is rejected before raw units can be compared.
    igpStub.resolves({
      igp: {
        denom: 'uusdc',
        claimable_fees: [{ denom: 'uusdc', amount: '9000000' }],
      },
    });
    let denomMismatchError: unknown;
    try {
      await client.getIgpClaimableBalance(COSMOS_NATIVE_IGP_ID);
    } catch (error) {
      denomMismatchError = error;
    }
    expect(denomMismatchError).to.be.instanceOf(Error);
    expect((denomMismatchError as Error).message).to.include(
      'uses fee denom "uusdc", expected native denom "utia"',
    );

    client.disconnect();
    sinon.assert.calledOnce(signingDisconnect);
    sinon.assert.calledOnce(disconnect);
  });
});
