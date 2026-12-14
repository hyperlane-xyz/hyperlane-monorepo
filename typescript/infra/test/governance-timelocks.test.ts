import { expect } from 'chai';
import { constants } from 'ethers';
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
