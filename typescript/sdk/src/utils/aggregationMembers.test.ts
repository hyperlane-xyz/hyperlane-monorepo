import { expect } from 'chai';

import { deepEquals } from '@hyperlane-xyz/utils';

import {
  type AggregationMemberPair,
  type DeployedAggregationMember,
  type TargetAggregationMember,
  pairAggregationMembers,
} from './aggregationMembers.js';

interface MemberConfig {
  type: string;
  owner: string;
}

const ADDRESS_1 = '0x1111111111111111111111111111111111111111';
const ADDRESS_2 = '0x2222222222222222222222222222222222222222';
const ADDRESS_3 = '0x3333333333333333333333333333333333333333';

const PAUSABLE_A: MemberConfig = { type: 'pausableIsm', owner: 'a' };
const PAUSABLE_B: MemberConfig = { type: 'pausableIsm', owner: 'b' };
const PAUSABLE_C: MemberConfig = { type: 'pausableIsm', owner: 'c' };
const PAUSABLE_D: MemberConfig = { type: 'pausableIsm', owner: 'd' };
const RATE_LIMITED_A: MemberConfig = { type: 'rateLimitedIsm', owner: 'a' };
const RATE_LIMITED_B: MemberConfig = { type: 'rateLimitedIsm', owner: 'b' };
const DEFAULT: MemberConfig = { type: 'defaultIsm', owner: '' };

function target(
  config: MemberConfig,
  name: string,
): TargetAggregationMember<MemberConfig, string> {
  return { config, target: name };
}

interface Case {
  name: string;
  current: DeployedAggregationMember<MemberConfig>[];
  targets: TargetAggregationMember<MemberConfig, string>[];
  expected: AggregationMemberPair<string>[] | null;
}

const cases: Case[] = [
  {
    name: 'pairs equal members regardless of order',
    current: [
      { address: ADDRESS_1, config: PAUSABLE_A },
      { address: ADDRESS_2, config: PAUSABLE_B },
      { address: ADDRESS_3, config: DEFAULT },
    ],
    targets: [
      target(DEFAULT, 'default'),
      target(PAUSABLE_B, 'b'),
      target(PAUSABLE_A, 'a'),
    ],
    expected: [
      { address: ADDRESS_1, targetConfig: 'a' },
      { address: ADDRESS_2, targetConfig: 'b' },
      { address: ADDRESS_3, targetConfig: 'default' },
    ],
  },
  {
    name: 'pairs the single leftover of a key when its config changed',
    current: [
      { address: ADDRESS_1, config: PAUSABLE_A },
      { address: ADDRESS_2, config: PAUSABLE_B },
      { address: ADDRESS_3, config: RATE_LIMITED_A },
    ],
    targets: [
      target(RATE_LIMITED_A, 'rate limited'),
      target(PAUSABLE_C, 'c'),
      target(PAUSABLE_A, 'a'),
    ],
    expected: [
      { address: ADDRESS_1, targetConfig: 'a' },
      { address: ADDRESS_2, targetConfig: 'c' },
      { address: ADDRESS_3, targetConfig: 'rate limited' },
    ],
  },
  {
    name: 'pairs single leftovers of several keys',
    current: [
      { address: ADDRESS_1, config: PAUSABLE_A },
      { address: ADDRESS_2, config: RATE_LIMITED_A },
    ],
    targets: [target(RATE_LIMITED_B, 'rate limited'), target(PAUSABLE_C, 'c')],
    expected: [
      { address: ADDRESS_1, targetConfig: 'c' },
      { address: ADDRESS_2, targetConfig: 'rate limited' },
    ],
  },
  {
    name: 'returns null when two leftovers share a key',
    current: [
      { address: ADDRESS_1, config: PAUSABLE_A },
      { address: ADDRESS_2, config: PAUSABLE_B },
      { address: ADDRESS_3, config: DEFAULT },
    ],
    targets: [
      target(PAUSABLE_C, 'c'),
      target(PAUSABLE_D, 'd'),
      target(DEFAULT, 'default'),
    ],
    expected: null,
  },
  {
    name: 'returns null when a leftover key has no counterpart',
    current: [
      { address: ADDRESS_1, config: PAUSABLE_A },
      { address: ADDRESS_2, config: PAUSABLE_B },
    ],
    targets: [target(PAUSABLE_A, 'a'), target(RATE_LIMITED_B, 'b')],
    expected: null,
  },
  {
    name: 'returns null when member counts differ',
    current: [
      { address: ADDRESS_1, config: PAUSABLE_A },
      { address: ADDRESS_2, config: PAUSABLE_B },
    ],
    targets: [target(PAUSABLE_A, 'a')],
    expected: null,
  },
  {
    name: 'pairs identical duplicate members one to one',
    current: [
      { address: ADDRESS_1, config: PAUSABLE_A },
      { address: ADDRESS_2, config: PAUSABLE_A },
    ],
    targets: [target(PAUSABLE_A, 'first'), target(PAUSABLE_A, 'second')],
    expected: [
      { address: ADDRESS_1, targetConfig: 'first' },
      { address: ADDRESS_2, targetConfig: 'second' },
    ],
  },
  {
    name: 'returns null for three same-type members when two of them changed',
    current: [
      { address: ADDRESS_1, config: PAUSABLE_A },
      { address: ADDRESS_2, config: PAUSABLE_B },
      { address: ADDRESS_3, config: PAUSABLE_C },
    ],
    targets: [
      target(PAUSABLE_A, 'a'),
      target(PAUSABLE_D, 'd'),
      target({ type: 'pausableIsm', owner: 'e' }, 'e'),
    ],
    expected: null,
  },
  {
    name: 'pairs three same-type members when one changed',
    current: [
      { address: ADDRESS_1, config: PAUSABLE_A },
      { address: ADDRESS_2, config: PAUSABLE_B },
      { address: ADDRESS_3, config: PAUSABLE_C },
    ],
    targets: [
      target(PAUSABLE_C, 'c'),
      target(PAUSABLE_D, 'd'),
      target(PAUSABLE_A, 'a'),
    ],
    expected: [
      { address: ADDRESS_1, targetConfig: 'a' },
      { address: ADDRESS_2, targetConfig: 'd' },
      { address: ADDRESS_3, targetConfig: 'c' },
    ],
  },
  {
    name: 'pairs an empty aggregation with an empty target',
    current: [],
    targets: [],
    expected: [],
  },
];

describe(pairAggregationMembers.name, () => {
  for (const c of cases) {
    it(c.name, () => {
      expect(
        pairAggregationMembers({
          current: c.current,
          targets: c.targets,
          keyOf: ({ type }) => type,
          equals: deepEquals,
        }),
      ).to.deep.equal(c.expected);
    });
  }
});
