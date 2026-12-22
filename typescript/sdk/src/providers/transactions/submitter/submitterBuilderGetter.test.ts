import { expect } from 'chai';
import { Wallet } from 'ethers';

import { ProtocolType, assert } from '@hyperlane-xyz/utils';

import { TestChainName } from '../../../consts/testChains.js';
import { MultiProvider } from '../../MultiProvider.js';
import { EV5TransactionWithMetadata } from '../../ProviderType.js';
import { randomAddress } from '../../../test/testUtils.js';

import { RoutingSenderSubmitter } from './RoutingSenderSubmitter.js';
import { TxSubmitterInterface } from './TxSubmitterInterface.js';
import { TxSubmitterType } from './TxSubmitterTypes.js';
import { EV5JsonRpcTxSubmitter } from './ethersV5/EV5JsonRpcTxSubmitter.js';
import {
  type SubmitterFactory,
  getSubmitter,
} from './submitterBuilderGetter.js';

describe('getSubmitter additionalSubmitterFactories threading', () => {
  const chain = TestChainName.test1;
  let multiProvider: MultiProvider;

  beforeEach(() => {
    multiProvider = MultiProvider.createTestMultiProvider();
  });

  it('keeps custom factories available when a nested resolution passes an empty factory map', async () => {
    let nestedOverrideCalls = 0;

    // GNOSIS_SAFE is overridden to act as a wrapping submitter that recursively
    // resolves a nested JSON_RPC submitter, deliberately forwarding an EMPTY
    // factory map (the exact case the `??` bug mishandled at depth >= 2).
    const overrides: Record<string, SubmitterFactory> = {
      [TxSubmitterType.GNOSIS_SAFE]: (
        mp,
        metadata,
        coreAddressesByChain,
        getSubmitterFn,
      ) =>
        getSubmitterFn(
          mp,
          { type: TxSubmitterType.JSON_RPC, chain: metadata.chain },
          coreAddressesByChain,
          {},
        ),
      [TxSubmitterType.JSON_RPC]: (mp, metadata) => {
        nestedOverrideCalls++;
        return new EV5JsonRpcTxSubmitter(mp, metadata);
      },
    };

    await getSubmitter(
      multiProvider,
      {
        type: TxSubmitterType.GNOSIS_SAFE,
        chain,
        safeAddress: randomAddress(),
      },
      {},
      { [ProtocolType.Ethereum]: overrides },
    );

    // With the buggy `nestedFactories ?? additionalSubmitterFactories`, the empty
    // map would have shadowed the parent's overrides and the DEFAULT JSON_RPC
    // factory would have run instead, leaving this counter at 0.
    expect(nestedOverrideCalls).to.equal(1);
  });

  it(`resolves the children of a ${TxSubmitterType.ROUTING_SENDER} submitter with the custom factories`, async () => {
    const sender = randomAddress();
    const builtChildren: string[] = [];
    const submittedSenders: (string | undefined)[] = [];
    const overrides: Record<string, SubmitterFactory> = {
      [TxSubmitterType.GNOSIS_TX_BUILDER]: (_mp, metadata) => {
        builtChildren.push(metadata.type);
        const child: TxSubmitterInterface<ProtocolType.Ethereum> = {
          txSubmitterType: metadata.type,
          submit: async (...txs: EV5TransactionWithMetadata[]) => {
            submittedSenders.push(...txs.map((tx) => tx.sender));
            return [];
          },
        };
        return child;
      },
    };

    const routing = await getSubmitter<ProtocolType.Ethereum>(
      multiProvider,
      {
        type: TxSubmitterType.ROUTING_SENDER,
        chain,
        submitters: {
          [sender]: {
            type: TxSubmitterType.GNOSIS_TX_BUILDER,
            chain,
            safeAddress: randomAddress(),
            version: '1.0',
          },
        },
        fallbackSubmitter: { type: TxSubmitterType.JSON_RPC, chain },
      },
      {},
      { [ProtocolType.Ethereum]: overrides },
    );
    assert(
      routing instanceof RoutingSenderSubmitter,
      `Expected a ${TxSubmitterType.ROUTING_SENDER} submitter`,
    );
    await routing.submit({
      chain,
      sender,
      transaction: { to: sender, data: '0x' },
    });

    expect(builtChildren).to.deep.equal([TxSubmitterType.GNOSIS_TX_BUILDER]);
    expect(submittedSenders).to.deep.equal([sender]);
  });
});

describe(`the default ${TxSubmitterType.JSON_RPC} submitter factory`, () => {
  const chain = TestChainName.test1;
  // Deterministic hardhat/anvil accounts 0 and 1.
  const SIGNER_KEY =
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
  const SIGNER_ADDRESS = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
  const OTHER_KEY =
    '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
  const OTHER_ADDRESS = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

  interface Case {
    name: string;
    privateKey?: string;
    signerUrl?: string;
    expectedError?: string;
  }

  const cases: Case[] = [
    { name: 'builds the submitter when no privateKey is set' },
    {
      name: 'builds the submitter when the signerUrl is for the chain signer',
      signerUrl: `http://127.0.0.1:3333/#${SIGNER_ADDRESS.toLowerCase()}`,
    },
    {
      name: 'rejects a signerUrl for another account than the chain signer',
      signerUrl: `http://127.0.0.1:3333/#${OTHER_ADDRESS}`,
      expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${chain} has a signerUrl for ${OTHER_ADDRESS}, but transactions on ${chain} are signed by ${SIGNER_ADDRESS}`,
    },
    {
      name: 'rejects both a privateKey and a signerUrl',
      privateKey: SIGNER_KEY,
      signerUrl: `http://127.0.0.1:3333/#${SIGNER_ADDRESS}`,
      expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${chain} has both a privateKey and a signerUrl`,
    },
    {
      name: 'rejects an HTTP signer URL as the privateKey',
      privateKey: `http://127.0.0.1:3333/#${SIGNER_ADDRESS}`,
      expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${chain}: privateKey must not be an HTTP signer URL, set it as the signerUrl instead`,
    },
    {
      name: 'builds the submitter when the privateKey is the chain signer key',
      privateKey: SIGNER_KEY,
    },
    {
      name: 'rejects a privateKey of another account than the chain signer',
      privateKey: OTHER_KEY,
      expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${chain} has a privateKey for ${OTHER_ADDRESS}, but transactions on ${chain} are signed by ${SIGNER_ADDRESS}`,
    },
    {
      name: 'rejects a malformed privateKey',
      privateKey: `${OTHER_KEY}1`,
      expectedError: `${TxSubmitterType.JSON_RPC} submitter on ${chain} has an invalid privateKey`,
    },
  ];

  for (const { name, privateKey, signerUrl, expectedError } of cases) {
    it(name, async () => {
      const multiProvider = MultiProvider.createTestMultiProvider({
        signer: new Wallet(SIGNER_KEY),
      });
      const build = getSubmitter<ProtocolType.Ethereum>(
        multiProvider,
        { type: TxSubmitterType.JSON_RPC, chain, privateKey, signerUrl },
        {},
      );

      if (!expectedError) {
        const submitter = await build;
        expect(submitter).to.be.instanceOf(EV5JsonRpcTxSubmitter);
        return;
      }

      const error = await build.then(
        () => undefined,
        (err: unknown) => err,
      );
      assert(error instanceof Error, 'Expected the build to fail');
      expect(error.message).to.equal(expectedError);
      expect(error.message.includes(OTHER_KEY)).to.equal(false);
      expect(error.message.includes(OTHER_KEY.slice(2))).to.equal(false);
    });
  }
});
