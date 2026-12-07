import { expect } from 'chai';

import { Address, assert } from '@hyperlane-xyz/utils';

import { ChainName } from '../../../../types.js';
import { TxSubmitterType } from '../TxSubmitterTypes.js';

import {
  EV5GnosisSafeTxSubmitterProps,
  EV5GnosisSafeTxSubmitterPropsSchema,
  EV5ImpersonatedAccountTxSubmitterProps,
  EV5ImpersonatedAccountTxSubmitterPropsSchema,
  EV5JsonRpcTxSubmitterProps,
  EV5JsonRpcTxSubmitterPropsSchema,
  EvmAccessManagerSubmitterProps,
  EvmAccessManagerSubmitterPropsSchema,
  EvmIcaTxSubmitterProps,
  EvmIcaTxSubmitterPropsSchema,
  RoutingSenderSubmitterProps,
  RoutingSenderSubmitterPropsSchema,
} from './types.js';

describe('ethersV5 submitter props schemas', () => {
  const CHAIN_MOCK: ChainName = 'ethereum';
  const ADDRESS_MOCK: Address = '0x1234567890123456789012345678901234567890';

  const INVALID_ADDRESS: Address = '0x1';

  describe('EV5GnosisSafeTxSubmitterPropsSchema', () => {
    it('should parse valid props', () => {
      const validProps: EV5GnosisSafeTxSubmitterProps = {
        chain: CHAIN_MOCK,
        safeAddress: ADDRESS_MOCK,
      };
      const result = EV5GnosisSafeTxSubmitterPropsSchema.safeParse(validProps);
      expect(result.success).to.be.true;
    });

    it('should fail parsing invalid props', () => {
      const invalidProps = {
        chain: CHAIN_MOCK,
      };
      const result =
        EV5GnosisSafeTxSubmitterPropsSchema.safeParse(invalidProps);
      expect(result.success).to.be.false;
    });
  });

  describe('EV5ImpersonatedAccountTxSubmitterPropsSchema', () => {
    it('should parse valid props', () => {
      const validProps: EV5ImpersonatedAccountTxSubmitterProps = {
        chain: CHAIN_MOCK,
        userAddress: ADDRESS_MOCK,
      };
      const result =
        EV5ImpersonatedAccountTxSubmitterPropsSchema.safeParse(validProps);
      expect(result.success).to.be.true;
    });

    it('should fail parsing invalid props', () => {
      const invalidProps: EV5ImpersonatedAccountTxSubmitterProps = {
        chain: CHAIN_MOCK,
        userAddress: INVALID_ADDRESS,
      };
      const result =
        EV5ImpersonatedAccountTxSubmitterPropsSchema.safeParse(invalidProps);
      expect(result.success).to.be.false;
    });
  });

  describe('EV5JsonRpcTxSubmitterPropsSchema', () => {
    it('should parse and retain accountAddress when provided', () => {
      const validProps: EV5JsonRpcTxSubmitterProps = {
        chain: CHAIN_MOCK,
        privateKey: ADDRESS_MOCK,
        accountAddress: ADDRESS_MOCK,
      };

      const result = EV5JsonRpcTxSubmitterPropsSchema.safeParse(validProps);
      expect(result.success).to.be.true;
      if (result.success) {
        expect(result.data.accountAddress).to.equal(ADDRESS_MOCK);
      }
    });
  });
  describe('EvmAccessManagerSubmitterPropsSchema', () => {
    const CALLER_MOCK: Address = '0x9876543210987654321098765432109876543210';

    const validCases: Array<{
      name: string;
      props: EvmAccessManagerSubmitterProps;
    }> = [
      {
        name: 'minimal props',
        props: {
          type: TxSubmitterType.ACCESS_MANAGER,
          chain: CHAIN_MOCK,
          accessManagerAddress: ADDRESS_MOCK,
          proposerSubmitter: {
            type: TxSubmitterType.JSON_RPC,
            chain: CHAIN_MOCK,
          },
        },
      },
      {
        name: 'props with caller',
        props: {
          type: TxSubmitterType.ACCESS_MANAGER,
          chain: CHAIN_MOCK,
          accessManagerAddress: ADDRESS_MOCK,
          caller: CALLER_MOCK,
          proposerSubmitter: {
            type: TxSubmitterType.GNOSIS_SAFE,
            chain: CHAIN_MOCK,
            safeAddress: CALLER_MOCK,
          },
        },
      },
      {
        name: 'props with a nested interchain account proposer',
        props: {
          type: TxSubmitterType.ACCESS_MANAGER,
          chain: CHAIN_MOCK,
          accessManagerAddress: ADDRESS_MOCK,
          proposerSubmitter: {
            type: TxSubmitterType.INTERCHAIN_ACCOUNT,
            chain: 'arbitrum',
            destinationChain: CHAIN_MOCK,
            owner: CALLER_MOCK,
            internalSubmitter: {
              type: TxSubmitterType.JSON_RPC,
              chain: 'arbitrum',
            },
          },
        },
      },
    ];

    for (const { name, props } of validCases) {
      it(`should parse ${name}`, () => {
        const result = EvmAccessManagerSubmitterPropsSchema.safeParse(props);
        expect(result.success).to.be.true;
        assert(result.success, 'Expected parsing to succeed');
        expect(result.data).to.deep.equal(props);
      });
    }

    it('should fail parsing an invalid accessManagerAddress', () => {
      const result = EvmAccessManagerSubmitterPropsSchema.safeParse({
        type: TxSubmitterType.ACCESS_MANAGER,
        chain: CHAIN_MOCK,
        accessManagerAddress: INVALID_ADDRESS,
        proposerSubmitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_MOCK,
        },
      });
      expect(result.success).to.be.false;
    });

    it('should fail parsing an invalid caller', () => {
      const result = EvmAccessManagerSubmitterPropsSchema.safeParse({
        type: TxSubmitterType.ACCESS_MANAGER,
        chain: CHAIN_MOCK,
        accessManagerAddress: ADDRESS_MOCK,
        caller: INVALID_ADDRESS,
        proposerSubmitter: {
          type: TxSubmitterType.JSON_RPC,
          chain: CHAIN_MOCK,
        },
      });
      expect(result.success).to.be.false;
    });

    it('should fail parsing when the proposerSubmitter is missing', () => {
      const result = EvmAccessManagerSubmitterPropsSchema.safeParse({
        type: TxSubmitterType.ACCESS_MANAGER,
        chain: CHAIN_MOCK,
        accessManagerAddress: ADDRESS_MOCK,
      });
      expect(result.success).to.be.false;
    });
  });

  describe('RoutingSenderSubmitterPropsSchema', () => {
    const KEY_FORMATS: Array<{ protocol: string; key: Address }> = [
      { protocol: 'ethereum', key: ADDRESS_MOCK },
      {
        protocol: 'sealevel',
        key: 'E3xZh3zPEW6yjXtnRtbXQX8CHHNVhLY9sQpHw7ywGT4J',
      },
      {
        protocol: 'cosmos',
        key: 'hyp1jq304cthpx0lwhpqzrdjrcza559ukyy3sc4dw5',
      },
      {
        protocol: 'starknet',
        key: '0x49d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7',
      },
      {
        protocol: 'radix',
        key: 'account_rdx12xl2meqtelz47mwp3nzd72jkwyallg5yxr9hkc75ac4qztsxulfpew',
      },
      {
        protocol: 'aleo',
        key: 'aleo1rhgdu77hgyqd3xjj8ucu3jj9r2krwz6mnzyd80gncr5fxcwlh5rsvzp9px',
      },
      { protocol: 'tron', key: 'TJRabPrwbZy45sbavfcjinPJC18kjpRTv8' },
    ];

    function buildProps(key: Address): RoutingSenderSubmitterProps {
      return {
        type: TxSubmitterType.ROUTING_SENDER,
        chain: CHAIN_MOCK,
        submitters: {
          [key]: { type: TxSubmitterType.JSON_RPC, chain: CHAIN_MOCK },
        },
        fallbackSubmitter: {
          type: TxSubmitterType.GNOSIS_SAFE,
          chain: CHAIN_MOCK,
          safeAddress: ADDRESS_MOCK,
        },
      };
    }

    for (const { protocol, key } of KEY_FORMATS) {
      it(`should parse a ${protocol} sender key`, () => {
        const props = buildProps(key);
        const result = RoutingSenderSubmitterPropsSchema.safeParse(props);
        assert(result.success, 'Expected parsing to succeed');
        expect(result.data).to.deep.equal(props);
      });
    }

    it('should reject a key that is not an address, as an unquoted 0x key parses to in YAML', () => {
      const result = RoutingSenderSubmitterPropsSchema.safeParse(
        buildProps('1.0392900530713021e+47'),
      );
      assert(!result.success, 'Expected parsing to fail');
      const [issue] = result.error.issues;
      assert(issue.code === 'invalid_key', 'Expected an invalid key issue');
      expect(issue.issues.map(({ message }) => message)).to.deep.equal([
        'routingSender submitter keys must be addresses (quote 0x keys)',
      ]);
    });

    it('should fail parsing when the fallbackSubmitter is missing', () => {
      const result = RoutingSenderSubmitterPropsSchema.safeParse({
        type: TxSubmitterType.ROUTING_SENDER,
        chain: CHAIN_MOCK,
        submitters: {},
      });
      assert(!result.success, 'Expected parsing to fail');
      expect(result.error.issues.map(({ path }) => path)).to.deep.equal([
        ['fallbackSubmitter'],
      ]);
    });
  });

  describe('EvmIcaTxSubmitterPropsSchema', () => {
    const icaProps: EvmIcaTxSubmitterProps = {
      type: TxSubmitterType.INTERCHAIN_ACCOUNT,
      chain: CHAIN_MOCK,
      destinationChain: 'arbitrum',
      owner: ADDRESS_MOCK,
      refundAddress: '0x9876543210987654321098765432109876543210',
      internalSubmitter: { type: TxSubmitterType.JSON_RPC, chain: CHAIN_MOCK },
    };

    it('should parse and retain refundAddress when provided', () => {
      const result = EvmIcaTxSubmitterPropsSchema.safeParse(icaProps);
      expect(result.success).to.be.true;
      assert(result.success, 'Expected parsing to succeed');
      expect(result.data.refundAddress).to.equal(icaProps.refundAddress);
    });

    it('should fail parsing an invalid refundAddress', () => {
      const result = EvmIcaTxSubmitterPropsSchema.safeParse({
        type: icaProps.type,
        chain: icaProps.chain,
        destinationChain: icaProps.destinationChain,
        owner: icaProps.owner,
        refundAddress: INVALID_ADDRESS,
        internalSubmitter: icaProps.internalSubmitter,
      });
      expect(result.success).to.be.false;
    });
  });
});
