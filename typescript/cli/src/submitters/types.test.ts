import { expect } from 'chai';

import { TxSubmitterType } from '@hyperlane-xyz/sdk';
import { type Address, assert } from '@hyperlane-xyz/utils';

import { readYamlOrJson } from '../utils/files.js';

import {
  CustomTxSubmitterType,
  ExtendedChainSubmissionStrategySchema,
  type ExtendedSubmissionStrategy,
} from './types.js';

describe('ExtendedChainSubmissionStrategySchema', () => {
  const ORIGIN_CHAIN = 'ethereum';
  const DESTINATION_CHAIN = 'arbitrum';
  const ACCESS_MANAGER: Address = '0x3D079E977d644c914a344Dcb5Ba54dB243Cc4863';
  const REFUND_ADDRESS: Address = '0x00000000000000000000000000000000000000AA';
  const FILEPATH = './access-manager-proposals.json';

  function buildAccessManagerOwnedIcaStrategy(
    refundAddress?: Address,
    caller?: Address,
  ) {
    return {
      [DESTINATION_CHAIN]: {
        submitter: {
          type: TxSubmitterType.INTERCHAIN_ACCOUNT,
          chain: ORIGIN_CHAIN,
          refundAddress,
          internalSubmitter: {
            type: TxSubmitterType.ACCESS_MANAGER,
            accessManagerAddress: ACCESS_MANAGER,
            caller,
            proposerSubmitter: {
              type: CustomTxSubmitterType.FILE,
              filepath: FILEPATH,
            },
          },
        },
      },
    };
  }

  it(`should accept a ${CustomTxSubmitterType.FILE} proposer under an AccessManager owned interchain account`, () => {
    const result = ExtendedChainSubmissionStrategySchema.safeParse(
      buildAccessManagerOwnedIcaStrategy(REFUND_ADDRESS),
    );

    assert(result.success, 'Expected parsing to succeed');
    const { submitter } = result.data[DESTINATION_CHAIN];
    assert(
      submitter.type === TxSubmitterType.INTERCHAIN_ACCOUNT,
      `Expected ${TxSubmitterType.INTERCHAIN_ACCOUNT}`,
    );
    expect(submitter.owner).to.equal(ACCESS_MANAGER);
    expect(submitter.destinationChain).to.equal(DESTINATION_CHAIN);
    const { internalSubmitter } = submitter;
    assert(
      internalSubmitter.type === TxSubmitterType.ACCESS_MANAGER,
      `Expected ${TxSubmitterType.ACCESS_MANAGER}`,
    );
    expect(internalSubmitter.chain).to.equal(ORIGIN_CHAIN);
    expect(internalSubmitter.proposerSubmitter).to.deep.equal({
      type: CustomTxSubmitterType.FILE,
      chain: ORIGIN_CHAIN,
      filepath: FILEPATH,
    });
  });

  it(`should reject a missing refundAddress even with a ${CustomTxSubmitterType.FILE} proposer`, () => {
    const result = ExtendedChainSubmissionStrategySchema.safeParse(
      buildAccessManagerOwnedIcaStrategy(),
    );

    assert(!result.success, 'Expected parsing to fail');
    expect(result.error.issues.map(({ message }) => message)).to.deep.equal([
      `Interchain account refundAddress must be set to an address other than the AccessManager for ${DESTINATION_CHAIN}`,
    ]);
  });

  it(`should not compare the AccessManager caller with a ${CustomTxSubmitterType.FILE} proposer`, () => {
    const result = ExtendedChainSubmissionStrategySchema.safeParse(
      buildAccessManagerOwnedIcaStrategy(REFUND_ADDRESS, REFUND_ADDRESS),
    );

    expect(result.success).to.be.true;
  });

  describe(TxSubmitterType.ROUTING_SENDER, () => {
    const CHAIN = 'ethereum';
    const OWNER_A: Address = '0x00000000000000000000000000000000000000Aa';
    const OWNER_B: Address = '0x00000000000000000000000000000000000000Bb';

    const routingSubmitter = {
      type: TxSubmitterType.ROUTING_SENDER,
      submitters: {
        [OWNER_A]: {
          type: CustomTxSubmitterType.FILE,
          filepath: './owner-a.yaml',
        },
        [OWNER_B]: { type: TxSubmitterType.JSON_RPC },
      },
      fallbackSubmitter: {
        type: CustomTxSubmitterType.FILE,
        filepath: './fallback.yaml',
      },
    };

    it(`should accept ${CustomTxSubmitterType.FILE} children and fallback, defaulting their chain`, () => {
      const result = ExtendedChainSubmissionStrategySchema.safeParse({
        [CHAIN]: { submitter: routingSubmitter },
      });

      assert(result.success, 'Expected parsing to succeed');
      expect(result.data[CHAIN].submitter).to.deep.equal({
        type: TxSubmitterType.ROUTING_SENDER,
        chain: CHAIN,
        submitters: {
          [OWNER_A]: {
            type: CustomTxSubmitterType.FILE,
            chain: CHAIN,
            filepath: './owner-a.yaml',
          },
          [OWNER_B]: { type: TxSubmitterType.JSON_RPC, chain: CHAIN },
        },
        fallbackSubmitter: {
          type: CustomTxSubmitterType.FILE,
          chain: CHAIN,
          filepath: './fallback.yaml',
        },
      });
    });

    const NESTED_ROUTING_SENDER_MESSAGE =
      'routingSender submitter must be the top-level submitter';

    const ownerSafeMismatchIca = {
      type: TxSubmitterType.INTERCHAIN_ACCOUNT,
      chain: 'arbitrum',
      owner: OWNER_B,
      internalSubmitter: {
        type: TxSubmitterType.GNOSIS_SAFE,
        safeAddress: OWNER_A,
      },
    };

    interface FeeSubmitterCase {
      name: string;
      feeSubmitter: unknown;
      expectedIssues: Array<{ message: string; path: PropertyKey[] }>;
    }

    const feeSubmitterCases: FeeSubmitterCase[] = [
      {
        name: `a ${CustomTxSubmitterType.FILE} feeSubmitter`,
        feeSubmitter: {
          type: CustomTxSubmitterType.FILE,
          filepath: './fee.yaml',
        },
        expectedIssues: [],
      },
      {
        name: `a ${TxSubmitterType.ROUTING_SENDER} feeSubmitter`,
        feeSubmitter: routingSubmitter,
        expectedIssues: [],
      },
      {
        name: `a ${TxSubmitterType.ROUTING_SENDER} feeSubmitter with a nested ${TxSubmitterType.ROUTING_SENDER} child`,
        feeSubmitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          submitters: { [OWNER_A]: routingSubmitter },
          fallbackSubmitter: { type: TxSubmitterType.JSON_RPC },
        },
        expectedIssues: [
          {
            message: NESTED_ROUTING_SENDER_MESSAGE,
            path: [CHAIN, 'feeSubmitter', 'submitters', OWNER_A, 'type'],
          },
        ],
      },
      {
        // Only a routingSender feeSubmitter is refined.
        name: `an ${TxSubmitterType.INTERCHAIN_ACCOUNT} feeSubmitter whose owner is not its Safe`,
        feeSubmitter: ownerSafeMismatchIca,
        expectedIssues: [],
      },
      {
        name: `a ${TxSubmitterType.ROUTING_SENDER} feeSubmitter with an ${TxSubmitterType.INTERCHAIN_ACCOUNT} child whose owner is not its Safe`,
        feeSubmitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          submitters: { [OWNER_B]: ownerSafeMismatchIca },
          fallbackSubmitter: { type: TxSubmitterType.JSON_RPC },
        },
        expectedIssues: [
          {
            message: `Interchain account owner address and multisig address must match for ${CHAIN}`,
            path: [],
          },
        ],
      },
    ];

    for (const { name, feeSubmitter, expectedIssues } of feeSubmitterCases) {
      it(`should ${expectedIssues.length > 0 ? 'reject' : 'accept'} ${name} next to a ${TxSubmitterType.ROUTING_SENDER} submitter`, () => {
        const result = ExtendedChainSubmissionStrategySchema.safeParse({
          [CHAIN]: { submitter: routingSubmitter, feeSubmitter },
        });
        const issues = result.success
          ? []
          : result.error.issues.map(({ message, path }) => ({ message, path }));
        expect(issues).to.deep.equal(expectedIssues);
      });
    }

    interface NestedFeeSubmitterCase {
      name: string;
      feeSubmitter: unknown;
      /** The slot of the feeSubmitter holding the routingSender. */
      slot: string;
    }

    const nestedFeeSubmitterCases: NestedFeeSubmitterCase[] = [
      {
        name: `the internal submitter of an ${TxSubmitterType.INTERCHAIN_ACCOUNT} feeSubmitter`,
        feeSubmitter: {
          type: TxSubmitterType.INTERCHAIN_ACCOUNT,
          chain: 'arbitrum',
          owner: OWNER_B,
          internalSubmitter: routingSubmitter,
        },
        slot: 'internalSubmitter',
      },
      {
        name: `the proposer of a ${TxSubmitterType.TIMELOCK_CONTROLLER} feeSubmitter`,
        feeSubmitter: {
          type: TxSubmitterType.TIMELOCK_CONTROLLER,
          timelockAddress: OWNER_B,
          proposerSubmitter: routingSubmitter,
        },
        slot: 'proposerSubmitter',
      },
      {
        name: `the proposer of an ${TxSubmitterType.ACCESS_MANAGER} feeSubmitter`,
        feeSubmitter: {
          type: TxSubmitterType.ACCESS_MANAGER,
          accessManagerAddress: OWNER_B,
          proposerSubmitter: routingSubmitter,
        },
        slot: 'proposerSubmitter',
      },
    ];

    for (const { name, feeSubmitter, slot } of nestedFeeSubmitterCases) {
      it(`should reject a ${TxSubmitterType.ROUTING_SENDER} as ${name}`, () => {
        const result = ExtendedChainSubmissionStrategySchema.safeParse({
          [CHAIN]: {
            submitter: { type: TxSubmitterType.JSON_RPC },
            feeSubmitter,
          },
        });

        assert(!result.success, 'Expected parsing to fail');
        expect(
          result.error.issues.map(({ message, path }) => ({ message, path })),
        ).to.deep.equal([
          {
            message: NESTED_ROUTING_SENDER_MESSAGE,
            path: [CHAIN, 'feeSubmitter', slot, 'type'],
          },
        ]);
      });
    }

    it(`should accept a ${CustomTxSubmitterType.FILE} submitter top-level and nested`, () => {
      const fileSubmitter = {
        type: CustomTxSubmitterType.FILE,
        chain: CHAIN,
        filepath: './txs.yaml',
      };
      const result = ExtendedChainSubmissionStrategySchema.safeParse({
        [CHAIN]: {
          submitter: fileSubmitter,
          feeSubmitter: {
            type: TxSubmitterType.TIMELOCK_CONTROLLER,
            chain: CHAIN,
            timelockAddress: OWNER_B,
            proposerSubmitter: fileSubmitter,
          },
        },
      });

      assert(result.success, 'Expected parsing to succeed');
      expect(result.data[CHAIN]).to.deep.equal({
        submitter: fileSubmitter,
        feeSubmitter: {
          type: TxSubmitterType.TIMELOCK_CONTROLLER,
          chain: CHAIN,
          timelockAddress: OWNER_B,
          proposerSubmitter: fileSubmitter,
        },
      });
    });

    it(`should not type a ${TxSubmitterType.ROUTING_SENDER} nested in another submitter`, () => {
      const strategy: ExtendedSubmissionStrategy = {
        submitter: {
          type: TxSubmitterType.ROUTING_SENDER,
          chain: CHAIN,
          submitters: {},
          fallbackSubmitter: {
            // @ts-expect-error a routingSender is only accepted top-level
            type: TxSubmitterType.ROUTING_SENDER,
            chain: CHAIN,
            submitters: {},
            fallbackSubmitter: {
              type: CustomTxSubmitterType.FILE,
              chain: CHAIN,
              filepath: './txs.yaml',
            },
          },
        },
      };

      expect(
        ExtendedChainSubmissionStrategySchema.safeParse({ [CHAIN]: strategy })
          .success,
      ).to.equal(false);
    });

    it(`should default the chain of the children of a ${TxSubmitterType.ROUTING_SENDER} feeSubmitter`, () => {
      const result = ExtendedChainSubmissionStrategySchema.safeParse({
        [CHAIN]: {
          submitter: { type: TxSubmitterType.JSON_RPC },
          feeSubmitter: routingSubmitter,
        },
      });

      assert(result.success, 'Expected parsing to succeed');
      const { feeSubmitter } = result.data[CHAIN];
      assert(
        feeSubmitter?.type === TxSubmitterType.ROUTING_SENDER,
        `Expected a ${TxSubmitterType.ROUTING_SENDER} feeSubmitter`,
      );
      expect(feeSubmitter.submitters[OWNER_A].chain).to.equal(CHAIN);
      expect(feeSubmitter.fallbackSubmitter.chain).to.equal(CHAIN);
    });
  });

  it('should reject unknown keys in a chain strategy', () => {
    const result = ExtendedChainSubmissionStrategySchema.safeParse({
      [ORIGIN_CHAIN]: {
        submitter: { type: TxSubmitterType.JSON_RPC },
        unknownKey: true,
      },
    });

    assert(!result.success, 'Expected parsing to fail');
    expect(
      result.error.issues.map(({ message, path }) => ({ message, path })),
    ).to.deep.equal([
      { message: 'Unrecognized key: "unknownKey"', path: [ORIGIN_CHAIN] },
    ]);
  });

  it('should treat a null feeSubmitter as unset', () => {
    const result = ExtendedChainSubmissionStrategySchema.safeParse({
      [ORIGIN_CHAIN]: {
        submitter: { type: CustomTxSubmitterType.FILE, filepath: FILEPATH },
        feeSubmitter: null,
      },
    });

    assert(result.success, 'Expected parsing to succeed');
    expect(result.data[ORIGIN_CHAIN]).to.deep.equal({
      submitter: {
        type: CustomTxSubmitterType.FILE,
        chain: ORIGIN_CHAIN,
        filepath: FILEPATH,
      },
    });
  });

  it('should not treat a null submitter as unset', () => {
    const result = ExtendedChainSubmissionStrategySchema.safeParse({
      [ORIGIN_CHAIN]: {
        submitter: null,
        feeSubmitter: { type: TxSubmitterType.JSON_RPC },
      },
    });

    assert(!result.success, 'Expected parsing to fail');
    expect(
      result.error.issues.map(({ message, path }) => ({ message, path })),
    ).to.deep.equal([
      {
        message: 'Invalid input: expected object, received null',
        path: [ORIGIN_CHAIN, 'submitter'],
      },
    ]);
  });

  for (const examplePath of [
    './examples/submit/strategy/json-rpc-access-manager-strategy.yaml',
    './examples/submit/strategy/ica-access-manager-strategy.yaml',
    './examples/submit/strategy/routing-sender-strategy.yaml',
  ]) {
    it(`should parse the ${examplePath} example`, () => {
      const result = ExtendedChainSubmissionStrategySchema.safeParse(
        readYamlOrJson(examplePath),
      );
      expect(result.success).to.be.true;
    });
  }
});
