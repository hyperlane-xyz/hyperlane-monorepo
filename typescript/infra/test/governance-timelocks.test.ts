import { expect } from 'chai';
import { constants, providers, Wallet, utils } from 'ethers';
import sinon from 'sinon';
import { EvmTimelockReader, MultiProvider } from '@hyperlane-xyz/sdk';
import {
  cancelAllTimelockTxs,
  getPendingTimelockTxs,
} from '../src/utils/timelock.js';
import yargs from 'yargs';

import {
  coreTimelocks,
  findCoreTimelock,
  parseCoreTimelocks,
  TimelockPurpose,
} from '../config/environments/mainnet3/governance/timelock/core.js';
import { upgradeTimelocks } from '../config/environments/mainnet3/owners.js';
import {
  determineGovernanceType,
  Owner,
  withTimelockPurpose,
} from '../src/governance.js';
import { isValidAddressEvm } from '@hyperlane-xyz/utils';

import { GovernanceType } from '../src/governanceTypes.js';
import { getGovernanceTimelocks } from '../config/environments/mainnet3/governance/utils.js';

describe('mainnet3 governance timelocks', () => {
  it('associates the irregular Ethereum timelock with irregular governance', () => {
    const timelocks = getGovernanceTimelocks(GovernanceType.Irregular);
    expect(timelocks).to.deep.equal({
      ethereum: '0xfA842f02439Af6d91d7D44525956F9E5e00e339f',
    });
    expect(isValidAddressEvm(timelocks.ethereum!)).to.equal(true);
  });
});

describe('core controller selection', () => {
  const aw = GovernanceType.AbacusWorks;
  const upgrade = '0xAC98b0cD1B64EA4fe133C6D2EDaf842cE5cF4b01';
  const current = '0x8abE651230Ce65f546eb78C9Ed7fe54e15650224';

  it('keeps existing operations scoped to the original controller unless a purpose is selected', async () => {
    for (const [args, expected] of [
      [[], current],
      [['--purpose', 'coreUpgrade'], upgrade],
    ] as const) {
      const { governanceType, purpose } = await withTimelockPurpose(
        yargs(['--governanceType', aw, ...args]),
      ).parseAsync();
      expect(getGovernanceTimelocks(governanceType, purpose).arbitrum).to.equal(
        expected,
      );
    }
    expect(upgradeTimelocks.arbitrum).to.equal(upgrade);
    expect(
      getGovernanceTimelocks(aw, TimelockPurpose.CoreConfig),
    ).not.to.have.property('arbitrum');
  });

  it('rejects an incomplete explicit selection before acting on any chain', () => {
    expect(() =>
      getGovernanceTimelocks(
        GovernanceType.Regular,
        TimelockPurpose.CoreUpgrade,
        ['arbitrum'],
      ),
    ).to.throw('arbitrum');
    expect(() =>
      getGovernanceTimelocks(aw, TimelockPurpose.CoreUpgrade, [
        'arbitrum',
        'base',
      ]),
    ).to.throw('base');
  });

  it('looks up controllers by destination and address', async () => {
    expect(findCoreTimelock('base', upgrade)).to.equal(undefined);
    expect(findCoreTimelock('arbitrum', upgrade.toLowerCase())).to.include({
      governanceType: aw,
      purpose: TimelockPurpose.CoreUpgrade,
      minimumDelay: 604800,
      openExecutor: false,
      originChain: 'arbitrum',
    });
    for (const address of [upgrade, current]) {
      expect(await determineGovernanceType('arbitrum', address)).to.deep.equal({
        ownerType: Owner.TIMELOCK,
        governanceType: aw,
      });
    }
  });

  it('allows one proposer on two controllers but rejects ambiguous identities', () => {
    const first = coreTimelocks.find((row) => row.address === upgrade);
    const second = {
      ...first,
      purpose: TimelockPurpose.CoreConfig,
      address: '0x1111111111111111111111111111111111111111',
      minimumDelay: 172800,
    };
    expect(parseCoreTimelocks([first, second])).to.have.length(2);
    expect(() =>
      parseCoreTimelocks([first, { ...second, address: upgrade.slice(2) }]),
    ).to.throw();
    expect(() =>
      parseCoreTimelocks([
        first,
        { ...second, address: upgrade.toLowerCase() },
      ]),
    ).to.throw('Duplicate timelock address');
    expect(() =>
      parseCoreTimelocks([
        first,
        { ...second, purpose: TimelockPurpose.CoreUpgrade },
      ]),
    ).to.throw('Duplicate timelock purpose');
    expect(() =>
      parseCoreTimelocks([{ ...second, address: current }]),
    ).to.throw('Duplicate timelock address');
    expect(() =>
      parseCoreTimelocks([{ ...second, proposers: [constants.AddressZero] }]),
    ).to.throw();
  });
});

describe('timelock operations', () => {
  afterEach(() => sinon.restore());

  it('keeps healthy results and identifies failed controllers', async () => {
    const provider = new providers.JsonRpcProvider();
    const mp = MultiProvider.createTestMultiProvider({
      provider,
      signer: Wallet.createRandom().connect(provider),
    });
    const address = '0x1111111111111111111111111111111111111111';
    const id = utils.keccak256(
      utils.defaultAbiCoder.encode(
        ['address', 'uint256', 'bytes', 'bytes32', 'bytes32'],
        [address, 0, '0x', constants.HashZero, constants.HashZero],
      ),
    );
    sinon
      .stub(EvmTimelockReader.prototype, 'getPendingScheduledOperations')
      .resolves({
        [id]: {
          id,
          delay: 1,
          predecessor: constants.HashZero,
          salt: constants.HashZero,
          data: [{ to: address, data: '0x' }],
        },
      });
    sinon
      .stub(EvmTimelockReader.prototype, 'getReadyOperationIds')
      .resolves(new Set());
    sinon
      .stub(EvmTimelockReader.prototype, 'canExecuteOperations')
      .resolves(false);
    sinon.stub(provider, 'call').resolves(constants.HashZero);
    const result = await getPendingTimelockTxs(['test1', 'unknown'], mp, {
      test1: address,
      unknown: address,
    });
    expect(result.transactions.map((tx) => tx.id)).to.deep.equal([id]);
    expect(result.failures).to.have.length(1);
    expect(result.failures[0]).to.include(`unknown at ${address}`);
  });
  it('rechecks all discovered IDs even if the first is inactive, without execution reads', async () => {
    const provider = new providers.JsonRpcProvider();
    const mp = MultiProvider.createTestMultiProvider({
      provider,
      signer: Wallet.createRandom().connect(provider),
    });
    const address = '0x1111111111111111111111111111111111111111';
    const ids = [utils.id('first'), utils.id('second')];
    const scheduled: Awaited<
      ReturnType<EvmTimelockReader['getPendingScheduledOperations']>
    > = {};
    for (const id of ids)
      scheduled[id] = {
        id,
        delay: 1,
        predecessor: constants.HashZero,
        salt: id,
        data: [{ to: address, data: '0x' }],
      };
    sinon
      .stub(EvmTimelockReader.prototype, 'getPendingScheduledOperations')
      .resolves(scheduled);
    const ready = sinon
      .stub(EvmTimelockReader.prototype, 'getReadyOperationIds')
      .resolves(new Set());
    const calls = sinon.stub(provider, 'call').resolves(constants.HashZero);
    await cancelAllTimelockTxs(['test1'], { test1: address }, mp);
    expect(ready.called).to.equal(false);
    expect(
      calls.getCalls().map((c) => String(c.args[0].data).slice(-64)),
    ).to.deep.equal(ids.map((id) => id.slice(2)));
  });
});
