import { expect } from 'chai';
import { z } from 'zod';

import { Address, assert } from '@hyperlane-xyz/utils';

import { ChainName } from '../../../../types.js';
import { TxSubmitterType } from '../TxSubmitterTypes.js';
import { buildSubmitterMetadataSchemas } from '../ethersV5/types.js';
import { SubmitterMetadata, SubmitterMetadataSchema } from '../types.js';

import {
  ChainSubmissionStrategy,
  ChainSubmissionStrategySchema,
  SubmissionStrategy,
  SubmissionStrategySchema,
  buildChainSubmissionStrategySchemas,
} from './types.js';

describe('ChainSubmissionStrategySchema', () => {
  const CHAIN_MOCK: ChainName = 'ethereum';
  const DESTINATION_CHAIN_MOCK: ChainName = 'arbitrum';
  const VERSION_MOCK: string = '1.0.0';
  const ADDRESS_MOCK: Address = '0x1234567890123456789012345678901234567890';
  const OWNER_ADDRESS_MOCK: Address =
    '0x9876543210987654321098765432109876543210';

  describe('SubmissionStrategySchema', () => {
    it('should fail parsing invalid submission strategy', () => {
      const invalidStrategy = {
        submitter: {
          type: 'invalid',
        },
      };

      const result = SubmissionStrategySchema.safeParse(invalidStrategy);
      expect(result.success).to.be.false;
    });
  });

  const testCases: ReadonlyArray<SubmissionStrategy> = [
    {
      submitter: {
        type: TxSubmitterType.JSON_RPC,
        chain: CHAIN_MOCK,
        userAddress: ADDRESS_MOCK,
      },
    },
    {
      submitter: {
        type: TxSubmitterType.IMPERSONATED_ACCOUNT,
        chain: CHAIN_MOCK,
        userAddress: ADDRESS_MOCK,
      },
    },
    {
      submitter: {
        type: TxSubmitterType.GNOSIS_SAFE,
        chain: CHAIN_MOCK,
        safeAddress: ADDRESS_MOCK,
      },
    },
    {
      submitter: {
        type: TxSubmitterType.GNOSIS_TX_BUILDER,
        chain: CHAIN_MOCK,
        version: VERSION_MOCK,
        safeAddress: ADDRESS_MOCK,
      },
    },
    {
      submitter: {
        type: TxSubmitterType.INTERCHAIN_ACCOUNT,
        chain: CHAIN_MOCK,
        owner: OWNER_ADDRESS_MOCK,
        destinationChain: DESTINATION_CHAIN_MOCK,
        internalSubmitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_MOCK,
          userAddress: ADDRESS_MOCK,
        },
      },
    },
    {
      submitter: {
        type: TxSubmitterType.TIMELOCK_CONTROLLER,
        chain: CHAIN_MOCK,
        timelockAddress: OWNER_ADDRESS_MOCK,
        proposerSubmitter: {
          type: TxSubmitterType.GNOSIS_TX_BUILDER,
          safeAddress: ADDRESS_MOCK,
          chain: CHAIN_MOCK,
          // Should not fail as it has a default value
          version: undefined as any,
        },
      },
    },
    {
      submitter: {
        type: TxSubmitterType.TIMELOCK_CONTROLLER,
        chain: CHAIN_MOCK,
        timelockAddress: OWNER_ADDRESS_MOCK,
        // It should be transformed to a bigint and not fail parsing
        delay: '10' as any,
        proposerSubmitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_MOCK,
        },
      },
    },
    {
      submitter: {
        type: TxSubmitterType.TIMELOCK_CONTROLLER,
        chain: CHAIN_MOCK,
        timelockAddress: OWNER_ADDRESS_MOCK,
        // It should be transformed to a bigint and not fail parsing
        delay: 10 as any,
        proposerSubmitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_MOCK,
        },
      },
    },
  ];

  for (const testCase of testCases) {
    describe(testCase.submitter.type, () => {
      it(`should parse valid ${testCase.submitter.type} submission strategy`, () => {
        const result = SubmissionStrategySchema.safeParse(testCase);
        expect(result.success).to.be.true;
      });

      it(`should parse valid chain submission strategy with ${testCase.submitter.type}`, () => {
        const validChainStrategy: ChainSubmissionStrategy = {
          [CHAIN_MOCK]: testCase,
        };

        const result =
          ChainSubmissionStrategySchema.safeParse(validChainStrategy);
        expect(result.success).to.be.true;
        if (result.success) {
          expect(result.data[CHAIN_MOCK].submitter.type).to.equal(
            testCase.submitter.type,
          );
        }
      });
    });
  }

  describe(TxSubmitterType.INTERCHAIN_ACCOUNT, () => {
    it(`should set the internalSubmitter to ${TxSubmitterType.JSON_RPC} if no internalSubmitter is set`, () => {
      const emptyStrategy = {
        [DESTINATION_CHAIN_MOCK]: {
          submitter: {
            type: TxSubmitterType.INTERCHAIN_ACCOUNT,
            chain: CHAIN_MOCK,
            owner: OWNER_ADDRESS_MOCK,
          },
        },
      };

      const result = ChainSubmissionStrategySchema.safeParse(emptyStrategy);
      expect(result.success).to.be.true;
      assert(result.success, 'Expected valid chain submission strategy');

      const { data } = result;
      expect(data[DESTINATION_CHAIN_MOCK].submitter.type).to.equal(
        TxSubmitterType.INTERCHAIN_ACCOUNT,
      );
      assert(
        data[DESTINATION_CHAIN_MOCK].submitter.type ===
          TxSubmitterType.INTERCHAIN_ACCOUNT,
        `Expected ${TxSubmitterType.INTERCHAIN_ACCOUNT}`,
      );
      expect(data[DESTINATION_CHAIN_MOCK].submitter.chain).to.equal(CHAIN_MOCK);
      expect(data[DESTINATION_CHAIN_MOCK].submitter.owner).to.equal(
        OWNER_ADDRESS_MOCK,
      );
      expect(
        data[DESTINATION_CHAIN_MOCK].submitter.internalSubmitter.type,
      ).to.equal(TxSubmitterType.JSON_RPC);
      expect(
        data[DESTINATION_CHAIN_MOCK].submitter.internalSubmitter.chain,
      ).to.equal(CHAIN_MOCK);
    });

    const unsetOwnerTestCases = testCases.filter(
      (config) =>
        config.submitter.type !== TxSubmitterType.INTERCHAIN_ACCOUNT &&
        config.submitter.type !== TxSubmitterType.GNOSIS_SAFE &&
        config.submitter.type !== TxSubmitterType.GNOSIS_TX_BUILDER,
    );

    for (const testCase of unsetOwnerTestCases) {
      it(`should fail if the internalSubmitter is not a multisig and the owner is not set (${testCase.submitter.type})`, () => {
        const emptyStrategy = {
          [DESTINATION_CHAIN_MOCK]: {
            submitter: {
              type: TxSubmitterType.INTERCHAIN_ACCOUNT,
              chain: CHAIN_MOCK,
              internalSubmitter: testCase,
            },
          },
        };

        const result = ChainSubmissionStrategySchema.safeParse(emptyStrategy);
        expect(result.success).to.be.false;
      });
    }

    it('should preprocess interchain account strategy and set destinationChain from key', () => {
      const inputStrategy = {
        [DESTINATION_CHAIN_MOCK]: {
          submitter: {
            type: TxSubmitterType.INTERCHAIN_ACCOUNT,
            chain: CHAIN_MOCK,
            owner: OWNER_ADDRESS_MOCK,
            internalSubmitter: {
              type: TxSubmitterType.JSON_RPC,
              userAddress: ADDRESS_MOCK,
            },
          },
        },
      };

      const result = ChainSubmissionStrategySchema.safeParse(inputStrategy);
      expect(result.success).to.be.true;
      if (result.success) {
        const icaSubmitter = result.data[DESTINATION_CHAIN_MOCK].submitter;
        if (icaSubmitter.type === TxSubmitterType.INTERCHAIN_ACCOUNT) {
          expect(icaSubmitter.destinationChain).to.equal(
            DESTINATION_CHAIN_MOCK,
          );
          expect(icaSubmitter.internalSubmitter.chain).to.equal(CHAIN_MOCK);
        }
      }
    });

    describe('with multisig internal submitter', () => {
      const testCases = [
        {
          type: TxSubmitterType.GNOSIS_SAFE,
          safeAddress: ADDRESS_MOCK,
        },
        {
          type: TxSubmitterType.GNOSIS_TX_BUILDER,
          safeAddress: ADDRESS_MOCK,
          version: VERSION_MOCK,
        },
      ];

      for (const testCase of testCases) {
        it(`should set the owner field from the multisig address (${testCase.type})`, () => {
          const inputStrategy = {
            [DESTINATION_CHAIN_MOCK]: {
              submitter: {
                type: TxSubmitterType.INTERCHAIN_ACCOUNT,
                chain: CHAIN_MOCK,
                destinationChain: DESTINATION_CHAIN_MOCK,
                internalSubmitter: testCase,
              },
            },
          };

          const result = ChainSubmissionStrategySchema.safeParse(inputStrategy);

          expect(result.success).to.be.true;
          assert(result.success, 'Expected parsing to be successful');

          const icaSubmitter = result.data[DESTINATION_CHAIN_MOCK].submitter;
          expect(icaSubmitter.type).to.equal(
            TxSubmitterType.INTERCHAIN_ACCOUNT,
          );
          assert(
            icaSubmitter.type === TxSubmitterType.INTERCHAIN_ACCOUNT,
            `Expected type to be ${TxSubmitterType.INTERCHAIN_ACCOUNT}`,
          );

          expect(icaSubmitter.chain).to.equal(CHAIN_MOCK);
          expect(icaSubmitter.destinationChain).to.equal(
            DESTINATION_CHAIN_MOCK,
          );
          expect(icaSubmitter.owner).to.equal(ADDRESS_MOCK);
          expect(icaSubmitter.internalSubmitter.type).to.equal(testCase.type);

          assert(
            icaSubmitter.internalSubmitter.type ===
              TxSubmitterType.GNOSIS_SAFE ||
              icaSubmitter.internalSubmitter.type ===
                TxSubmitterType.GNOSIS_TX_BUILDER,
            'Expected internal submitter to be a multisig type',
          );
          expect(icaSubmitter.internalSubmitter.safeAddress).to.equal(
            ADDRESS_MOCK,
          );
        });

        it(`should fail validation when interchain account owner and multisig address do not match (${testCase.type})`, () => {
          const invalidStrategy = {
            [DESTINATION_CHAIN_MOCK]: {
              submitter: {
                type: TxSubmitterType.INTERCHAIN_ACCOUNT,
                chain: CHAIN_MOCK,
                owner: OWNER_ADDRESS_MOCK, // Different from safeAddress
                destinationChain: DESTINATION_CHAIN_MOCK,
                internalSubmitter: testCase,
              },
            },
          };

          const result =
            ChainSubmissionStrategySchema.safeParse(invalidStrategy);
          expect(result.success).to.be.false;
          if (!result.success) {
            expect(result.error.issues[0].message).to.include(
              'Interchain account owner address and multisig address must match',
            );
          }
        });

        it(`should pass validation when interchain account owner and multisig address match (${testCase.type})`, () => {
          const validStrategy = {
            [DESTINATION_CHAIN_MOCK]: {
              submitter: {
                type: TxSubmitterType.INTERCHAIN_ACCOUNT,
                chain: CHAIN_MOCK,
                owner: ADDRESS_MOCK, // Same as safeAddress
                destinationChain: DESTINATION_CHAIN_MOCK,
                internalSubmitter: testCase,
              },
            },
          };

          const result = ChainSubmissionStrategySchema.safeParse(validStrategy);
          expect(result.success).to.be.true;
        });
      }
    });
  });

  describe(TxSubmitterType.ACCESS_MANAGER, () => {
    const ACCESS_MANAGER_MOCK: Address =
      '0x3D079E977d644c914a344Dcb5Ba54dB243Cc4863';
    const REFUND_ADDRESS_MOCK: Address =
      '0x00000000000000000000000000000000000000AA';

    function parseSubmitter(input: unknown) {
      const result = ChainSubmissionStrategySchema.safeParse(input);
      assert(result.success, 'Expected parsing to succeed');
      return result.data;
    }

    it(`should default the chain from the key and the proposerSubmitter to ${TxSubmitterType.JSON_RPC}`, () => {
      const data = parseSubmitter({
        [CHAIN_MOCK]: {
          submitter: {
            type: TxSubmitterType.ACCESS_MANAGER,
            accessManagerAddress: ACCESS_MANAGER_MOCK,
          },
        },
      });

      const { submitter } = data[CHAIN_MOCK];
      assert(
        submitter.type === TxSubmitterType.ACCESS_MANAGER,
        `Expected ${TxSubmitterType.ACCESS_MANAGER}`,
      );
      expect(submitter.chain).to.equal(CHAIN_MOCK);
      expect(submitter.caller).to.be.undefined;
      expect(submitter.proposerSubmitter).to.deep.equal({
        type: TxSubmitterType.JSON_RPC,
        chain: CHAIN_MOCK,
      });
    });

    it('should default the proposerSubmitter chain to the AccessManager chain', () => {
      const data = parseSubmitter({
        [DESTINATION_CHAIN_MOCK]: {
          submitter: {
            type: TxSubmitterType.ACCESS_MANAGER,
            chain: CHAIN_MOCK,
            accessManagerAddress: ACCESS_MANAGER_MOCK,
            caller: ADDRESS_MOCK,
            proposerSubmitter: {
              type: TxSubmitterType.GNOSIS_TX_BUILDER,
              safeAddress: ADDRESS_MOCK,
              version: VERSION_MOCK,
            },
          },
        },
      });

      const { submitter } = data[DESTINATION_CHAIN_MOCK];
      assert(
        submitter.type === TxSubmitterType.ACCESS_MANAGER,
        `Expected ${TxSubmitterType.ACCESS_MANAGER}`,
      );
      expect(submitter.chain).to.equal(CHAIN_MOCK);
      expect(submitter.caller).to.equal(ADDRESS_MOCK);
      expect(submitter.proposerSubmitter.type).to.equal(
        TxSubmitterType.GNOSIS_TX_BUILDER,
      );
      expect(submitter.proposerSubmitter.chain).to.equal(CHAIN_MOCK);
    });

    it('should default the destinationChain of an interchain account proposer without overwriting its origin chain', () => {
      const data = parseSubmitter({
        [CHAIN_MOCK]: {
          submitter: {
            type: TxSubmitterType.ACCESS_MANAGER,
            accessManagerAddress: ACCESS_MANAGER_MOCK,
            proposerSubmitter: {
              type: TxSubmitterType.INTERCHAIN_ACCOUNT,
              chain: DESTINATION_CHAIN_MOCK,
              owner: OWNER_ADDRESS_MOCK,
            },
          },
        },
      });

      const { submitter } = data[CHAIN_MOCK];
      assert(
        submitter.type === TxSubmitterType.ACCESS_MANAGER,
        `Expected ${TxSubmitterType.ACCESS_MANAGER}`,
      );
      const { proposerSubmitter } = submitter;
      assert(
        proposerSubmitter.type === TxSubmitterType.INTERCHAIN_ACCOUNT,
        `Expected ${TxSubmitterType.INTERCHAIN_ACCOUNT}`,
      );
      expect(proposerSubmitter.chain).to.equal(DESTINATION_CHAIN_MOCK);
      expect(proposerSubmitter.destinationChain).to.equal(CHAIN_MOCK);
      expect(proposerSubmitter.internalSubmitter).to.deep.equal({
        type: TxSubmitterType.JSON_RPC,
        chain: DESTINATION_CHAIN_MOCK,
      });
    });

    describe(`as the internal submitter of an ${TxSubmitterType.INTERCHAIN_ACCOUNT}`, () => {
      function buildIcaStrategy(icaFields: {
        owner?: Address;
        refundAddress?: Address;
      }) {
        return {
          [DESTINATION_CHAIN_MOCK]: {
            submitter: {
              type: TxSubmitterType.INTERCHAIN_ACCOUNT,
              chain: CHAIN_MOCK,
              owner: icaFields.owner,
              refundAddress: icaFields.refundAddress,
              internalSubmitter: {
                type: TxSubmitterType.ACCESS_MANAGER,
                accessManagerAddress: ACCESS_MANAGER_MOCK,
              },
            },
          },
        };
      }

      it('should default the owner to the AccessManager address and the AccessManager chain to the origin chain', () => {
        const data = parseSubmitter(
          buildIcaStrategy({ refundAddress: REFUND_ADDRESS_MOCK }),
        );

        const { submitter } = data[DESTINATION_CHAIN_MOCK];
        assert(
          submitter.type === TxSubmitterType.INTERCHAIN_ACCOUNT,
          `Expected ${TxSubmitterType.INTERCHAIN_ACCOUNT}`,
        );
        expect(submitter.owner).to.equal(ACCESS_MANAGER_MOCK);
        expect(submitter.refundAddress).to.equal(REFUND_ADDRESS_MOCK);
        expect(submitter.destinationChain).to.equal(DESTINATION_CHAIN_MOCK);
        const { internalSubmitter } = submitter;
        assert(
          internalSubmitter.type === TxSubmitterType.ACCESS_MANAGER,
          `Expected ${TxSubmitterType.ACCESS_MANAGER}`,
        );
        expect(internalSubmitter.chain).to.equal(CHAIN_MOCK);
        expect(internalSubmitter.proposerSubmitter).to.deep.equal({
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_MOCK,
        });
      });

      const invalidCases: Array<{
        name: string;
        icaFields: { owner?: Address; refundAddress?: Address };
        expectedMessage: string;
      }> = [
        {
          name: 'the owner does not match the AccessManager address',
          icaFields: {
            owner: OWNER_ADDRESS_MOCK,
            refundAddress: REFUND_ADDRESS_MOCK,
          },
          expectedMessage: `Interchain account owner address and AccessManager address must match for ${DESTINATION_CHAIN_MOCK}`,
        },
        {
          name: 'the refundAddress is missing',
          icaFields: {},
          expectedMessage: `Interchain account refundAddress must be set to an address other than the AccessManager for ${DESTINATION_CHAIN_MOCK}`,
        },
        {
          name: 'the refundAddress is the AccessManager address',
          icaFields: { refundAddress: ACCESS_MANAGER_MOCK.toLowerCase() },
          expectedMessage: `Interchain account refundAddress must be set to an address other than the AccessManager for ${DESTINATION_CHAIN_MOCK}`,
        },
      ];

      for (const { name, icaFields, expectedMessage } of invalidCases) {
        it(`should fail validation when ${name}`, () => {
          const result = ChainSubmissionStrategySchema.safeParse(
            buildIcaStrategy(icaFields),
          );
          expect(result.success).to.be.false;
          assert(!result.success, 'Expected parsing to fail');
          expect(
            result.error.issues.map(({ message }) => message),
          ).to.deep.equal([expectedMessage]);
        });
      }

      it('should pass validation when the owner is the AccessManager and the refundAddress differs from it', () => {
        const result = ChainSubmissionStrategySchema.safeParse(
          buildIcaStrategy({
            owner: ACCESS_MANAGER_MOCK.toLowerCase(),
            refundAddress: REFUND_ADDRESS_MOCK,
          }),
        );
        expect(result.success).to.be.true;
      });
    });

    describe(`with a nested ${TxSubmitterType.INTERCHAIN_ACCOUNT}`, () => {
      const OUTER_ACCESS_MANAGER_MOCK: Address =
        '0x00000000000000000000000000000000000000EE';
      const TIMELOCK_MOCK: Address =
        '0x00000000000000000000000000000000000000DD';

      interface NestedIcaCase {
        name: string;
        submitter: unknown;
        expectedIssues: string[];
      }

      function buildNestedIca(
        icaFields: { owner?: Address; refundAddress?: Address },
        internalSubmitter: unknown,
      ) {
        return {
          type: TxSubmitterType.INTERCHAIN_ACCOUNT,
          chain: CHAIN_MOCK,
          owner: icaFields.owner,
          refundAddress: icaFields.refundAddress,
          internalSubmitter,
        };
      }

      function wrapInAccessManager(proposerSubmitter: unknown) {
        return {
          type: TxSubmitterType.ACCESS_MANAGER,
          accessManagerAddress: OUTER_ACCESS_MANAGER_MOCK,
          proposerSubmitter,
        };
      }

      const innerAccessManager = {
        type: TxSubmitterType.ACCESS_MANAGER,
        accessManagerAddress: ACCESS_MANAGER_MOCK,
      };

      const refundAddressIssue = `Interchain account refundAddress must be set to an address other than the AccessManager for ${DESTINATION_CHAIN_MOCK}`;

      const cases: NestedIcaCase[] = [
        {
          name: `a valid ${TxSubmitterType.ACCESS_MANAGER} internal submitter under an ${TxSubmitterType.ACCESS_MANAGER} proposer`,
          submitter: wrapInAccessManager(
            buildNestedIca(
              { refundAddress: REFUND_ADDRESS_MOCK },
              innerAccessManager,
            ),
          ),
          expectedIssues: [],
        },
        {
          name: `a missing refundAddress under an ${TxSubmitterType.ACCESS_MANAGER} proposer`,
          submitter: wrapInAccessManager(
            buildNestedIca({}, innerAccessManager),
          ),
          expectedIssues: [refundAddressIssue],
        },
        {
          name: `a refundAddress equal to the AccessManager under an ${TxSubmitterType.ACCESS_MANAGER} proposer`,
          submitter: wrapInAccessManager(
            buildNestedIca(
              { refundAddress: ACCESS_MANAGER_MOCK.toLowerCase() },
              innerAccessManager,
            ),
          ),
          expectedIssues: [refundAddressIssue],
        },
        {
          name: `an owner not matching the AccessManager under an ${TxSubmitterType.ACCESS_MANAGER} proposer`,
          submitter: wrapInAccessManager(
            buildNestedIca(
              {
                owner: OWNER_ADDRESS_MOCK,
                refundAddress: REFUND_ADDRESS_MOCK,
              },
              innerAccessManager,
            ),
          ),
          expectedIssues: [
            `Interchain account owner address and AccessManager address must match for ${DESTINATION_CHAIN_MOCK}`,
          ],
        },
        {
          name: `an owner not matching the multisig under an ${TxSubmitterType.ACCESS_MANAGER} proposer`,
          submitter: wrapInAccessManager(
            buildNestedIca(
              { owner: OWNER_ADDRESS_MOCK },
              {
                type: TxSubmitterType.GNOSIS_SAFE,
                safeAddress: ADDRESS_MOCK,
              },
            ),
          ),
          expectedIssues: [
            `Interchain account owner address and multisig address must match for ${DESTINATION_CHAIN_MOCK}`,
          ],
        },
        {
          name: `a missing refundAddress under a ${TxSubmitterType.TIMELOCK_CONTROLLER} proposer`,
          submitter: {
            type: TxSubmitterType.TIMELOCK_CONTROLLER,
            timelockAddress: TIMELOCK_MOCK,
            proposerSubmitter: buildNestedIca({}, innerAccessManager),
          },
          expectedIssues: [refundAddressIssue],
        },
        {
          name: `a missing refundAddress under an ${TxSubmitterType.INTERCHAIN_ACCOUNT} internal submitter`,
          submitter: buildNestedIca(
            { owner: OWNER_ADDRESS_MOCK },
            buildNestedIca({}, innerAccessManager),
          ),
          expectedIssues: [refundAddressIssue],
        },
      ];

      for (const { name, submitter, expectedIssues } of cases) {
        it(`should ${expectedIssues.length > 0 ? 'reject' : 'accept'} ${name}`, () => {
          const result = ChainSubmissionStrategySchema.safeParse({
            [DESTINATION_CHAIN_MOCK]: { submitter },
          });
          const issues = result.success
            ? []
            : result.error.issues.map(({ message }) => message);
          expect(issues).to.deep.equal(expectedIssues);
        });
      }
    });

    describe('caller validation', () => {
      const CALLER_MOCK: Address = '0x00000000000000000000000000000000000000Cc';
      const TIMELOCK_MOCK: Address =
        '0x00000000000000000000000000000000000000DD';

      interface CallerCase {
        name: string;
        submitter: unknown;
        expectedIssues: string[];
      }

      function buildAccessManager(
        caller: Address | undefined,
        proposerSubmitter: unknown,
        accessManagerAddress: Address = ACCESS_MANAGER_MOCK,
      ) {
        return {
          type: TxSubmitterType.ACCESS_MANAGER,
          chain: CHAIN_MOCK,
          accessManagerAddress,
          caller,
          proposerSubmitter,
        };
      }

      const safeProposer = {
        type: TxSubmitterType.GNOSIS_SAFE,
        safeAddress: ADDRESS_MOCK,
      };

      const INNER_ACCESS_MANAGER_MOCK: Address =
        '0x00000000000000000000000000000000000000Ee';
      const innerAccessManagerProposer = buildAccessManager(
        ADDRESS_MOCK,
        safeProposer,
        INNER_ACCESS_MANAGER_MOCK,
      );

      const cases: CallerCase[] = [
        {
          name: `${TxSubmitterType.GNOSIS_SAFE} proposer with a matching caller`,
          submitter: buildAccessManager(
            ADDRESS_MOCK.toLowerCase(),
            safeProposer,
          ),
          expectedIssues: [],
        },
        {
          name: `${TxSubmitterType.GNOSIS_SAFE} proposer with a mismatching caller`,
          submitter: buildAccessManager(CALLER_MOCK, safeProposer),
          expectedIssues: [
            `AccessManager caller ${CALLER_MOCK} must match the multisig address ${ADDRESS_MOCK} for ${CHAIN_MOCK}`,
          ],
        },
        {
          name: `${TxSubmitterType.GNOSIS_TX_BUILDER} proposer with a matching caller`,
          submitter: buildAccessManager(ADDRESS_MOCK, {
            type: TxSubmitterType.GNOSIS_TX_BUILDER,
            safeAddress: ADDRESS_MOCK,
            version: VERSION_MOCK,
          }),
          expectedIssues: [],
        },
        {
          name: `${TxSubmitterType.GNOSIS_TX_BUILDER} proposer with a mismatching caller`,
          submitter: buildAccessManager(CALLER_MOCK, {
            type: TxSubmitterType.GNOSIS_TX_BUILDER,
            safeAddress: ADDRESS_MOCK,
            version: VERSION_MOCK,
          }),
          expectedIssues: [
            `AccessManager caller ${CALLER_MOCK} must match the multisig address ${ADDRESS_MOCK} for ${CHAIN_MOCK}`,
          ],
        },
        {
          name: `${TxSubmitterType.TIMELOCK_CONTROLLER} proposer with a matching caller`,
          submitter: buildAccessManager(TIMELOCK_MOCK, {
            type: TxSubmitterType.TIMELOCK_CONTROLLER,
            timelockAddress: TIMELOCK_MOCK,
          }),
          expectedIssues: [],
        },
        {
          name: `${TxSubmitterType.TIMELOCK_CONTROLLER} proposer with a mismatching caller`,
          submitter: buildAccessManager(CALLER_MOCK, {
            type: TxSubmitterType.TIMELOCK_CONTROLLER,
            timelockAddress: TIMELOCK_MOCK,
          }),
          expectedIssues: [
            `AccessManager caller ${CALLER_MOCK} must match the timelock address ${TIMELOCK_MOCK} for ${CHAIN_MOCK}`,
          ],
        },
        {
          name: `${TxSubmitterType.JSON_RPC} proposer with a matching userAddress`,
          submitter: buildAccessManager(ADDRESS_MOCK, {
            type: TxSubmitterType.JSON_RPC,
            userAddress: ADDRESS_MOCK,
          }),
          expectedIssues: [],
        },
        {
          name: `${TxSubmitterType.JSON_RPC} proposer with a mismatching userAddress`,
          submitter: buildAccessManager(CALLER_MOCK, {
            type: TxSubmitterType.JSON_RPC,
            userAddress: ADDRESS_MOCK,
          }),
          expectedIssues: [
            `AccessManager caller ${CALLER_MOCK} must match the jsonRpc user address ${ADDRESS_MOCK} for ${CHAIN_MOCK}`,
          ],
        },
        {
          name: `${TxSubmitterType.JSON_RPC} proposer without a userAddress`,
          submitter: buildAccessManager(CALLER_MOCK, {
            type: TxSubmitterType.JSON_RPC,
          }),
          expectedIssues: [],
        },
        {
          name: `${TxSubmitterType.INTERCHAIN_ACCOUNT} proposer`,
          submitter: buildAccessManager(CALLER_MOCK, {
            type: TxSubmitterType.INTERCHAIN_ACCOUNT,
            chain: DESTINATION_CHAIN_MOCK,
            owner: ADDRESS_MOCK,
          }),
          expectedIssues: [],
        },
        {
          name: 'an AccessManager without a caller',
          submitter: buildAccessManager(undefined, safeProposer),
          expectedIssues: [],
        },
        {
          name: `${TxSubmitterType.INTERCHAIN_ACCOUNT} internal submitter with a mismatching caller`,
          submitter: {
            type: TxSubmitterType.INTERCHAIN_ACCOUNT,
            chain: CHAIN_MOCK,
            owner: ACCESS_MANAGER_MOCK,
            refundAddress: REFUND_ADDRESS_MOCK,
            internalSubmitter: buildAccessManager(CALLER_MOCK, safeProposer),
          },
          expectedIssues: [
            `AccessManager caller ${CALLER_MOCK} must match the multisig address ${ADDRESS_MOCK} for ${CHAIN_MOCK}`,
          ],
        },
        {
          name: `${TxSubmitterType.INTERCHAIN_ACCOUNT} internal submitter with a mismatching caller and no refundAddress`,
          submitter: {
            type: TxSubmitterType.INTERCHAIN_ACCOUNT,
            chain: CHAIN_MOCK,
            owner: ACCESS_MANAGER_MOCK,
            internalSubmitter: buildAccessManager(CALLER_MOCK, safeProposer),
          },
          expectedIssues: [
            `AccessManager caller ${CALLER_MOCK} must match the multisig address ${ADDRESS_MOCK} for ${CHAIN_MOCK}`,
            `Interchain account refundAddress must be set to an address other than the AccessManager for ${CHAIN_MOCK}`,
          ],
        },
        {
          name: `${TxSubmitterType.TIMELOCK_CONTROLLER} proposer submitter with a mismatching caller`,
          submitter: {
            type: TxSubmitterType.TIMELOCK_CONTROLLER,
            chain: CHAIN_MOCK,
            timelockAddress: TIMELOCK_MOCK,
            proposerSubmitter: buildAccessManager(CALLER_MOCK, safeProposer),
          },
          expectedIssues: [
            `AccessManager caller ${CALLER_MOCK} must match the multisig address ${ADDRESS_MOCK} for ${CHAIN_MOCK}`,
          ],
        },
        {
          name: `${TxSubmitterType.ACCESS_MANAGER} proposer submitter with a mismatching caller`,
          submitter: buildAccessManager(
            undefined,
            buildAccessManager(CALLER_MOCK, safeProposer),
          ),
          expectedIssues: [
            `AccessManager caller ${CALLER_MOCK} must match the multisig address ${ADDRESS_MOCK} for ${CHAIN_MOCK}`,
          ],
        },
        {
          name: `${TxSubmitterType.ACCESS_MANAGER} proposer with a caller matching its address`,
          submitter: buildAccessManager(
            INNER_ACCESS_MANAGER_MOCK.toLowerCase(),
            innerAccessManagerProposer,
          ),
          expectedIssues: [],
        },
        {
          name: `${TxSubmitterType.ACCESS_MANAGER} proposer with a caller not matching its address`,
          submitter: buildAccessManager(
            CALLER_MOCK,
            innerAccessManagerProposer,
          ),
          expectedIssues: [
            `AccessManager caller ${CALLER_MOCK} must match the AccessManager address ${INNER_ACCESS_MANAGER_MOCK} for ${CHAIN_MOCK}`,
          ],
        },
      ];

      for (const { name, submitter, expectedIssues } of cases) {
        it(`should ${expectedIssues.length > 0 ? 'reject' : 'accept'} ${name}`, () => {
          const result = ChainSubmissionStrategySchema.safeParse({
            [CHAIN_MOCK]: { submitter },
          });
          const issues = result.success
            ? []
            : result.error.issues.map(({ message }) => message);
          expect(issues).to.deep.equal(expectedIssues);
        });
      }
    });
  });

  describe(TxSubmitterType.ROUTING_SENDER, () => {
    const SENDER_A: Address = '0x00000000000000000000000000000000000000Aa';
    const SENDER_B: Address = '0x00000000000000000000000000000000000000Bb';
    const ACCESS_MANAGER_MOCK: Address =
      '0x3D079E977d644c914a344Dcb5Ba54dB243Cc4863';

    function buildRouting(
      submitters: Record<string, unknown>,
      fallbackSubmitter: unknown = { type: TxSubmitterType.JSON_RPC },
    ) {
      return {
        type: TxSubmitterType.ROUTING_SENDER,
        submitters,
        fallbackSubmitter,
      };
    }

    it('should default the chain of the routing submitter, its children and its fallback from the key', () => {
      const result = ChainSubmissionStrategySchema.safeParse({
        [CHAIN_MOCK]: {
          submitter: buildRouting(
            {
              [SENDER_A]: { type: TxSubmitterType.JSON_RPC },
              [SENDER_B]: {
                type: TxSubmitterType.INTERCHAIN_ACCOUNT,
                chain: DESTINATION_CHAIN_MOCK,
                owner: OWNER_ADDRESS_MOCK,
              },
            },
            {
              type: TxSubmitterType.GNOSIS_SAFE,
              safeAddress: ADDRESS_MOCK,
            },
          ),
        },
      });

      assert(result.success, 'Expected parsing to succeed');
      expect(result.data[CHAIN_MOCK].submitter).to.deep.equal({
        type: TxSubmitterType.ROUTING_SENDER,
        chain: CHAIN_MOCK,
        submitters: {
          [SENDER_A]: { type: TxSubmitterType.JSON_RPC, chain: CHAIN_MOCK },
          [SENDER_B]: {
            type: TxSubmitterType.INTERCHAIN_ACCOUNT,
            chain: DESTINATION_CHAIN_MOCK,
            owner: OWNER_ADDRESS_MOCK,
            destinationChain: CHAIN_MOCK,
            internalSubmitter: {
              type: TxSubmitterType.JSON_RPC,
              chain: DESTINATION_CHAIN_MOCK,
            },
          },
        },
        fallbackSubmitter: {
          type: TxSubmitterType.GNOSIS_SAFE,
          chain: CHAIN_MOCK,
          safeAddress: ADDRESS_MOCK,
        },
      });
    });

    it('should fail parsing without a fallbackSubmitter', () => {
      const result = ChainSubmissionStrategySchema.safeParse({
        [CHAIN_MOCK]: {
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: { [SENDER_A]: { type: TxSubmitterType.JSON_RPC } },
          },
        },
      });

      assert(!result.success, 'Expected parsing to fail');
      expect(
        result.error.issues.map(({ code, path }) => ({ code, path })),
      ).to.deep.equal([
        {
          code: 'invalid_type',
          path: [CHAIN_MOCK, 'submitter', 'fallbackSubmitter'],
        },
      ]);
    });

    interface RoutingCase {
      name: string;
      submitter: unknown;
      expectedIssues: Array<{ message: string; path: PropertyKey[] }>;
    }

    const nestedRoutingIssue = (...path: PropertyKey[]) => ({
      message: 'routingSender submitter must be the top-level submitter',
      path: [CHAIN_MOCK, 'submitter', ...path, 'type'],
    });

    const cases: RoutingCase[] = [
      {
        name: 'submitters keyed by different senders',
        submitter: buildRouting({
          [SENDER_A]: { type: TxSubmitterType.JSON_RPC },
          [SENDER_B]: {
            type: TxSubmitterType.IMPERSONATED_ACCOUNT,
            userAddress: SENDER_B,
          },
        }),
        expectedIssues: [],
      },
      {
        name: `a ${TxSubmitterType.ROUTING_SENDER} child`,
        submitter: buildRouting({
          [SENDER_A]: buildRouting({}),
        }),
        expectedIssues: [nestedRoutingIssue('submitters', SENDER_A)],
      },
      {
        name: `a ${TxSubmitterType.ROUTING_SENDER} fallback`,
        submitter: buildRouting({}, buildRouting({})),
        expectedIssues: [nestedRoutingIssue('fallbackSubmitter')],
      },
      {
        name: `a ${TxSubmitterType.ROUTING_SENDER} proposer of an ${TxSubmitterType.ACCESS_MANAGER}`,
        submitter: {
          type: TxSubmitterType.ACCESS_MANAGER,
          accessManagerAddress: ACCESS_MANAGER_MOCK,
          proposerSubmitter: buildRouting({}),
        },
        expectedIssues: [nestedRoutingIssue('proposerSubmitter')],
      },
      {
        name: `a ${TxSubmitterType.ROUTING_SENDER} internal submitter of an ${TxSubmitterType.INTERCHAIN_ACCOUNT}`,
        submitter: {
          type: TxSubmitterType.INTERCHAIN_ACCOUNT,
          chain: DESTINATION_CHAIN_MOCK,
          owner: OWNER_ADDRESS_MOCK,
          internalSubmitter: buildRouting({}),
        },
        expectedIssues: [nestedRoutingIssue('internalSubmitter')],
      },
      {
        name: `a ${TxSubmitterType.ROUTING_SENDER} proposer of a ${TxSubmitterType.TIMELOCK_CONTROLLER}`,
        submitter: {
          type: TxSubmitterType.TIMELOCK_CONTROLLER,
          timelockAddress: ADDRESS_MOCK,
          proposerSubmitter: buildRouting({}),
        },
        expectedIssues: [nestedRoutingIssue('proposerSubmitter')],
      },
      {
        name: `an ${TxSubmitterType.ACCESS_MANAGER} child whose caller does not match its proposer`,
        submitter: buildRouting({
          [ACCESS_MANAGER_MOCK]: {
            type: TxSubmitterType.ACCESS_MANAGER,
            accessManagerAddress: ACCESS_MANAGER_MOCK,
            caller: SENDER_A,
            proposerSubmitter: {
              type: TxSubmitterType.GNOSIS_SAFE,
              safeAddress: SENDER_B,
            },
          },
        }),
        expectedIssues: [
          {
            message: `AccessManager caller ${SENDER_A} must match the multisig address ${SENDER_B} for ${CHAIN_MOCK}`,
            path: [],
          },
        ],
      },
    ];

    for (const { name, submitter, expectedIssues } of cases) {
      it(`should ${expectedIssues.length > 0 ? 'reject' : 'accept'} ${name}`, () => {
        const result = ChainSubmissionStrategySchema.safeParse({
          [CHAIN_MOCK]: { submitter },
        });
        const issues = result.success
          ? []
          : result.error.issues.map(({ message, path }) => ({ message, path }));
        expect(issues).to.deep.equal(expectedIssues);
      });
    }

    it('should not type a routingSender nested in another submitter', () => {
      const nested: SubmitterMetadata = {
        type: TxSubmitterType.INTERCHAIN_ACCOUNT,
        chain: CHAIN_MOCK,
        owner: OWNER_ADDRESS_MOCK,
        destinationChain: DESTINATION_CHAIN_MOCK,
        internalSubmitter: {
          // @ts-expect-error a routingSender is only accepted top-level
          type: TxSubmitterType.ROUTING_SENDER,
          chain: CHAIN_MOCK,
          submitters: {},
          fallbackSubmitter: {
            type: TxSubmitterType.JSON_RPC,
            chain: CHAIN_MOCK,
          },
        },
      };

      expect(SubmitterMetadataSchema.safeParse(nested).success).to.equal(false);
    });
  });

  describe('feeSubmitter', () => {
    const OWNER_SAFE_MISMATCH_MESSAGE = `Interchain account owner address and multisig address must match for ${CHAIN_MOCK}`;
    const ownerSafeMismatchIca = {
      type: TxSubmitterType.INTERCHAIN_ACCOUNT,
      chain: DESTINATION_CHAIN_MOCK,
      owner: OWNER_ADDRESS_MOCK,
      internalSubmitter: {
        type: TxSubmitterType.GNOSIS_SAFE,
        safeAddress: ADDRESS_MOCK,
      },
    };

    interface PreprocessCase {
      name: string;
      feeSubmitter: unknown;
      expected: SubmitterMetadata;
    }

    const preprocessCases: PreprocessCase[] = [
      {
        name: TxSubmitterType.GNOSIS_SAFE,
        feeSubmitter: {
          type: TxSubmitterType.GNOSIS_SAFE,
          safeAddress: ADDRESS_MOCK,
        },
        expected: {
          type: TxSubmitterType.GNOSIS_SAFE,
          chain: CHAIN_MOCK,
          safeAddress: ADDRESS_MOCK,
        },
      },
      {
        name: TxSubmitterType.INTERCHAIN_ACCOUNT,
        feeSubmitter: {
          type: TxSubmitterType.INTERCHAIN_ACCOUNT,
          chain: DESTINATION_CHAIN_MOCK,
          owner: OWNER_ADDRESS_MOCK,
        },
        expected: {
          type: TxSubmitterType.INTERCHAIN_ACCOUNT,
          chain: DESTINATION_CHAIN_MOCK,
          owner: OWNER_ADDRESS_MOCK,
          destinationChain: CHAIN_MOCK,
          internalSubmitter: {
            type: TxSubmitterType.JSON_RPC,
            chain: DESTINATION_CHAIN_MOCK,
          },
        },
      },
      {
        name: TxSubmitterType.TIMELOCK_CONTROLLER,
        feeSubmitter: {
          type: TxSubmitterType.TIMELOCK_CONTROLLER,
          timelockAddress: ADDRESS_MOCK,
        },
        expected: {
          type: TxSubmitterType.TIMELOCK_CONTROLLER,
          chain: CHAIN_MOCK,
          timelockAddress: ADDRESS_MOCK,
          proposerSubmitter: {
            type: TxSubmitterType.JSON_RPC,
            chain: CHAIN_MOCK,
          },
        },
      },
    ];

    for (const { name, feeSubmitter, expected } of preprocessCases) {
      it(`should preprocess the ${name} feeSubmitter like the submitter`, () => {
        const result = ChainSubmissionStrategySchema.safeParse({
          [CHAIN_MOCK]: {
            submitter: { type: TxSubmitterType.JSON_RPC },
            feeSubmitter,
          },
        });

        assert(result.success, 'Expected parsing to succeed');
        expect(result.data[CHAIN_MOCK]).to.deep.equal({
          submitter: { type: TxSubmitterType.JSON_RPC, chain: CHAIN_MOCK },
          feeSubmitter: expected,
        });
      });
    }

    it('should treat a null feeSubmitter as unset', () => {
      const result = ChainSubmissionStrategySchema.safeParse({
        [CHAIN_MOCK]: {
          submitter: { type: TxSubmitterType.JSON_RPC },
          feeSubmitter: null,
        },
      });

      assert(result.success, 'Expected parsing to succeed');
      expect(result.data[CHAIN_MOCK]).to.deep.equal({
        submitter: { type: TxSubmitterType.JSON_RPC, chain: CHAIN_MOCK },
      });
    });

    it('should not treat a null submitter as unset', () => {
      const result = ChainSubmissionStrategySchema.safeParse({
        [CHAIN_MOCK]: {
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
          path: [CHAIN_MOCK, 'submitter'],
        },
      ]);
    });

    interface RefineCase {
      name: string;
      strategy: unknown;
      expectedMessages: string[];
    }

    const refineCases: RefineCase[] = [
      {
        name: `reject an ${TxSubmitterType.INTERCHAIN_ACCOUNT} submitter whose owner is not its Safe`,
        strategy: { submitter: ownerSafeMismatchIca },
        expectedMessages: [OWNER_SAFE_MISMATCH_MESSAGE],
      },
      {
        // Only a routingSender feeSubmitter is refined.
        name: `accept an ${TxSubmitterType.INTERCHAIN_ACCOUNT} feeSubmitter whose owner is not its Safe`,
        strategy: {
          submitter: { type: TxSubmitterType.JSON_RPC },
          feeSubmitter: ownerSafeMismatchIca,
        },
        expectedMessages: [],
      },
      {
        name: `reject a ${TxSubmitterType.ROUTING_SENDER} feeSubmitter with an ${TxSubmitterType.INTERCHAIN_ACCOUNT} child whose owner is not its Safe`,
        strategy: {
          submitter: { type: TxSubmitterType.JSON_RPC },
          feeSubmitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: { [OWNER_ADDRESS_MOCK]: ownerSafeMismatchIca },
            fallbackSubmitter: { type: TxSubmitterType.JSON_RPC },
          },
        },
        expectedMessages: [OWNER_SAFE_MISMATCH_MESSAGE],
      },
    ];

    for (const { name, strategy, expectedMessages } of refineCases) {
      it(`should ${name}`, () => {
        const result = ChainSubmissionStrategySchema.safeParse({
          [CHAIN_MOCK]: strategy,
        });

        const issues = result.success
          ? []
          : result.error.issues.map(({ message, path }) => ({
              message,
              path,
            }));
        expect(issues).to.deep.equal(
          expectedMessages.map((message) => ({ message, path: [] })),
        );
      });
    }
  });

  describe(`${TxSubmitterType.JSON_RPC} signer settings`, () => {
    const SENDER: Address = '0x00000000000000000000000000000000000000Aa';
    const PRIVATE_KEY =
      '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
    const SIGNER_URL = `http://127.0.0.1:3333/#${SENDER}`;

    type Placement = {
      name: string;
      strategy: (jsonRpc: Record<string, unknown>) => unknown;
      path: PropertyKey[];
    };

    const placements: Placement[] = [
      {
        name: 'the submitter',
        strategy: (jsonRpc) => ({ submitter: jsonRpc }),
        path: ['submitter'],
      },
      {
        name: 'a feeSubmitter',
        strategy: (jsonRpc) => ({
          submitter: { type: TxSubmitterType.JSON_RPC },
          feeSubmitter: jsonRpc,
        }),
        path: ['feeSubmitter'],
      },
      {
        name: `a ${TxSubmitterType.ROUTING_SENDER} child`,
        strategy: (jsonRpc) => ({
          submitter: {
            type: TxSubmitterType.ROUTING_SENDER,
            submitters: { [SENDER]: jsonRpc },
            fallbackSubmitter: { type: TxSubmitterType.JSON_RPC },
          },
        }),
        path: ['submitter', 'submitters', SENDER],
      },
      {
        name: `the internal submitter of an ${TxSubmitterType.INTERCHAIN_ACCOUNT}`,
        strategy: (jsonRpc) => ({
          submitter: {
            type: TxSubmitterType.INTERCHAIN_ACCOUNT,
            chain: DESTINATION_CHAIN_MOCK,
            owner: OWNER_ADDRESS_MOCK,
            internalSubmitter: jsonRpc,
          },
        }),
        path: ['submitter', 'internalSubmitter'],
      },
    ];

    interface SettingsCase {
      name: string;
      settings: { privateKey?: string; signerUrl?: string };
      expectedIssues: (chain: string) => Array<{
        message: string;
        field: string;
      }>;
    }

    const settingsCases: SettingsCase[] = [
      {
        name: 'accept a signerUrl',
        settings: { signerUrl: SIGNER_URL },
        expectedIssues: () => [],
      },
      {
        name: 'accept a privateKey',
        settings: { privateKey: PRIVATE_KEY },
        expectedIssues: () => [],
      },
      {
        name: 'reject both a privateKey and a signerUrl',
        settings: { privateKey: PRIVATE_KEY, signerUrl: SIGNER_URL },
        expectedIssues: (chain) => [
          {
            message: `${TxSubmitterType.JSON_RPC} submitter on ${chain} has both a privateKey and a signerUrl`,
            field: 'signerUrl',
          },
        ],
      },
      {
        name: 'reject an HTTP signer URL as the privateKey',
        settings: { privateKey: SIGNER_URL },
        expectedIssues: () => [
          {
            message:
              'privateKey must not be an HTTP signer URL, set it as the signerUrl instead',
            field: 'privateKey',
          },
        ],
      },
      {
        name: 'reject a signerUrl that is not a loopback HTTP signer URL',
        settings: { signerUrl: `http://localhost:3333/#${SENDER}` },
        expectedIssues: () => [
          {
            message: 'HTTP signer URL must use 127.0.0.1 or ::1',
            field: 'signerUrl',
          },
        ],
      },
      {
        name: 'reject a private key as the signerUrl without quoting it',
        settings: { signerUrl: PRIVATE_KEY },
        expectedIssues: () => [
          {
            message: 'HTTP signer URL must use http://',
            field: 'signerUrl',
          },
        ],
      },
    ];

    for (const placement of placements) {
      for (const { name, settings, expectedIssues } of settingsCases) {
        it(`should ${name} in ${placement.name}`, () => {
          const result = ChainSubmissionStrategySchema.safeParse({
            [CHAIN_MOCK]: placement.strategy({
              type: TxSubmitterType.JSON_RPC,
              privateKey: settings.privateKey,
              signerUrl: settings.signerUrl,
            }),
          });

          const issues = result.success
            ? []
            : result.error.issues.map(({ message, path }) => ({
                message,
                path,
              }));
          const chain =
            placement.path.at(-1) === 'internalSubmitter'
              ? DESTINATION_CHAIN_MOCK
              : CHAIN_MOCK;
          expect(issues).to.deep.equal(
            expectedIssues(chain).map(({ message, field }) => ({
              message,
              path: [CHAIN_MOCK, ...placement.path, field],
            })),
          );
          expect(JSON.stringify(issues)).to.not.include(PRIVATE_KEY.slice(2));
        });
      }
    }
  });

  describe('buildSubmitterMetadataSchemas', () => {
    const FileSubmitterMetadataSchema = z.object({
      type: z.literal('file'),
      chain: z.string(),
      filepath: z.string(),
    });
    const fileSubmitter = {
      type: 'file',
      chain: CHAIN_MOCK,
      filepath: './txs.json',
    };

    it('should accept an extra leaf submitter top-level and nested', () => {
      const { topLevel } = buildSubmitterMetadataSchemas([
        FileSubmitterMetadataSchema,
      ]);
      const routing = {
        type: TxSubmitterType.ROUTING_SENDER,
        chain: CHAIN_MOCK,
        submitters: { [ADDRESS_MOCK]: fileSubmitter },
        fallbackSubmitter: {
          type: TxSubmitterType.TIMELOCK_CONTROLLER,
          chain: CHAIN_MOCK,
          timelockAddress: ADDRESS_MOCK,
          proposerSubmitter: fileSubmitter,
        },
      };

      expect(topLevel.parse(fileSubmitter)).to.deep.equal(fileSubmitter);
      expect(topLevel.parse(routing)).to.deep.equal(routing);
    });

    it('should not accept an extra leaf submitter in the sdk schemas', () => {
      const result = SubmitterMetadataSchema.safeParse({
        type: TxSubmitterType.INTERCHAIN_ACCOUNT,
        chain: CHAIN_MOCK,
        owner: OWNER_ADDRESS_MOCK,
        destinationChain: DESTINATION_CHAIN_MOCK,
        internalSubmitter: fileSubmitter,
      });

      assert(!result.success, 'Expected parsing to fail');
      expect(
        result.error.issues.map(({ message, path }) => ({ message, path })),
      ).to.deep.equal([
        {
          message: `Invalid discriminator value. Expected '${TxSubmitterType.JSON_RPC}' | '${TxSubmitterType.IMPERSONATED_ACCOUNT}' | '${TxSubmitterType.GNOSIS_SAFE}' | '${TxSubmitterType.GNOSIS_TX_BUILDER}' | '${TxSubmitterType.INTERCHAIN_ACCOUNT}' | '${TxSubmitterType.TIMELOCK_CONTROLLER}' | '${TxSubmitterType.ACCESS_MANAGER}'`,
          path: ['internalSubmitter', 'type'],
        },
      ]);
    });

    it('should not build schemas whose extra leaf submitter reuses an sdk type', () => {
      const collidingSchema = z.object({
        type: z.literal(TxSubmitterType.JSON_RPC),
        chain: z.string(),
      });
      // @ts-expect-error the jsonRpc type is an sdk submitter type
      const { topLevel } = buildSubmitterMetadataSchemas([collidingSchema]);

      expect(() =>
        topLevel.safeParse({
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_MOCK,
        }),
      ).to.throw(`Duplicate discriminator value "${TxSubmitterType.JSON_RPC}"`);
    });
  });

  describe('buildChainSubmissionStrategySchemas', () => {
    const FileSubmitterMetadataSchema = z.object({
      type: z.literal('file'),
      chain: z.string(),
      filepath: z.string(),
    });

    it('should accept an extra leaf submitter as feeSubmitter, defaulting its chain', () => {
      const { chainSubmissionStrategy } = buildChainSubmissionStrategySchemas([
        FileSubmitterMetadataSchema,
      ]);

      const result = chainSubmissionStrategy.safeParse({
        [CHAIN_MOCK]: {
          submitter: { type: TxSubmitterType.JSON_RPC },
          feeSubmitter: { type: 'file', filepath: './fees.json' },
        },
      });

      assert(result.success, 'Expected parsing to succeed');
      expect(result.data[CHAIN_MOCK]).to.deep.equal({
        submitter: { type: TxSubmitterType.JSON_RPC, chain: CHAIN_MOCK },
        feeSubmitter: {
          type: 'file',
          chain: CHAIN_MOCK,
          filepath: './fees.json',
        },
      });
    });

    it('should not build schemas whose extra leaf submitter reuses an sdk type', () => {
      const collidingSchema = z.object({
        type: z.literal(TxSubmitterType.JSON_RPC),
        chain: z.string(),
      });
      const { chainSubmissionStrategy } =
        // @ts-expect-error the jsonRpc type is an sdk submitter type
        buildChainSubmissionStrategySchemas([collidingSchema]);

      expect(() =>
        chainSubmissionStrategy.safeParse({
          [CHAIN_MOCK]: { submitter: { type: TxSubmitterType.JSON_RPC } },
        }),
      ).to.throw(`Duplicate discriminator value "${TxSubmitterType.JSON_RPC}"`);
    });
  });

  describe('ChainSubmissionStrategySchema general behavior', () => {
    it('should handle multiple chains in strategy', () => {
      const multiChainStrategy: ChainSubmissionStrategy = {
        [CHAIN_MOCK]: {
          submitter: {
            type: TxSubmitterType.JSON_RPC,
            chain: CHAIN_MOCK,
            userAddress: ADDRESS_MOCK,
          },
        },
        [DESTINATION_CHAIN_MOCK]: {
          submitter: {
            type: TxSubmitterType.GNOSIS_SAFE,
            chain: DESTINATION_CHAIN_MOCK,
            safeAddress: OWNER_ADDRESS_MOCK,
          },
        },
      };

      const result =
        ChainSubmissionStrategySchema.safeParse(multiChainStrategy);
      expect(result.success).to.be.true;
      if (result.success) {
        expect(Object.keys(result.data)).to.have.length(2);
        expect(result.data[CHAIN_MOCK].submitter.type).to.equal(
          TxSubmitterType.JSON_RPC,
        );
        expect(result.data[DESTINATION_CHAIN_MOCK].submitter.type).to.equal(
          TxSubmitterType.GNOSIS_SAFE,
        );
      }
    });

    it('should fail parsing invalid chain names', () => {
      const invalidChainStrategy = {
        'invalid-chain': {
          submitter: {
            type: TxSubmitterType.JSON_RPC,
            chain: 'invalid-chain',
            userAddress: ADDRESS_MOCK,
          },
        },
      };

      const result =
        ChainSubmissionStrategySchema.safeParse(invalidChainStrategy);
      expect(result.success).to.be.false;
    });

    it('should reject unknown keys in a chain strategy', () => {
      const result = ChainSubmissionStrategySchema.safeParse({
        [CHAIN_MOCK]: {
          submitter: { type: TxSubmitterType.JSON_RPC },
          unknownKey: true,
        },
      });

      assert(!result.success, 'Expected parsing to fail');
      expect(
        result.error.issues.map(({ message, path }) => ({ message, path })),
      ).to.deep.equal([
        { message: 'Unrecognized key: "unknownKey"', path: [CHAIN_MOCK] },
      ]);
    });

    it('should report a malformed chain strategy as a parsing issue', () => {
      const result = ChainSubmissionStrategySchema.safeParse({
        [CHAIN_MOCK]: TxSubmitterType.JSON_RPC,
      });

      assert(!result.success, 'Expected parsing to fail');
      expect(
        result.error.issues.map(({ message, path }) => ({ message, path })),
      ).to.deep.equal([
        {
          message: 'Invalid input: expected object, received string',
          path: [CHAIN_MOCK],
        },
      ]);
    });

    interface NonRecordStrategyCase {
      name: string;
      strategy: unknown;
      expectedMessage: string;
    }

    const nonRecordStrategyCases: NonRecordStrategyCase[] = [
      {
        name: 'an array',
        strategy: [],
        expectedMessage: 'Invalid input: expected record, received array',
      },
      {
        name: 'a number',
        strategy: 5,
        expectedMessage: 'Invalid input: expected record, received number',
      },
      {
        name: 'null',
        strategy: null,
        expectedMessage: 'Invalid input: expected record, received null',
      },
    ];

    for (const { name, strategy, expectedMessage } of nonRecordStrategyCases) {
      it(`should reject ${name} as the strategy`, () => {
        const result = ChainSubmissionStrategySchema.safeParse(strategy);

        assert(!result.success, 'Expected parsing to fail');
        expect(
          result.error.issues.map(({ message, path }) => ({ message, path })),
        ).to.deep.equal([{ message: expectedMessage, path: [] }]);
      });
    }

    it('should handle empty strategy object', () => {
      const emptyStrategy = {};

      const result = ChainSubmissionStrategySchema.safeParse(emptyStrategy);
      expect(result.success).to.be.true; // Empty object should be valid
      if (result.success) {
        expect(Object.keys(result.data)).to.have.length(0);
      }
    });
  });
});
