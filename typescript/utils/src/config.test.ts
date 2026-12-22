import { expect } from 'chai';

import { canonicalConfigKey, normalizeConfig } from './config.js';
import { deepEquals } from './objects.js';

const OWNER_A = '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa';
const OWNER_B = '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB';
const MODULE_ADDRESS = '0x1111111111111111111111111111111111111111';
const OTHER_MODULE_ADDRESS = '0x2222222222222222222222222222222222222222';

interface PausableMember {
  type: 'pausableIsm';
  owner: string;
  paused: boolean;
  address?: string;
}

interface RateLimitedMember {
  type: 'rateLimitedIsm';
  owner: string;
  maxCapacity: string;
  duration: bigint;
}

function pausable(owner: string, address?: string): PausableMember {
  return address === undefined
    ? { type: 'pausableIsm', owner, paused: false }
    : { type: 'pausableIsm', owner, paused: false, address };
}

function rateLimited(owner: string, duration: bigint): RateLimitedMember {
  return {
    type: 'rateLimitedIsm',
    owner,
    maxCapacity: (duration * 100n).toString(),
    duration,
  };
}

describe('config utilities', () => {
  describe(normalizeConfig.name, () => {
    interface OrderCase {
      name: string;
      a: unknown;
      b: unknown;
    }

    const orderCases: OrderCase[] = [
      {
        name: 'orders same-type aggregation modules independently of input order',
        a: {
          type: 'staticAggregationIsm',
          threshold: 3,
          modules: [
            { type: 'defaultIsm' },
            pausable(OWNER_A),
            pausable(OWNER_B),
          ],
        },
        b: {
          type: 'staticAggregationIsm',
          threshold: 3,
          modules: [
            pausable(OWNER_B),
            { type: 'defaultIsm' },
            pausable(OWNER_A),
          ],
        },
      },
      {
        name: 'orders same-type aggregation hooks independently of input order',
        a: {
          type: 'aggregationHook',
          hooks: [
            { type: 'pausableHook', owner: OWNER_A, paused: false },
            { type: 'pausableHook', owner: OWNER_B, paused: false },
          ],
        },
        b: {
          type: 'aggregationHook',
          hooks: [
            { type: 'pausableHook', owner: OWNER_B, paused: false },
            { type: 'pausableHook', owner: OWNER_A, paused: false },
          ],
        },
      },
      {
        name: 'orders nested aggregations with same-type members deterministically',
        a: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [
            {
              type: 'staticAggregationIsm',
              threshold: 2,
              modules: [pausable(OWNER_A), pausable(OWNER_B)],
            },
            {
              type: 'staticAggregationIsm',
              threshold: 1,
              modules: [pausable(OWNER_B), pausable(OWNER_A)],
            },
          ],
        },
        b: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [
            {
              type: 'staticAggregationIsm',
              threshold: 1,
              modules: [pausable(OWNER_A), pausable(OWNER_B)],
            },
            {
              type: 'staticAggregationIsm',
              threshold: 2,
              modules: [pausable(OWNER_B), pausable(OWNER_A)],
            },
          ],
        },
      },
      {
        name: 'orders members whose keys are inserted in different orders identically',
        a: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [
            { type: 'pausableIsm', owner: OWNER_A, paused: false },
            { paused: false, owner: OWNER_B, type: 'pausableIsm' },
          ],
        },
        b: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [
            { owner: OWNER_B, type: 'pausableIsm', paused: false },
            { paused: false, type: 'pausableIsm', owner: OWNER_A },
          ],
        },
      },
      {
        name: 'orders members that differ only in a bigint field',
        a: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [rateLimited(OWNER_A, 3600n), rateLimited(OWNER_A, 86400n)],
        },
        b: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [rateLimited(OWNER_A, 86400n), rateLimited(OWNER_A, 3600n)],
        },
      },
      {
        name: 'orders members that differ only in their address',
        a: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [
            pausable(OWNER_A, MODULE_ADDRESS),
            pausable(OWNER_B, OTHER_MODULE_ADDRESS),
          ],
        },
        b: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [pausable(OWNER_B), pausable(OWNER_A)],
        },
      },
      {
        name: 'orders bare address members by value',
        a: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [OTHER_MODULE_ADDRESS, MODULE_ADDRESS],
        },
        b: {
          type: 'staticAggregationIsm',
          threshold: 2,
          modules: [MODULE_ADDRESS, OTHER_MODULE_ADDRESS],
        },
      },
      {
        name: 'sorts blacklistedIds',
        a: { type: 'blacklistIsm', blacklistedIds: ['0x02', '0x01'] },
        b: { type: 'blacklistIsm', blacklistedIds: ['0x01', '0x02'] },
      },
    ];

    for (const c of orderCases) {
      it(c.name, () => {
        expect(normalizeConfig(c.a)).to.deep.equal(normalizeConfig(c.b));
      });
    }

    it('keeps members that differ in content distinct', () => {
      const a = {
        type: 'staticAggregationIsm',
        threshold: 2,
        modules: [pausable(OWNER_A), pausable(OWNER_B)],
      };
      const b = {
        type: 'staticAggregationIsm',
        threshold: 2,
        modules: [pausable(OWNER_A), pausable(OWNER_A)],
      };
      expect(normalizeConfig(a)).to.not.deep.equal(normalizeConfig(b));
    });

    it('orders same-type members by their content after their type', () => {
      expect(
        normalizeConfig({
          type: 'staticAggregationIsm',
          threshold: 4,
          modules: [
            rateLimited(OWNER_A, 86400n),
            pausable(OWNER_B),
            MODULE_ADDRESS,
            { type: 'defaultIsm' },
            pausable(OWNER_A),
          ],
        }),
      ).to.deep.equal({
        type: 'staticAggregationIsm',
        threshold: 4,
        modules: [
          '0x1111111111111111111111111111111111111111',
          { type: 'defaultIsm' },
          {
            type: 'pausableIsm',
            owner: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            paused: false,
          },
          {
            type: 'pausableIsm',
            owner: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            paused: false,
          },
          {
            type: 'rateLimitedIsm',
            owner: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            maxCapacity: '8640000',
            duration: 86400n,
          },
        ],
      });
    });

    it('strips address and ownerOverrides and lowercases strings except type', () => {
      expect(
        normalizeConfig({
          type: 'pausableIsm',
          address: MODULE_ADDRESS,
          owner: OWNER_A,
          ownerOverrides: { proxyAdmin: OWNER_B },
          paused: false,
        }),
      ).to.deep.equal({
        type: 'pausableIsm',
        owner: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        paused: false,
      });
    });
  });

  describe(canonicalConfigKey.name, () => {
    interface KeyCase {
      name: string;
      a: unknown;
      b: unknown;
    }

    const sameKeyCases: KeyCase[] = [
      {
        name: 'ignores the insertion order of object keys',
        a: { a: 1, b: { c: 'x', d: 2n } },
        b: { b: { d: 2n, c: 'x' }, a: 1 },
      },
      { name: 'treats 0 and -0 alike', a: { n: 0 }, b: { n: -0 } },
    ];

    for (const c of sameKeyCases) {
      it(`gives deep-equal values the same key: ${c.name}`, () => {
        expect(deepEquals(c.a, c.b)).to.be.true;
        expect(canonicalConfigKey(c.a)).to.equal(canonicalConfigKey(c.b));
      });
    }

    const distinctKeyCases: KeyCase[] = [
      { name: 'a number and a bigint', a: { n: 1 }, b: { n: 1n } },
      { name: 'a number and a string', a: { n: 1 }, b: { n: '1' } },
      { name: 'a bigint and a string', a: { n: 1n }, b: { n: '1' } },
      {
        name: 'an undefined-valued key and a missing key',
        a: { owner: undefined },
        b: {},
      },
      { name: 'null and undefined', a: { v: null }, b: { v: undefined } },
      { name: 'an array and an object', a: { v: [] }, b: { v: {} } },
    ];

    for (const c of distinctKeyCases) {
      it(`gives values that are not deep-equal distinct keys: ${c.name}`, () => {
        expect(deepEquals(c.a, c.b)).to.be.false;
        expect(canonicalConfigKey(c.a)).to.not.equal(canonicalConfigKey(c.b));
      });
    }

    it('serializes bigints without throwing', () => {
      expect(canonicalConfigKey({ duration: 86400n })).to.equal(
        '{"duration":b:86400}',
      );
    });
  });
});
