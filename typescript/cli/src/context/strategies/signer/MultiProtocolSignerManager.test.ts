import { expect } from 'chai';
import { Wallet } from 'ethers';

import {
  MultiProtocolProvider,
  TxSubmitterType,
  test1,
  test2,
  test3,
} from '@hyperlane-xyz/sdk';
import { ProtocolType } from '@hyperlane-xyz/utils';

import { type ExtendedChainSubmissionStrategy } from '../../../submitters/types.js';

import { HttpRemoteEvmSigner } from './HttpRemoteEvmSigner.js';
import { MultiProtocolSignerManager } from './MultiProtocolSignerManager.js';

// Deterministic hardhat/anvil accounts 1 and 2.
const KEY_A =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const ADDRESS_A = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const KEY_B =
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const ADDRESS_B = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';

describe('MultiProtocolSignerManager', () => {
  const previousToken = process.env.HYP_HTTP_SIGNER_TOKEN;

  beforeEach(() => {
    process.env.HYP_HTTP_SIGNER_TOKEN = 'ab'.repeat(32);
  });

  afterEach(() => {
    if (previousToken === undefined) delete process.env.HYP_HTTP_SIGNER_TOKEN;
    else process.env.HYP_HTTP_SIGNER_TOKEN = previousToken;
  });

  it('signs with the signerUrl or privateKey of a top-level jsonRpc submitter instead of --key, without changing the strategy', async () => {
    const strategy: ExtendedChainSubmissionStrategy = {
      [test1.name]: {
        submitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: test1.name,
          signerUrl: `http://127.0.0.1:3333/#${ADDRESS_A.toLowerCase()}`,
        },
      },
      [test2.name]: {
        submitter: { type: TxSubmitterType.JSON_RPC, chain: test2.name },
      },
      [test3.name]: {
        submitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: test3.name,
          privateKey: KEY_A,
        },
      },
    };

    const manager = await MultiProtocolSignerManager.init(
      strategy,
      [test1.name, test2.name, test3.name],
      new MultiProtocolProvider({
        [test1.name]: test1,
        [test2.name]: test2,
        [test3.name]: test3,
      }),
      { key: { [ProtocolType.Ethereum]: KEY_B } },
    );

    const httpSigner = manager.getEVMSigner(test1.name);
    expect(httpSigner).to.be.instanceOf(HttpRemoteEvmSigner);
    expect(await httpSigner.getAddress()).to.equal(ADDRESS_A);
    const keySigner = manager.getEVMSigner(test2.name);
    expect(keySigner).to.be.instanceOf(Wallet);
    expect(await keySigner.getAddress()).to.equal(ADDRESS_B);
    const strategyKeySigner = manager.getEVMSigner(test3.name);
    expect(strategyKeySigner).to.be.instanceOf(Wallet);
    expect(await strategyKeySigner.getAddress()).to.equal(ADDRESS_A);
    expect(strategy[test1.name]?.submitter).to.deep.equal({
      type: TxSubmitterType.JSON_RPC,
      chain: test1.name,
      signerUrl: `http://127.0.0.1:3333/#${ADDRESS_A.toLowerCase()}`,
    });
    expect(strategy[test2.name]?.submitter).to.deep.equal({
      type: TxSubmitterType.JSON_RPC,
      chain: test2.name,
    });
  });
});
