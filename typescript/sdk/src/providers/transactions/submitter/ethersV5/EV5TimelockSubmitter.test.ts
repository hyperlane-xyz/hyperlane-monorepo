import { expect } from 'chai';
import { PopulatedTransaction } from 'ethers';

import {
  TimelockController,
  TimelockController__factory,
} from '@hyperlane-xyz/core';
import { ProtocolType } from '@hyperlane-xyz/utils';

import { TestChainName } from '../../../../consts/testChains.js';
import { randomAddress } from '../../../../test/testUtils.js';
import { EMPTY_BYTES_32 } from '../../../../timelock/evm/constants.js';
import { MultiProvider } from '../../../MultiProvider.js';
import { EV5TransactionWithMetadata } from '../../../ProviderType.js';
import { TxSubmitterInterface } from '../TxSubmitterInterface.js';
import { TxSubmitterType } from '../TxSubmitterTypes.js';

import { EV5TimelockSubmitter } from './EV5TimelockSubmitter.js';

class CapturingSubmitter implements TxSubmitterInterface<ProtocolType.Ethereum> {
  public readonly txSubmitterType: TxSubmitterType = TxSubmitterType.JSON_RPC;
  public readonly submitted: EV5TransactionWithMetadata[] = [];

  async submit(...txs: EV5TransactionWithMetadata[]): Promise<void> {
    this.submitted.push(...txs);
  }
}

class TestTimelockSubmitter extends EV5TimelockSubmitter {
  constructor(
    multiProvider: MultiProvider,
    proposerSubmitter: TxSubmitterInterface<ProtocolType.Ethereum>,
    timelockInstance: TimelockController,
  ) {
    super(
      {
        chain: TestChainName.test1,
        delay: 0n,
        predecessor: EMPTY_BYTES_32,
        salt: EMPTY_BYTES_32,
      },
      multiProvider,
      proposerSubmitter,
      timelockInstance,
    );
  }
}

describe('EV5TimelockSubmitter', () => {
  it('proposes the scheduleBatch call on the timelock chain without a known sender', async () => {
    const multiProvider = MultiProvider.createTestMultiProvider();
    const timelockAddress = randomAddress();
    const timelockInterface = TimelockController__factory.createInterface();
    const populate = (
      name: 'scheduleBatch' | 'executeBatch',
    ): PopulatedTransaction => ({
      to: timelockAddress,
      data: timelockInterface.getSighash(name),
    });
    // CAST: minimal TimelockController test double; only the members used by
    // EV5TimelockSubmitter.submit are implemented.
    const timelock = {
      hashOperationBatch: async () => EMPTY_BYTES_32,
      isOperation: async () => false,
      populateTransaction: {
        scheduleBatch: async () => populate('scheduleBatch'),
        executeBatch: async () => populate('executeBatch'),
      },
    } as unknown as TimelockController;
    const proposer = new CapturingSubmitter();
    const submitter = new TestTimelockSubmitter(
      multiProvider,
      proposer,
      timelock,
    );

    await submitter.submit({
      chain: TestChainName.test1,
      sender: timelockAddress,
      transaction: {
        chainId: multiProvider.getEvmChainId(TestChainName.test1),
        to: randomAddress(),
        data: '0x1234',
      },
    });

    expect(
      proposer.submitted.map(({ chain, sender, transaction }) => ({
        chain,
        sender,
        to: transaction.to,
        selector: transaction.data,
      })),
    ).to.deep.equal([
      {
        chain: TestChainName.test1,
        sender: undefined,
        to: timelockAddress,
        selector: timelockInterface.getSighash('scheduleBatch'),
      },
    ]);
  });
});
