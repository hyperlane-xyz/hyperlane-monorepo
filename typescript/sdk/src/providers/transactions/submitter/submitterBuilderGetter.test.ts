import { expect } from 'chai';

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
