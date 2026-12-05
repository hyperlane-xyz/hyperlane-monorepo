import chai, { expect } from 'chai';
import chaiAsPromised from 'chai-as-promised';
import { providers, utils } from 'ethers';
import sinon from 'sinon';

import { IAccessManager__factory } from '@hyperlane-xyz/core';
import { Address, ProtocolType, assert, eqAddress } from '@hyperlane-xyz/utils';

import { TestChainName } from '../../../../consts/testChains.js';
import { blockAt } from '../../../../test/aevoChainStubs.js';
import { MultiProvider } from '../../../MultiProvider.js';
import { EV5TransactionWithMetadata } from '../../../ProviderType.js';
import { TxSubmitterInterface } from '../TxSubmitterInterface.js';
import { TxSubmitterType } from '../TxSubmitterTypes.js';
import { SubmitterFactory, getSubmitter } from '../submitterBuilderGetter.js';

import { EV5JsonRpcSubmissionError } from './EV5JsonRpcTxSubmitter.js';
import { EvmAccessManagerSubmitterProps } from './types.js';

chai.use(chaiAsPromised);

describe('EV5AccessManagerSubmitter.fromConfig', () => {
  const chain = TestChainName.test1;
  const ACCESS_MANAGER_MOCK: Address =
    '0x3D079E977d644c914a344Dcb5Ba54dB243Cc4863';
  const HASH_16_BYTES_MOCK: Address = '0x12345678901234567890123456789012';

  function buildConfig(fields: {
    accessManagerAddress: Address;
    caller?: Address;
  }): EvmAccessManagerSubmitterProps {
    return {
      type: TxSubmitterType.ACCESS_MANAGER,
      chain,
      accessManagerAddress: fields.accessManagerAddress,
      caller: fields.caller,
      proposerSubmitter: { type: TxSubmitterType.JSON_RPC, chain },
    };
  }

  const cases: Array<{
    name: string;
    config: EvmAccessManagerSubmitterProps;
    expectedError: string;
  }> = [
    {
      name: 'the accessManagerAddress is a 16-byte value',
      config: buildConfig({ accessManagerAddress: HASH_16_BYTES_MOCK }),
      expectedError: `AccessManager address ${HASH_16_BYTES_MOCK} on ${chain} must be a valid EVM address`,
    },
    {
      name: 'the caller is a 16-byte value',
      config: buildConfig({
        accessManagerAddress: ACCESS_MANAGER_MOCK,
        caller: HASH_16_BYTES_MOCK,
      }),
      expectedError: `AccessManager caller ${HASH_16_BYTES_MOCK} on ${chain} must be a valid EVM address`,
    },
  ];

  for (const { name, config, expectedError } of cases) {
    it(`should reject the config when ${name}`, async () => {
      await expect(
        getSubmitter<ProtocolType.Ethereum>(
          MultiProvider.createTestMultiProvider(),
          config,
          {},
        ),
      ).to.be.rejectedWith(expectedError);
    });
  }

  it('should accept addresses with a bad EIP-55 checksum', async () => {
    // Mixed-case casings with a wrong checksum of ACCESS_MANAGER_MOCK and
    // 0x32e02dDB233958834fcB5E93b11E254F8D1EAd1b
    const submitter = await getSubmitter<ProtocolType.Ethereum>(
      MultiProvider.createTestMultiProvider(),
      buildConfig({
        accessManagerAddress: '0x3d079E977d644c914a344Dcb5Ba54dB243Cc4863',
        caller: '0x32E02dDB233958834fcB5E93b11E254F8D1EAd1b',
      }),
      {},
    );

    expect(submitter.txSubmitterType).to.equal(TxSubmitterType.ACCESS_MANAGER);
  });
});

describe('EV5AccessManagerSubmitter.submit', () => {
  const chain = TestChainName.test1;
  const ACCESS_MANAGER = '0x3D079E977d644c914a344Dcb5Ba54dB243Cc4863';
  const CALLER = '0x32e02dDB233958834fcB5E93b11E254F8D1EAd1b';
  // The caller may call IMMEDIATE right away and only schedule DELAYED and
  // ALREADY_SCHEDULED, whose call is already scheduled on chain.
  const IMMEDIATE = '0x0000000000000000000000000000000000000a11';
  const DELAYED = '0x0000000000000000000000000000000000000a12';
  const ALREADY_SCHEDULED = '0x0000000000000000000000000000000000000a13';
  const CALL_DATA = '0xdeadbeef';
  const accessManagerInterface = IAccessManager__factory.createInterface();

  let multiProvider: MultiProvider;
  let proposerBatches: string[][];
  let proposerFailures: Error[];

  beforeEach(() => {
    const provider = new providers.JsonRpcProvider('http://127.0.0.1:8545');
    multiProvider = MultiProvider.createTestMultiProvider({ provider });
    const answers: Record<string, string> = {
      [accessManagerInterface.getSighash('isTargetClosed')]:
        accessManagerInterface.encodeFunctionResult('isTargetClosed', [false]),
      [accessManagerInterface.getSighash('expiration')]:
        accessManagerInterface.encodeFunctionResult('expiration', [0]),
    };
    sinon.stub(provider, 'call').callsFake(async (transaction) => {
      const data = await transaction.data;
      assert(typeof data === 'string', 'Expected call data');
      if (data.startsWith(accessManagerInterface.getSighash('canCall'))) {
        const [, target] = accessManagerInterface.decodeFunctionData(
          'canCall',
          data,
        );
        return accessManagerInterface.encodeFunctionResult(
          'canCall',
          eqAddress(target, IMMEDIATE) ? [true, 0] : [false, 60],
        );
      }
      // The id of an operation is its target, padded to 32 bytes.
      if (data.startsWith(accessManagerInterface.getSighash('hashOperation'))) {
        const [, target] = accessManagerInterface.decodeFunctionData(
          'hashOperation',
          data,
        );
        return accessManagerInterface.encodeFunctionResult('hashOperation', [
          utils.hexZeroPad(target, 32),
        ]);
      }
      if (data.startsWith(accessManagerInterface.getSighash('getSchedule'))) {
        const [id] = accessManagerInterface.decodeFunctionData(
          'getSchedule',
          data,
        );
        const readyAt =
          id === utils.hexZeroPad(ALREADY_SCHEDULED, 32) ? 1_000 : 0;
        return accessManagerInterface.encodeFunctionResult('getSchedule', [
          readyAt,
        ]);
      }
      const answer = answers[data.slice(0, 10)];
      assert(answer, `Unexpected call data ${data}`);
      return answer;
    });
    sinon.stub(provider, 'getBlock').resolves(blockAt(1));
    proposerBatches = [];
    proposerFailures = [];
  });

  afterEach(() => sinon.restore());

  // The proposer records each batch as `<AccessManager function>:<target>`
  // and fails with the next queued failure, if any.
  async function buildAccessManager(): Promise<
    TxSubmitterInterface<ProtocolType.Ethereum>
  > {
    const proposer: SubmitterFactory = () => ({
      txSubmitterType: TxSubmitterType.JSON_RPC,
      submit: async (...txs: EV5TransactionWithMetadata[]) => {
        proposerBatches.push(
          txs.map(({ transaction }) => {
            assert(transaction.data, 'Expected proposer tx data');
            const { name, args } = accessManagerInterface.parseTransaction({
              data: transaction.data,
            });
            return `${name}:${args[0]}`;
          }),
        );
        const failure = proposerFailures.shift();
        if (failure) throw failure;
        return [];
      },
    });
    return getSubmitter<ProtocolType.Ethereum>(
      multiProvider,
      {
        type: TxSubmitterType.ACCESS_MANAGER,
        chain,
        accessManagerAddress: ACCESS_MANAGER,
        caller: CALLER,
        proposerSubmitter: { type: TxSubmitterType.JSON_RPC, chain },
      },
      {},
      { [ProtocolType.Ethereum]: { [TxSubmitterType.JSON_RPC]: proposer } },
    );
  }

  function call(to: string, annotation: string): EV5TransactionWithMetadata {
    return {
      chain,
      sender: CALLER,
      annotation,
      transaction: {
        chainId: multiProvider.getEvmChainId(chain),
        to,
        data: CALL_DATA,
      },
    };
  }

  function deferredExecute(target: string, label: string) {
    return {
      to: ACCESS_MANAGER,
      data: accessManagerInterface.encodeFunctionData('execute', [
        target,
        CALL_DATA,
      ]),
      chainId: multiProvider.getEvmChainId(chain),
      from: CALLER,
      annotation: `Execute ${label} via AccessManager ${ACCESS_MANAGER}`,
    };
  }

  const nothingBroadcast = () =>
    new EV5JsonRpcSubmissionError(
      'nothing broadcast',
      [],
      new Error('estimation failed'),
    );

  it('executes an immediate call on the retry of a batch whose proposer broadcast nothing', async () => {
    const accessManager = await buildAccessManager();
    proposerFailures.push(nothingBroadcast());
    const batch = [
      call(IMMEDIATE, 'immediate call'),
      call(DELAYED, 'delayed call'),
    ];

    await expect(accessManager.submit(...batch)).to.be.rejectedWith(
      EV5JsonRpcSubmissionError,
      'nothing broadcast',
    );
    const results = await accessManager.submit(...batch);

    const expectedBatch = [
      `execute:${utils.getAddress(IMMEDIATE)}`,
      `schedule:${utils.getAddress(DELAYED)}`,
    ];
    expect(proposerBatches).to.deep.equal([expectedBatch, expectedBatch]);
    expect(results).to.deep.equal([deferredExecute(DELAYED, 'delayed call')]);
  });

  it('defers a later immediate call after a batch with an already scheduled call whose proposer broadcast nothing', async () => {
    const accessManager = await buildAccessManager();
    proposerFailures.push(nothingBroadcast());

    await expect(
      accessManager.submit(
        call(IMMEDIATE, 'immediate call'),
        call(ALREADY_SCHEDULED, 'already scheduled call'),
      ),
    ).to.be.rejectedWith(EV5JsonRpcSubmissionError, 'nothing broadcast');
    const results = await accessManager.submit(call(IMMEDIATE, 'later call'));

    expect(proposerBatches).to.deep.equal([
      [`execute:${utils.getAddress(IMMEDIATE)}`],
    ]);
    expect(results).to.deep.equal([deferredExecute(IMMEDIATE, 'later call')]);
  });

  interface KeptDeferralCase {
    name: string;
    failure?: () => Error;
  }

  const keptDeferralCases: KeptDeferralCase[] = [
    {
      name: 'an earlier completed schedule',
    },
    {
      name: 'an earlier schedule whose proposer partially broadcast',
      failure: () =>
        new EV5JsonRpcSubmissionError(
          'partially broadcast',
          [{ transactionHash: `0x${'ab'.repeat(32)}` }],
          new Error('reverted'),
        ),
    },
    {
      name: 'an earlier schedule whose proposer failed with another error',
      failure: () => new Error('Safe API unavailable'),
    },
  ];

  for (const { name, failure } of keptDeferralCases) {
    it(`defers a later immediate call after ${name}`, async () => {
      const accessManager = await buildAccessManager();
      if (failure) {
        const error = failure();
        proposerFailures.push(error);
        await expect(
          accessManager.submit(call(DELAYED, 'delayed call')),
        ).to.be.rejectedWith(error.message);
      } else {
        await accessManager.submit(call(DELAYED, 'delayed call'));
      }

      const results = await accessManager.submit(
        call(IMMEDIATE, 'immediate call'),
      );

      expect(proposerBatches).to.deep.equal([
        [`schedule:${utils.getAddress(DELAYED)}`],
      ]);
      expect(results).to.deep.equal([
        deferredExecute(IMMEDIATE, 'immediate call'),
      ]);
    });
  }
});
