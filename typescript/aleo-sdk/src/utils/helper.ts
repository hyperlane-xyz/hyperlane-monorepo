import { TokenType } from '@hyperlane-xyz/provider-sdk/warp';
import {
  assert,
  isValidAddressAleo,
  isZeroishAddress,
  strip0x,
  toHexString,
} from '@hyperlane-xyz/utils';

import { type AnyAleoNetworkClient } from '../clients/base.js';
import { ALEO_NULL_ADDRESS } from '../constants.js';
import { ALEO_PROGRAMS, type AleoProgram } from '../programs.js';

import { AleoNetworkId, AleoTokenType } from './types.js';
import type { AleoSdk } from './provable.js';

const U128_SUFFIX_REGEX = /u128$/;
const FEE_ENABLED_PROGRAM_REGEX = /_v[23]\.aleo$/;

const skipSuffixes = JSON.parse(process.env['ALEO_SKIP_SUFFIXES'] || 'false');

export const MAINNET_PREFIX = 'hyp';
export const TESTNET_PREFIX = 'test_hyp';

export function getNetworkPrefix(aleoNetworkId: AleoNetworkId): string {
  return aleoNetworkId === AleoNetworkId.TESTNET
    ? TESTNET_PREFIX
    : MAINNET_PREFIX;
}

export const RETRY_ATTEMPTS = 10;
export const RETRY_DELAY_MS = 100;

export const SUFFIX_LENGTH_LONG = 6;
export const SUFFIX_LENGTH_SHORT = 3;

export { ALEO_NATIVE_DENOM, ALEO_NULL_ADDRESS } from '../constants.js';

export function formatAddress(address: string): string {
  return isZeroishAddress(address) ? '' : address;
}

export function fillArray(array: any[], length: number, fillValue: any): any[] {
  return array.length < length
    ? [...array, ...Array(length - array.length).fill(fillValue)]
    : array.slice(0, length);
}

export function arrayToPlaintext(array: string[]): string {
  return `[${array.join(',')}]`;
}

export function programIdToPlaintext(programId: string): string {
  const bytes = Array.from(programId).map((c) => `${c.charCodeAt(0)}u8`);
  return arrayToPlaintext(fillArray(bytes, 128, `0u8`));
}

export function getAddressFromProgramId(
  sdk: AleoSdk,
  programId: string,
): string {
  return sdk.Plaintext.fromString(programId).toString();
}

export function toAleoAddress(sdk: AleoSdk, programId: string): string {
  return `${programId}/${getAddressFromProgramId(sdk, programId)}`;
}

export function fromAleoAddress(aleoAddress: string): {
  programId: string;
  address: string;
} {
  if (!isValidAddressAleo(aleoAddress)) {
    throw new Error(`address ${aleoAddress} is no valid aleo address`);
  }

  const [programId, address]: (string | undefined)[] = aleoAddress.split('/');

  // If address is not defined, then it means that the address
  // does not have a programId prefix but it is still a valid aleo address
  // because it passed validation
  if (!address) {
    return {
      // FIXME, change this function return type signature to make it explicit
      // that the programId might not be found
      programId: '',
      address: aleoAddress,
    };
  }

  assert(programId, `address ${aleoAddress} has no program id`);

  return {
    programId,
    address,
  };
}

export function getProgramSuffix(address: string): string {
  let suffix = address;

  for (const prefix of [`${TESTNET_PREFIX}_`, `${MAINNET_PREFIX}_`]) {
    suffix = suffix.replaceAll(prefix, '');
  }

  for (const key of ALEO_PROGRAMS) {
    suffix = suffix.replaceAll(key, '');
  }

  suffix = suffix.replaceAll('.aleo', '');
  suffix = suffix.replaceAll('_', '');

  return suffix;
}

export function getProgramPrefix(programId: string): string {
  for (const programIdPrefix of [TESTNET_PREFIX, MAINNET_PREFIX]) {
    if (programId.startsWith(programIdPrefix)) {
      return programIdPrefix;
    }
  }

  throw new Error(`Provided program address did not include a valid prefix`);
}

export function getProgramIdFromSuffix(
  prefix: string,
  program: AleoProgram,
  suffix: string,
) {
  if (skipSuffixes || !suffix) {
    return `${prefix}_${program}.aleo`;
  }

  return `${prefix}_${program}_${suffix}.aleo`;
}

export function stringToU128(str: string, littleEndian = false): bigint {
  if (str.length > 16) {
    throw new RangeError('String must not exceed 16 bytes for u128');
  }

  const inputBytes = Uint8Array.from(str, (c) => c.charCodeAt(0));

  const bytes = new Uint8Array(16);
  bytes.set(inputBytes, 0);

  let value = 0n;
  if (!littleEndian) {
    for (const byte of bytes) {
      value = (value << 8n) | BigInt(byte);
    }
  } else {
    for (const byte of Array.from(bytes).reverse()) {
      value = (value << 8n) | BigInt(byte);
    }
  }

  return value;
}

export function U128ToString(value: bigint, littleEndian = false): string {
  if (value < 0n || value >= 1n << 128n) {
    throw new RangeError('Value out of range for u128');
  }

  const bytes = new Uint8Array(16);
  let temp = value;

  for (let i = 0; i < 16; i++) {
    const byte = Number(temp & 0xffn);
    bytes[littleEndian ? i : 15 - i] = byte;
    temp >>= 8n;
  }

  return String.fromCharCode(...bytes.filter((b) => b > 0));
}

export function bytes32ToU128String(input: string): string {
  const bytes = Buffer.from(strip0x(input), 'hex');

  // Split into two 128-bit chunks
  const lowBytes = Uint8Array.from(bytes.subarray(0, 16));
  const highBytes = Uint8Array.from(bytes.subarray(16, 32));

  return `[${bytesLeToU128String(lowBytes)},${bytesLeToU128String(highBytes)}]`;
}

export function bytesLeToU128String(bytes: Uint8Array): string {
  assert(bytes.length <= 16, `bytesLeToU128String: expected at most 16 bytes`);
  let value = 0n;
  for (const byte of Array.from(bytes).reverse()) {
    value = (value << 8n) | BigInt(byte);
  }
  return `${value}u128`;
}

// Inverse of bytes32ToU128String: parses "[lowU128u128, highU128u128]" from dispatch_id_events
// and converts back to a 0x-prefixed 32-byte hex string.
export function u128PairToBytes32(u128PairStr: string): string {
  assert(
    u128PairStr.startsWith('[') && u128PairStr.endsWith(']'),
    `u128PairToBytes32: expected "[low,high]" format, got: ${u128PairStr}`,
  );
  const inner = u128PairStr.slice(1, -1);
  const parts = inner
    .split(',')
    .map((s) => s.trim().replace(U128_SUFFIX_REGEX, ''));
  assert(
    parts.length === 2,
    `u128PairToBytes32: expected exactly 2 comma-separated parts, got ${parts.length}: ${inner}`,
  );
  const [lowPart, highPart] = parts;
  assert(
    lowPart !== undefined && highPart !== undefined,
    `u128PairToBytes32: expected two defined parts`,
  );
  const low = BigInt(lowPart);
  const high = BigInt(highPart);
  const u128Max = 2n ** 128n;
  assert(
    low >= 0n && low < u128Max,
    `u128PairToBytes32: low value out of u128 range: ${low}`,
  );
  assert(
    high >= 0n && high < u128Max,
    `u128PairToBytes32: high value out of u128 range: ${high}`,
  );

  const bytes = new Uint8Array(32);
  let tempLow = low;
  for (let i = 0; i < 16; i++) {
    bytes[i] = Number(tempLow & 0xffn);
    tempLow >>= 8n;
  }
  let tempHigh = high;
  for (let i = 0; i < 16; i++) {
    bytes[16 + i] = Number(tempHigh & 0xffn);
    tempHigh >>= 8n;
  }
  return toHexString(Buffer.from(bytes));
}

export function getBalanceKey(
  sdk: AleoSdk,
  address: string,
  denom: string,
): string {
  return new sdk.BHP256()
    .hash(
      sdk.Plaintext.fromString(
        `{account:${address},token_id:${denom}}`,
      ).toBitsLe(),
    )
    .toString();
}

// Aleo scalar field (BLS12-377 Fr) is 253 bits.
const ALEO_FIELD_BITS = 253;

// Encodes an Aleo Identifier to its snarkVM LE bit representation.
// Identifier stores ASCII bytes packed into a field element: chars → LE bits → zero-padded to 253 bits.
function identifierToBitsLe(name: string): boolean[] {
  const bits: boolean[] = [];
  for (let i = 0; i < name.length; i++) {
    const byte = name.charCodeAt(i);
    for (let b = 0; b < 8; b++) bits.push(((byte >> b) & 1) === 1);
  }
  while (bits.length < ALEO_FIELD_BITS) bits.push(false);
  return bits;
}

// Encodes an Aleo ProgramID (e.g., "mailbox.aleo") as LE bits.
// ProgramID serializes as: name identifier bits || network identifier bits.
function programIdToBitsLe(programId: string): boolean[] {
  const dot = programId.lastIndexOf('.');
  return [
    ...identifierToBitsLe(programId.slice(0, dot)),
    ...identifierToBitsLe(programId.slice(dot + 1)),
  ];
}

// Computes the Aleo mapping key_id used in FinalizeJSON.
// Matches the Rust `to_key_id` in hyperlane-aleo/src/utils.rs:
//   BHP1024(programId_bits | false | mappingName_bits | false | plaintextKey_bits)
// key must be a valid Aleo plaintext string, e.g. "0u32".
export function toKeyId(
  sdk: AleoSdk,
  programId: string,
  mappingName: string,
  key: string,
): string {
  const bits: boolean[] = [
    ...programIdToBitsLe(programId),
    false,
    ...identifierToBitsLe(mappingName),
    false,
    ...sdk.Plaintext.fromString(key).toBitsLe(),
  ];
  return new sdk.BHP1024().hash(bits).toString();
}

/**
 * Convert AleoTokenType to provider-sdk TokenType
 */
export function providerWarpTokenTypeFromAleoTokenType(
  aleoType: AleoTokenType,
): TokenType {
  switch (aleoType) {
    case AleoTokenType.NATIVE:
      return TokenType.native;
    case AleoTokenType.SYNTHETIC:
      return TokenType.synthetic;
    case AleoTokenType.COLLATERAL:
      return TokenType.collateral;
    default:
      throw new Error(`Unknown AleoTokenType: ${aleoType}`);
  }
}

/**
 * Generate a random suffix of length n using alphanumeric characters
 */
export function generateSuffix(n: number): string {
  const characters = '0123456789abcdefghijklmnopqrstuvwxyz';
  let result = '';

  for (let i = 0; i < n; i++) {
    const randomIndex = Math.floor(Math.random() * characters.length);
    result += characters[randomIndex];
  }

  return result;
}

/**
 * Check if a program is already deployed on chain.
 */
export async function isProgramDeployed(
  aleoClient: AnyAleoNetworkClient,
  programId: string,
): Promise<boolean> {
  try {
    await aleoClient.getProgram(programId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Generate a random suffix and verify it is not already deployed on chain.
 */
export async function getUnusedSuffix(
  aleoClient: AnyAleoNetworkClient,
  prefix: string,
  programName: AleoProgram,
  length: number,
  maxAttempts = 20,
): Promise<string> {
  if (skipSuffixes) return '';

  for (let i = 0; i < maxAttempts; i++) {
    const suffix = generateSuffix(length);
    const programId = getProgramIdFromSuffix(prefix, programName, suffix);
    if (!(await isProgramDeployed(aleoClient, programId))) {
      return suffix;
    }
  }

  throw new Error(
    `Could not find an unused suffix for ${programName} after ${maxAttempts} attempts`,
  );
}

/**
 * Format ISM address by combining manager program ID with plain address.
 * Returns null address for zeroish addresses.
 */
export function formatIsmAddress(
  ismAddress: string,
  ismManagerProgramId: string,
): string {
  if (isZeroishAddress(ismAddress)) {
    return ALEO_NULL_ADDRESS;
  }

  return `${ismManagerProgramId}/${ismAddress}`;
}

/**
 * Format Hook address by combining manager program ID with plain address.
 * Returns null address for zeroish addresses.
 *
 */
export function formatHookAddress(
  hookAddress: string,
  // The mailboxProgramId is required as in the current deployment
  // flow the hook address is generated based on the mailbox address
  mailboxProgramId: string,
): string {
  if (isZeroishAddress(hookAddress)) {
    return ALEO_NULL_ADDRESS;
  }

  const mailboxPrefix = getProgramPrefix(mailboxProgramId);
  const mailboxSuffix = getProgramSuffix(mailboxProgramId);
  const hookManagerProgramId = getProgramIdFromSuffix(
    mailboxPrefix,
    'hook_manager',
    mailboxSuffix,
  );

  return `${hookManagerProgramId}/${hookAddress}`;
}

/** V2 and v3 warp routes use standalone ARC-20 or ARC-22 token programs. */
export function isArcWarpToken(programId: string): boolean {
  return FEE_ENABLED_PROGRAM_REGEX.test(programId);
}

export function isArcTokenProgramId(denom: string): boolean {
  return denom.endsWith('.aleo');
}
