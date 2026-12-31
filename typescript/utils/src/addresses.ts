import { fromBech32, normalizeBech32, toBech32 } from '@cosmjs/encoding';
import { PublicKey } from '@solana/web3.js';
import { bech32m } from 'bech32';
import bs58 from 'bs58';
import { Wallet, utils as ethersUtils } from 'ethers';
import {
  addAddressPadding,
  encode,
  num,
  validateAndParseAddress,
} from 'starknet';

import { isNullish } from './typeof.js';
import { Address, HexString, ProtocolType } from './types.js';
import { assert } from './validation.js';

const EVM_ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;
const SEALEVEL_ADDRESS_REGEX = /^[a-zA-Z0-9]{36,44}$/;
const COSMOS_NATIVE_ADDRESS_REGEX = /^(0x)?[0-9a-fA-F]{64}$/;
const STARKNET_ADDRESS_REGEX = /^(0x)?[0-9a-fA-F]{63,64}$/;
const RADIX_ADDRESS_REGEX =
  /^(account|component)_(rdx|loc|sim|tdx_[\d]_)[a-z0-9]{55}$/;
const ALEO_ADDRESS_REGEX =
  /^([a-z0-9_]+\.aleo\/aleo1[a-z0-9]{58}|aleo1[a-z0-9]{58})$/;
const TRON_ADDRESS_REGEX = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

const HEX_BYTES32_REGEX = /^0x[a-fA-F0-9]{64}$/;

// https://github.com/cosmos/cosmos-sdk/blob/84c33215658131d87daf3c629e909e12ed9370fa/types/coin.go#L601C17-L601C44
const COSMOS_DENOM_PATTERN = `[a-zA-Z][a-zA-Z0-9]{2,127}`;
// https://en.bitcoin.it/wiki/BIP_0173
const BECH32_ADDRESS_PATTERN = `[a-zA-Z]{1,83}1[qpzry9x8gf2tvdw0s3jn54khce6mua7l]{38,58}`;
const COSMOS_ADDRESS_REGEX = new RegExp(`^${BECH32_ADDRESS_PATTERN}$`);
const IBC_DENOM_REGEX = new RegExp(`^ibc/([A-Fa-f0-9]{64})$`);
const COSMOS_FACTORY_TOKEN_REGEX = new RegExp(
  `^factory/(${BECH32_ADDRESS_PATTERN})/${COSMOS_DENOM_PATTERN}$`,
);

const EVM_TX_HASH_REGEX = /^0x([A-Fa-f0-9]{64})$/;
const SEALEVEL_TX_HASH_REGEX = /^[a-zA-Z1-9]{88}$/;
const COSMOS_TX_HASH_REGEX = /^(0x)?[A-Fa-f0-9]{64}$/;
const STARKNET_TX_HASH_REGEX = /^(0x)?[0-9a-fA-F]{64}$/;
const RADIX_TX_HASH_REGEX = /^txid_(rdx|sim|tdx_[\d]_)[a-z0-9]{59}$/;
const ALEO_TX_HASH_REGEX = /^at1[a-z0-9]{58}$/;
const TRON_TX_HASH_REGEX = /^0x([A-Fa-f0-9]{64})$/;

const EVM_ZEROISH_ADDRESS_REGEX = /^(0x)?0*$/;
const SEALEVEL_ZEROISH_ADDRESS_REGEX = /^1+$/;
const COSMOS_ZEROISH_ADDRESS_REGEX = /^[a-z]{1,10}?1[0]+$/;
const COSMOS_NATIVE_ZEROISH_ADDRESS_REGEX = /^(0x)?0*$/;
const STARKNET_ZEROISH_ADDRESS_REGEX = /^(0x)?0*$/;
const RADIX_ZEROISH_ADDRESS_REGEX = /^0*$/;
const ALEO_ZEROISH_ADDRESS_REGEX =
  /^(?:[a-z0-9_]+\.aleo\/)?aleo1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqq3ljyzc$/;
const TRON_ZEROISH_ADDRESS_REGEX = /^T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb$/;

export const ZERO_ADDRESS_HEX_32 =
  '0x0000000000000000000000000000000000000000000000000000000000000000';

export function isAddressEvm(address: Address) {
  return EVM_ADDRESS_REGEX.test(address);
}

export function isAddressSealevel(address: Address) {
  return SEALEVEL_ADDRESS_REGEX.test(address);
}

export function isAddressCosmos(address: Address) {
  return (
    COSMOS_ADDRESS_REGEX.test(address) ||
    IBC_DENOM_REGEX.test(address) ||
    COSMOS_FACTORY_TOKEN_REGEX.test(address)
  );
}

export function isAddressCosmosNative(address: Address) {
  return COSMOS_NATIVE_ADDRESS_REGEX.test(address);
}

export function isCosmosIbcDenomAddress(address: Address): boolean {
  return IBC_DENOM_REGEX.test(address);
}

export function isAddressStarknet(address: Address) {
  try {
    return (
      STARKNET_ADDRESS_REGEX.test(address) && !!validateAndParseAddress(address)
    );
  } catch {
    return false;
  }
}

export function isAddressRadix(address: Address) {
  return RADIX_ADDRESS_REGEX.test(address);
}

export function isAddressAleo(address: Address) {
  return ALEO_ADDRESS_REGEX.test(address);
}

export function isAddressTron(address: Address) {
  return TRON_ADDRESS_REGEX.test(address);
}

export function getAddressProtocolType(address: Address) {
  if (!address) return undefined;
  if (isAddressEvm(address)) {
    return ProtocolType.Ethereum;
  } else if (isAddressAleo(address)) {
    return ProtocolType.Aleo;
  } else if (isAddressTron(address)) {
    return ProtocolType.Tron;
  } else if (isAddressCosmos(address)) {
    return ProtocolType.Cosmos;
  } else if (isAddressCosmosNative(address)) {
    return ProtocolType.CosmosNative;
  } else if (isAddressSealevel(address)) {
    return ProtocolType.Sealevel;
  } else if (isAddressStarknet(address)) {
    return ProtocolType.Starknet;
  } else if (isAddressRadix(address)) {
    return ProtocolType.Radix;
  } else {
    return undefined;
  }
}

export function isAddress(address: Address) {
  return !!getAddressProtocolType(address);
}

function routeAddressUtil<T>(
  fns: Partial<Record<ProtocolType, (param: string) => T>>,
  param: string,
  fallback?: T,
  protocol?: ProtocolType,
) {
  protocol ||= getAddressProtocolType(param);
  if (protocol && fns[protocol]) return fns[protocol]!(param);
  else if (!isNullish(fallback)) return fallback;
  else throw new Error(`Unsupported protocol ${protocol}`);
}

// Slower than isAddressEvm above but actually validates content and checksum
export function isValidAddressEvm(address: Address) {
  // Need to catch because ethers' isAddress throws in some cases (bad checksum)
  try {
    const isValid = address && ethersUtils.isAddress(address);
    return !!isValid;
  } catch {
    return false;
  }
}

// Slower than isAddressSealevel above but actually validates content and checksum
export function isValidAddressSealevel(address: Address) {
  try {
    const isValid = address && new PublicKey(address).toBase58();
    return !!isValid;
  } catch {
    return false;
  }
}

// Slower than isAddressCosmos above but actually validates content and checksum
export function isValidAddressCosmos(address: Address) {
  try {
    const isValid =
      address &&
      (IBC_DENOM_REGEX.test(address) ||
        COSMOS_FACTORY_TOKEN_REGEX.test(address) ||
        fromBech32(address));
    return !!isValid;
  } catch {
    return false;
  }
}

export function isValidAddressStarknet(address: Address) {
  try {
    return (
      !!address &&
      STARKNET_ADDRESS_REGEX.test(address) &&
      !!validateAndParseAddress(address)
    );
  } catch {
    return false;
  }
}

export function isValidAddressRadix(address: Address) {
  try {
    const isValid = address && RADIX_ADDRESS_REGEX.test(address);
    return !!isValid;
  } catch {
    return false;
  }
}

export function isValidAddressAleo(address: Address) {
  try {
    const isValid = address && ALEO_ADDRESS_REGEX.test(address);
    return !!isValid;
  } catch {
    return false;
  }
}

export function isValidAddressTron(address: Address) {
  try {
    // Tron is EVM-compatible, so accept both Tron base58 (T...) and EVM hex (0x...) formats
    const isValid =
      address &&
      (TRON_ADDRESS_REGEX.test(address) || isValidAddressEvm(address));
    return !!isValid;
  } catch {
    return false;
  }
}

export function isValidAddress(address: Address, protocol?: ProtocolType) {
  return routeAddressUtil(
    {
      [ProtocolType.Ethereum]: isValidAddressEvm,
      [ProtocolType.Sealevel]: isValidAddressSealevel,
      [ProtocolType.Cosmos]: isValidAddressCosmos,
      [ProtocolType.CosmosNative]: isValidAddressCosmos,
      [ProtocolType.Starknet]: isValidAddressStarknet,
      [ProtocolType.Radix]: isValidAddressRadix,
      [ProtocolType.Aleo]: isValidAddressAleo,
      [ProtocolType.Tron]: isValidAddressTron,
    },
    address,
    false,
    protocol,
  );
}

export function normalizeAddressEvm(address: Address) {
  if (isZeroishAddress(address)) return address;
  try {
    // Lowercase first so getAddress always recomputes the EIP-55 checksum
    // instead of verifying the caller-supplied casing. A correctly-shaped
    // address with a bad mixed-case checksum is then canonicalized rather than
    // throwing (which otherwise surfaces deep inside ethers, e.g. mid ICA
    // submission after deploys have already run).
    return ethersUtils.getAddress(address.toLowerCase());
  } catch {
    return address;
  }
}

export function normalizeAddressSealevel(address: Address) {
  if (isZeroishAddress(address)) return address;
  try {
    return new PublicKey(address).toBase58();
  } catch {
    return address;
  }
}

export function normalizeAddressCosmos(address: Address) {
  if (isZeroishAddress(address)) return address;
  try {
    return normalizeBech32(address);
  } catch {
    return address;
  }
}

export function normalizeAddressStarknet(address: Address) {
  if (isZeroishAddress(address)) return address;
  try {
    return validateAndParseAddress(address);
  } catch {
    return address;
  }
}

export function normalizeAddressRadix(address: Address) {
  return address;
}

export function normalizeAddressAleo(address: Address) {
  return address;
}

export function normalizeAddressTron(address: Address) {
  return address;
}

export function normalizeAddress(address: Address, protocol?: ProtocolType) {
  return routeAddressUtil(
    {
      [ProtocolType.Ethereum]: normalizeAddressEvm,
      [ProtocolType.Sealevel]: normalizeAddressSealevel,
      [ProtocolType.Cosmos]: normalizeAddressCosmos,
      [ProtocolType.CosmosNative]: normalizeAddressCosmos,
      [ProtocolType.Starknet]: normalizeAddressStarknet,
      [ProtocolType.Radix]: normalizeAddressRadix,
      [ProtocolType.Aleo]: normalizeAddressAleo,
      [ProtocolType.Tron]: normalizeAddressTron,
    },
    address,
    address,
    protocol,
  );
}

export function eqAddressEvm(a1: Address, a2: Address) {
  // Normalization recomputes the checksum from lowercase hex. For two
  // full EVM addresses the casing adds no information to equality.
  if (isAddressEvm(a1) && isAddressEvm(a2)) {
    return a1.toLowerCase() === a2.toLowerCase();
  }
  return normalizeAddressEvm(a1) === normalizeAddressEvm(a2);
}

export function eqAddressSol(a1: Address, a2: Address) {
  // Base58 has one spelling per byte sequence. Invalid strings were
  // already returned unchanged by normalizeAddressSealevel.
  return a1 === a2;
}

export function eqAddressCosmos(a1: Address, a2: Address) {
  return normalizeAddressCosmos(a1) === normalizeAddressCosmos(a2);
}

export function eqAddressStarknet(a1: Address, a2: Address) {
  return normalizeAddressStarknet(a1) === normalizeAddressStarknet(a2);
}

export function eqAddressRadix(a1: Address, a2: Address) {
  return normalizeAddressRadix(a1) === normalizeAddressRadix(a2);
}

export function eqAddressAleo(a1: Address, a2: Address) {
  return normalizeAddressAleo(a1) === normalizeAddressAleo(a2);
}
export function eqAddressTron(a1: Address, a2: Address) {
  return normalizeAddressTron(a1) === normalizeAddressTron(a2);
}

const addressComparators = {
  [ProtocolType.Ethereum]: eqAddressEvm,
  [ProtocolType.Sealevel]: eqAddressSol,
  [ProtocolType.Cosmos]: eqAddressCosmos,
  [ProtocolType.CosmosNative]: eqAddressCosmos,
  [ProtocolType.Starknet]: eqAddressStarknet,
  [ProtocolType.Radix]: eqAddressRadix,
  [ProtocolType.Aleo]: eqAddressAleo,
  [ProtocolType.Tron]: eqAddressTron,
};

export function eqAddress(a1: Address, a2: Address) {
  const protocol = getAddressProtocolType(a1);
  if (!protocol || protocol !== getAddressProtocolType(a2)) return false;
  return addressComparators[protocol](a1, a2);
}

export function isValidTransactionHashEvm(input: string) {
  return EVM_TX_HASH_REGEX.test(input);
}

export function isValidTransactionHashSealevel(input: string) {
  return SEALEVEL_TX_HASH_REGEX.test(input);
}

export function isValidTransactionHashCosmos(input: string) {
  return COSMOS_TX_HASH_REGEX.test(input);
}

export function isValidTransactionHashStarknet(input: string) {
  return STARKNET_TX_HASH_REGEX.test(input);
}

export function isValidTransactionHashRadix(input: string) {
  return RADIX_TX_HASH_REGEX.test(input);
}

export function isValidTransactionHashAleo(input: string) {
  return ALEO_TX_HASH_REGEX.test(input);
}

export function isValidTransactionHashTron(input: string) {
  return TRON_TX_HASH_REGEX.test(input);
}

export function isValidTransactionHash(input: string, protocol: ProtocolType) {
  if (protocol === ProtocolType.Ethereum) {
    return isValidTransactionHashEvm(input);
  } else if (protocol === ProtocolType.Sealevel) {
    return isValidTransactionHashSealevel(input);
  } else if (protocol === ProtocolType.Cosmos) {
    return isValidTransactionHashCosmos(input);
  } else if (protocol === ProtocolType.CosmosNative) {
    return isValidTransactionHashCosmos(input);
  } else if (protocol === ProtocolType.Starknet) {
    return isValidTransactionHashStarknet(input);
  } else if (protocol === ProtocolType.Radix) {
    return isValidTransactionHashRadix(input);
  } else if (protocol === ProtocolType.Aleo) {
    return isValidTransactionHashAleo(input);
  } else if (protocol === ProtocolType.Tron) {
    return isValidTransactionHashTron(input);
  } else {
    return false;
  }
}

/**
 * Returns true if the address is effectively not set: undefined, null, empty string, or a known zero address pattern.
 */
export function isEmptyAddress(address: Address | undefined | null): boolean {
  return !address || isZeroishAddress(address);
}

export function isZeroishAddressEvm(address: Address) {
  return EVM_ZEROISH_ADDRESS_REGEX.test(address);
}

export function isZeroishAddress(address: Address) {
  return (
    isZeroishAddressEvm(address) ||
    SEALEVEL_ZEROISH_ADDRESS_REGEX.test(address) ||
    COSMOS_ZEROISH_ADDRESS_REGEX.test(address) ||
    COSMOS_NATIVE_ZEROISH_ADDRESS_REGEX.test(address) ||
    STARKNET_ZEROISH_ADDRESS_REGEX.test(address) ||
    RADIX_ZEROISH_ADDRESS_REGEX.test(address) ||
    ALEO_ZEROISH_ADDRESS_REGEX.test(address) ||
    TRON_ZEROISH_ADDRESS_REGEX.test(address)
  );
}

/**
 * Compares two optional addresses, treating undefined and zeroish addresses as equivalent.
 * Useful for comparing optional contract addresses (ISM, hooks, etc.) where both
 * undefined and zero address mean "not set" or "use default".
 *
 * @param a1 First address (can be undefined)
 * @param a2 Second address (can be undefined)
 * @param eqFn Protocol-specific address equality function (e.g., eqAddressEvm, eqAddressRadix)
 * @returns true if addresses are equivalent (both unset/zeroish or both set to same address)
 */
export function eqOptionalAddress(
  a1: Address | undefined,
  a2: Address | undefined,
  eqFn: (a1: Address, a2: Address) => boolean,
): boolean {
  const formatAddress = (addr?: Address) =>
    !addr || isZeroishAddress(addr) ? undefined : addr;

  const normalized1 = formatAddress(a1);
  const normalized2 = formatAddress(a2);

  // Both undefined/zeroish or same string
  if (normalized1 === normalized2) return true;

  // One is undefined/zeroish, other is not
  if (!normalized1 || !normalized2) return false;

  // Both are real addresses, use protocol-specific comparison
  return eqFn(normalized1, normalized2);
}

export function shortenAddress(address: Address, capitalize?: boolean) {
  if (!address) return '';
  if (address.length < 8) return address;
  const normalized = normalizeAddress(address);
  const shortened =
    normalized.substring(0, 5) +
    '...' +
    normalized.substring(normalized.length - 4);
  return capitalize ? capitalizeAddress(shortened) : shortened;
}

export function capitalizeAddress(address: Address) {
  if (address.startsWith('0x'))
    return '0x' + address.substring(2).toUpperCase();
  else return address.toUpperCase();
}

export function addressToBytes32Evm(address: Address): string {
  return ethersUtils
    .hexZeroPad(ethersUtils.hexStripZeros(address), 32)
    .toLowerCase();
}

// For EVM addresses only, kept for backwards compatibility and convenience
export function bytes32ToAddress(bytes32: HexString): Address {
  return ethersUtils.getAddress(bytes32.slice(-40));
}

export function addressToBytesEvm(address: Address): Uint8Array {
  const addrBytes32 = addressToBytes32Evm(address);
  return new Uint8Array(Buffer.from(strip0x(addrBytes32), 'hex'));
}

export function addressToBytesSol(address: Address): Uint8Array {
  return new PublicKey(address).toBytes();
}

export function addressToBytesCosmos(address: Address): Uint8Array {
  return fromBech32(address).data;
}

export function addressToBytesCosmosNative(address: Address): Uint8Array {
  return new Uint8Array(Buffer.from(strip0x(address), 'hex'));
}

export function addressToBytesStarknet(address: Address): Uint8Array {
  const normalizedAddress = normalizeAddressStarknet(address);
  return num.hexToBytes(normalizedAddress);
}

export function addressToBytesRadix(address: Address): Uint8Array {
  let byteArray = new Uint8Array(
    bech32m.fromWords(bech32m.decode(address).words),
  );

  // Ensure the byte array is 32 bytes long, padding from the left if necessary
  if (byteArray.length < 32) {
    const paddedArray = new Uint8Array(32);
    paddedArray.set(byteArray, 32 - byteArray.length);
    byteArray = paddedArray;
  }

  return byteArray;
}

export function addressToBytesAleo(address: Address): Uint8Array {
  let aleoAddress = address;

  if (address.includes('/')) {
    aleoAddress = address.split('/')[1];
  }
  return new Uint8Array(bech32m.fromWords(bech32m.decode(aleoAddress).words));
}

export function addressToBytesTron(address: Address): Uint8Array {
  const decoded = bs58.decode(address);
  const payload = decoded.slice(0, -4);
  return new Uint8Array(payload.slice(1)); // strip 0x41 prefix
}

export function addressToBytes(
  address: Address,
  protocol?: ProtocolType,
): Uint8Array {
  const bytes = routeAddressUtil(
    {
      [ProtocolType.Ethereum]: addressToBytesEvm,
      [ProtocolType.Sealevel]: addressToBytesSol,
      [ProtocolType.Cosmos]: addressToBytesCosmos,
      [ProtocolType.CosmosNative]: addressToBytesCosmosNative,
      [ProtocolType.Starknet]: addressToBytesStarknet,
      [ProtocolType.Radix]: addressToBytesRadix,
      [ProtocolType.Aleo]: addressToBytesAleo,
      [ProtocolType.Tron]: addressToBytesTron,
    },
    address,
    new Uint8Array(),
    protocol,
  );
  assert(
    bytes.length && !bytes.every((b) => b == 0),
    'address bytes must not be empty',
  );
  return bytes;
}

export function addressToByteHexString(
  address: string,
  protocol?: ProtocolType,
) {
  return ensure0x(
    Buffer.from(addressToBytes(address, protocol)).toString('hex'),
  );
}

export function addressToBytes32(
  address: Address,
  protocol?: ProtocolType,
): string {
  // If the address is already bytes32, just return, avoiding a regression
  // where an already bytes32 address cannot be categorized as a protocol address.
  if (HEX_BYTES32_REGEX.test(ensure0x(address))) return ensure0x(address);

  const bytes = addressToBytes(address, protocol);
  return bytesToBytes32(bytes);
}

export function bytesToBytes32(bytes: Uint8Array): string {
  if (bytes.length > 32) {
    throw new Error('bytes must be 32 bytes or less');
  }
  // This 0x-prefixes the hex string
  return ethersUtils.hexZeroPad(
    ensure0x(Buffer.from(bytes).toString('hex')),
    32,
  );
}

// Pad bytes to a certain length, padding with 0s at the start
export function padBytesToLength(bytes: Uint8Array, length: number) {
  if (bytes.length > length) {
    throw new Error(`bytes must be ${length} bytes or less`);
  }
  const padded = new Uint8Array(length);
  padded.set(bytes, length - bytes.length);
  return padded;
}

export function bytesToAddressEvm(bytes: Uint8Array): Address {
  return bytes32ToAddress(Buffer.from(bytes).toString('hex'));
}

export function bytesToAddressSol(bytes: Uint8Array): Address {
  return new PublicKey(bytes).toBase58();
}

export function bytesToAddressCosmos(
  bytes: Uint8Array,
  prefix: string,
): Address {
  if (!prefix) throw new Error('Prefix required for Cosmos address');
  return toBech32(prefix, bytes);
}

export function bytesToAddressCosmosNative(
  bytes: Uint8Array,
  prefix: string,
): Address {
  if (!prefix) throw new Error('Prefix required for Cosmos Native address');

  // if the bytes are of length 32 we have to check if the bytes are a cosmos
  // native account address or an ID from the hyperlane cosmos module. A cosmos
  // native account address is padded with 12 bytes in front.
  if (bytes.length === 32) {
    if (bytes.slice(0, 12).every((b) => !b)) {
      // since the first 12 bytes are empty we know it is an account address
      return toBech32(prefix, bytes.slice(12));
    }
    // else it is an ID from the hyperlane cosmos module and we just need
    // to represent the bytes in hex
    return ensure0x(Buffer.from(bytes).toString('hex'));
  }

  return toBech32(prefix, bytes);
}

export function bytesToAddressStarknet(bytes: Uint8Array): Address {
  const hexString = encode.buf2hex(bytes);
  return addAddressPadding(hexString);
}

export function bytesToAddressRadix(
  bytes: Uint8Array,
  prefix: string,
): Address {
  if (!prefix) throw new Error('Prefix required for Radix address');
  // If the bytes array is larger than or equal to 30 bytes, take the last 30 bytes
  // Otherwise, pad with zeros from the left up to 30 bytes
  if (bytes.length >= 30) {
    bytes = bytes.slice(bytes.length - 30);
  } else {
    const paddedBytes = new Uint8Array(30);
    paddedBytes.set(bytes, 30 - bytes.length);
    bytes = paddedBytes;
  }

  return bech32m.encode(prefix, bech32m.toWords(bytes));
}

export function bytesToAddressAleo(bytes: Uint8Array): Address {
  return bech32m.encode('aleo', bech32m.toWords(bytes));
}

export function bytesToAddressTron(bytes: Uint8Array): Address {
  let payload20: Uint8Array;

  if (bytes.length === 32) payload20 = bytes.slice(12);
  else if (bytes.length === 21 && bytes[0] === 0x41) payload20 = bytes.slice(1);
  else if (bytes.length === 20) payload20 = bytes;
  else throw new Error(`Invalid Tron address byte length: ${bytes.length}`);

  const addressBytes = new Uint8Array([0x41, ...payload20]);

  const hash1 = ethersUtils.arrayify(ethersUtils.sha256(addressBytes));
  const hash2 = ethersUtils.arrayify(ethersUtils.sha256(hash1));
  const checksum = hash2.slice(0, 4);

  const finalBytes = new Uint8Array(addressBytes.length + 4);
  finalBytes.set(addressBytes);
  finalBytes.set(checksum, addressBytes.length);

  return bs58.encode(finalBytes);
}

/**
 * Formats raw bytes into a protocol-specific address string.
 *
 * Performs no validation: zero-byte input formats to the protocol's
 * zero-address (e.g. 20 zero bytes for Ethereum → `0x00...00`). Callers
 * that decode stored data (explorer, CLI display, debug printouts) rely
 * on this. Zero-address rejection during transfer construction lives at
 * `addressToBytes` and `WarpCore.validateRecipient`.
 */
export function bytesToProtocolAddress(
  bytes: Uint8Array,
  toProtocol: ProtocolType,
  prefix?: string,
) {
  if (toProtocol === ProtocolType.Ethereum) {
    return bytesToAddressEvm(bytes);
  } else if (toProtocol === ProtocolType.Sealevel) {
    return bytesToAddressSol(bytes);
  } else if (toProtocol === ProtocolType.Cosmos) {
    return bytesToAddressCosmos(bytes, prefix!);
  } else if (toProtocol === ProtocolType.CosmosNative) {
    return bytesToAddressCosmosNative(bytes, prefix!);
  } else if (toProtocol === ProtocolType.Starknet) {
    return bytesToAddressStarknet(bytes);
  } else if (toProtocol === ProtocolType.Radix) {
    return bytesToAddressRadix(bytes, prefix!);
  } else if (toProtocol === ProtocolType.Aleo) {
    return bytesToAddressAleo(bytes);
  } else if (toProtocol === ProtocolType.Tron) {
    return bytesToAddressTron(bytes);
  } else {
    throw new Error(`Unsupported protocol for address ${toProtocol}`);
  }
}

export function convertToProtocolAddress(
  address: string,
  protocol: ProtocolType,
  prefix?: string,
) {
  const currentProtocol = getAddressProtocolType(address);
  if (!currentProtocol)
    throw new Error(`Unknown address protocol for ${address}`);
  if (currentProtocol === protocol) return address;
  const addressBytes = addressToBytes(address, currentProtocol);
  return bytesToProtocolAddress(addressBytes, protocol, prefix);
}

export function ensure0x(hexstr: string) {
  return hexstr.startsWith('0x') ? hexstr : `0x${hexstr}`;
}

export function strip0x(hexstr: string) {
  return hexstr.startsWith('0x') ? hexstr.slice(2) : hexstr;
}

export function isPrivateKeyEvm(privateKey: string): boolean {
  try {
    return new Wallet(privateKey).privateKey === privateKey;
  } catch {
    throw new Error('Provided Private Key is not EVM compatible!');
  }
}

export function hexToBech32mPrefix(hex: string, prefix: string, length = 32) {
  let bytes = addressToBytes(hex);
  bytes = bytes.slice(bytes.length - length);
  return bech32m.encode(prefix, bech32m.toWords(bytes));
}

export function hexToRadixCustomPrefix(
  hex: string,
  module: string,
  prefix?: string,
  length = 32,
) {
  prefix = prefix || 'account_rdx';
  prefix = prefix.replace('account', module);
  return hexToBech32mPrefix(hex, prefix, length);
}
