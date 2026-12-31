import { expect } from 'chai';

import {
  addressToBytes,
  addressToBytes32,
  bytesToProtocolAddress,
  eqAddress,
  eqAddressEvm,
  eqAddressSol,
  isAddressStarknet,
  isValidAddressStarknet,
  isZeroishAddress,
  isZeroishAddressEvm,
  normalizeAddressEvm,
  padBytesToLength,
} from './addresses.js';
import { ProtocolType } from './types.js';

const ETH_ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const ETH_NON_ZERO_ADDR = '0x0000000000000000000000000000000000000001';
const COS_ZERO_ADDR = 'cosmos1000';
const COS_NON_ZERO_ADDR =
  'neutron1jyyjd3x0jhgswgm6nnctxvzla8ypx50tew3ayxxwkrjfxhvje6kqzvzudq';
const COSMOS_PREFIX = 'neutron';
const COSMOS_NATIVE_ZERO_ADDR =
  '0x0000000000000000000000000000000000000000000000000000000000000000';
const COSMOS_NATIVE_NON_ZERO_ADDR =
  '0x726f757465725f61707000000000000000000000000000010000000000000000';
const SOL_ZERO_ADDR = '111111';
const SOL_NON_ZERO_ADDR = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
const STARKNET_ZERO_ADDR =
  '0x0000000000000000000000000000000000000000000000000000000000000000';
const STARKNET_NON_ZERO_ADDR =
  '0x0000000000000000000000000000000000000000000000000000000000000001';
const STARKNET_ADDRESSES = [
  // 65 characters (0x + 63 hex chars)
  '0x5ab3ac43afd012da5037f72691f9791a9fd610900c0a1d6c18d41367aee9a53',
  // 66 characters (0x + 64 hex chars)
  '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7',
  // 63 characters (no 0x prefix)
  '5ab3ac43afd012da5037f72691f9791a9fd610900c0a1d6c18d41367aee9a53',
  // 64 characters (no 0x prefix)
  '049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7',
];

// TODO increase address utility test coverage
describe('Address utilities', () => {
  it('compares EVM addresses independently of checksum casing', () => {
    const lower = '0x' + 'ab'.repeat(20);
    const mixed = lower.replace('ab', 'Ab');
    expect(eqAddress(mixed, lower)).to.be.true;
    expect(eqAddressEvm(mixed, normalizeAddressEvm(lower))).to.be.true;
    expect(eqAddressEvm(mixed, lower.replace('ab', 'ac'))).to.be.false;
    expect(eqAddressEvm(ETH_ZERO_ADDR, ETH_NON_ZERO_ADDR)).to.be.false;
  });

  it('keeps normalization rules for nonstandard EVM inputs', () => {
    const bare = 'ab'.repeat(20);
    expect(eqAddressEvm(bare, '0x' + bare)).to.be.true;
    expect(eqAddressEvm('0xAb', '0xab')).to.be.false;
    expect(eqAddressEvm('0x0', ETH_ZERO_ADDR)).to.be.false;
  });

  it('keeps Sealevel comparisons case sensitive and unknown protocols unequal', () => {
    expect(eqAddress(SOL_NON_ZERO_ADDR, SOL_NON_ZERO_ADDR)).to.be.true;
    expect(eqAddress(SOL_NON_ZERO_ADDR, SOL_NON_ZERO_ADDR.toLowerCase())).to.be
      .false;
    expect(eqAddressSol('111', '1111')).to.be.false;
    expect(eqAddressSol('invalid', 'invalid')).to.be.true;
    expect(eqAddress('invalid', 'invalid')).to.be.false;
    expect(eqAddress(ETH_NON_ZERO_ADDR, SOL_NON_ZERO_ADDR)).to.be.false;
  });

  describe('isZeroishAddress', () => {
    it('Identifies 0-ish addresses', () => {
      expect(isZeroishAddress('0x')).to.be.true;
      expect(isZeroishAddress(ETH_ZERO_ADDR)).to.be.true;
      expect(isZeroishAddress(COS_ZERO_ADDR)).to.be.true;
      expect(isZeroishAddress(COSMOS_NATIVE_ZERO_ADDR)).to.be.true;
      expect(isZeroishAddress(SOL_ZERO_ADDR)).to.be.true;
      expect(isZeroishAddress(STARKNET_ZERO_ADDR)).to.be.true;
    });
    it('Identifies non-0-ish addresses', () => {
      expect(isZeroishAddress(ETH_NON_ZERO_ADDR)).to.be.false;
      expect(isZeroishAddress(COS_NON_ZERO_ADDR)).to.be.false;
      expect(isZeroishAddress(COSMOS_NATIVE_NON_ZERO_ADDR)).to.be.false;
      expect(isZeroishAddress(SOL_NON_ZERO_ADDR)).to.be.false;
      expect(isZeroishAddress(STARKNET_NON_ZERO_ADDR)).to.be.false;
    });
  });

  describe('isZeroishAddressEvm', () => {
    it('Identifies EVM 0-ish addresses', () => {
      expect(isZeroishAddressEvm('0x')).to.be.true;
      expect(isZeroishAddressEvm(ETH_ZERO_ADDR)).to.be.true;
      expect(isZeroishAddressEvm(COSMOS_NATIVE_ZERO_ADDR)).to.be.true;
    });

    it('Rejects non-hex 0-ish addresses', () => {
      expect(isZeroishAddressEvm(COS_ZERO_ADDR)).to.be.false;
      expect(isZeroishAddressEvm(SOL_ZERO_ADDR)).to.be.false;
      expect(isZeroishAddressEvm(STARKNET_ZERO_ADDR)).to.be.true;
    });
  });

  describe('addressToBytes', () => {
    it('Converts addresses to bytes', () => {
      expect(addressToBytes(ETH_NON_ZERO_ADDR).length).to.equal(32);
      expect(addressToBytes(STARKNET_NON_ZERO_ADDR).length).to.equal(32);
    });
    it('Rejects zeroish addresses', () => {
      expect(() => addressToBytes(ETH_ZERO_ADDR)).to.throw(Error);
      expect(() => addressToBytes(COS_ZERO_ADDR)).to.throw(Error);
      expect(() => addressToBytes(COSMOS_NATIVE_ZERO_ADDR)).to.throw(Error);
      expect(() => addressToBytes(SOL_ZERO_ADDR)).to.throw(Error);
      expect(() => addressToBytes(STARKNET_ZERO_ADDR)).to.throw(Error);
    });
  });

  describe('padBytesToLength', () => {
    it('Pads bytes to a given length', () => {
      const bytes = new Uint8Array([1, 2, 3]);
      expect(Array.from(padBytesToLength(bytes, 5))).to.deep.equal([
        0, 0, 1, 2, 3,
      ]);
    });
    it('Rejects bytes that exceed the target length', () => {
      const bytes = new Uint8Array([1, 2, 3]);
      expect(() => padBytesToLength(bytes, 2)).to.throw(Error);
    });
  });

  describe('bytesToProtocolAddress', () => {
    it('Converts bytes to address', () => {
      expect(
        bytesToProtocolAddress(
          addressToBytes(ETH_NON_ZERO_ADDR),
          ProtocolType.Ethereum,
        ),
      ).to.equal(ETH_NON_ZERO_ADDR);
      expect(
        bytesToProtocolAddress(
          addressToBytes(COSMOS_NATIVE_NON_ZERO_ADDR),
          ProtocolType.CosmosNative,
          COSMOS_PREFIX,
        ),
      ).to.equal(COSMOS_NATIVE_NON_ZERO_ADDR);
      expect(
        bytesToProtocolAddress(
          addressToBytes(STARKNET_NON_ZERO_ADDR),
          ProtocolType.Starknet,
        ),
      ).to.equal(STARKNET_NON_ZERO_ADDR);
    });
    it('Decodes all-zero bytes to the protocol zero address', () => {
      // Scraper / on-chain data sometimes carries zero-byte addresses (e.g.
      // unset destination_tx_sender). The decoder must format them rather
      // than throw, leaving zero-address rejection to the transfer
      // construction path (`addressToBytes`).
      expect(
        bytesToProtocolAddress(new Uint8Array(20), ProtocolType.Ethereum),
      ).to.equal(ETH_ZERO_ADDR);
      expect(
        bytesToProtocolAddress(new Uint8Array(32), ProtocolType.Starknet),
      ).to.equal(STARKNET_ZERO_ADDR);
      // Sealevel is the only converter that delegates to an external library
      // (`PublicKey` from `@solana/web3.js`). Lock in current behavior so a
      // future `web3.js` bump can't silently regress to throwing on zero bytes.
      expect(
        bytesToProtocolAddress(new Uint8Array(32), ProtocolType.Sealevel),
      ).to.equal('11111111111111111111111111111111');
      // Remaining converters: exact zero-byte output is protocol-specific
      // (bech32/bech32m of zero bytes is not the same as the placeholder
      // zero-address strings used elsewhere), so just assert "does not throw".
      expect(() =>
        bytesToProtocolAddress(
          new Uint8Array(20),
          ProtocolType.Cosmos,
          COSMOS_PREFIX,
        ),
      ).to.not.throw();
      expect(() =>
        bytesToProtocolAddress(
          new Uint8Array(32),
          ProtocolType.CosmosNative,
          COSMOS_PREFIX,
        ),
      ).to.not.throw();
      expect(() =>
        bytesToProtocolAddress(new Uint8Array(30), ProtocolType.Radix, 'rdx'),
      ).to.not.throw();
      expect(() =>
        bytesToProtocolAddress(new Uint8Array(32), ProtocolType.Aleo),
      ).to.not.throw();
      expect(() =>
        bytesToProtocolAddress(new Uint8Array(20), ProtocolType.Tron),
      ).to.not.throw();
    });
  });

  describe('isAddressStarknet', () => {
    it('Validates correct Starknet addresses', () => {
      for (const address of STARKNET_ADDRESSES) {
        expect(isAddressStarknet(address)).to.be.true;
      }
    });

    it('Rejects EVM addresses', () => {
      const evmAddress = '0x67C6390e8782b0B4F913f4dA99c065238Fb7DB30';
      expect(isAddressStarknet(evmAddress)).to.be.false;
    });

    it('Rejects addresses exceeding felt252 bounds', () => {
      const outOfBoundsAddress =
        '0x5ab3ac43afd012da5037f72691f9791a9fd610900c0a1d6c18d41367aee9a530';
      expect(isAddressStarknet(outOfBoundsAddress)).to.be.false;
    });
  });

  describe('addressToBytes32', () => {
    it('Converts a base58 Solana address to bytes32 hex', () => {
      // mZhPGteS36G7FhMTcRofLQU8ocBNAsGq7u8SKSHfL2X
      const solAddress = 'mZhPGteS36G7FhMTcRofLQU8ocBNAsGq7u8SKSHfL2X';
      const result = addressToBytes32(solAddress);
      expect(result).to.equal(
        '0x0b6a86806a0354c82b8f049eb75d9c97e370a6f0c0cfa15f47909c3fe1c8f794',
      );
    });
    it('Converts an EVM address to bytes32 hex', () => {
      const result = addressToBytes32(ETH_NON_ZERO_ADDR);
      expect(result).to.equal(
        '0x0000000000000000000000000000000000000000000000000000000000000001',
      );
    });
    it('Returns an already-bytes32 hex address unchanged', () => {
      const bytes32 =
        '0x0b6a86806a0354c82b8f049eb75d9c97e370a6f0c0cfa15f47909c3fe1c8f794';
      expect(addressToBytes32(bytes32)).to.equal(bytes32);
    });
  });

  describe('isValidAddressStarknet', () => {
    it('Validates correct Starknet addresses', () => {
      for (const address of STARKNET_ADDRESSES) {
        expect(isValidAddressStarknet(address)).to.be.true;
      }
    });

    it('Rejects EVM addresses', () => {
      const evmAddress = '0x67C6390e8782b0B4F913f4dA99c065238Fb7DB30';
      expect(isValidAddressStarknet(evmAddress)).to.be.false;
    });

    it('Rejects addresses exceeding felt252 bounds', () => {
      const outOfBoundsAddress =
        '0x5ab3ac43afd012da5037f72691f9791a9fd610900c0a1d6c18d41367aee9a530';
      expect(isValidAddressStarknet(outOfBoundsAddress)).to.be.false;
    });
  });

  describe('normalizeAddressEvm', () => {
    // Run-1 ICA strategy incident: correct hex digits, bad EIP-55 casing.
    const BAD_CHECKSUM = '0x3f13C1351aC66CA0f4827c607A94C93C82AD0913';
    const CANONICAL = '0x3f13C1351AC66ca0f4827c607a94c93c82AD0913';

    it('Canonicalizes an address with a bad EIP-55 checksum', () => {
      expect(normalizeAddressEvm(BAD_CHECKSUM)).to.equal(CANONICAL);
    });

    it('Canonicalizes an all-lowercase address', () => {
      expect(normalizeAddressEvm(CANONICAL.toLowerCase())).to.equal(CANONICAL);
    });

    it('Leaves an already-canonical address unchanged', () => {
      expect(normalizeAddressEvm(CANONICAL)).to.equal(CANONICAL);
    });

    it('Returns zeroish addresses unchanged', () => {
      expect(normalizeAddressEvm(ETH_ZERO_ADDR)).to.equal(ETH_ZERO_ADDR);
    });

    it('Returns non-EVM input unchanged', () => {
      expect(normalizeAddressEvm(SOL_NON_ZERO_ADDR)).to.equal(
        SOL_NON_ZERO_ADDR,
      );
    });
  });
});
