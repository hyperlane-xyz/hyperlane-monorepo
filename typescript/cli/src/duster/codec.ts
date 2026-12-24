import {
  type DecodedReceivedTransfer,
  type WarpDustRawLog,
} from './types.js';

/**
 * keccak256("ReceivedTransferRemote(uint32,bytes32,uint256)")
 * Emitted by solidity/contracts/token/libs/TokenRouter.sol on inbound transfer delivery.
 */
export const RECEIVED_TRANSFER_REMOTE_TOPIC0 =
  '0xba20947a325f450d232530e5f5fce293e7963499d5309a07cee84a269f2f15a6';

const HEX_32_BYTES_REGEX = /^0x[0-9a-fA-F]{64}$/;
const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000';
const DECIMAL_AMOUNT_REGEX = /^(\d+)(?:\.(\d+))?$/;

/**
 * Converts a left-zero-padded 32-byte Hyperlane recipient into a normalized 20-byte EVM address.
 * Returns null if the upper 12 bytes are non-zero (e.g. non-EVM 32-byte address) or zero address.
 */
export function bytes32ToEvmAddress(bytes32Hex: string): string | null {
  if (!HEX_32_BYTES_REGEX.test(bytes32Hex)) return null;
  const clean = bytes32Hex.slice(2).toLowerCase();
  if (clean.slice(0, 24) !== '000000000000000000000000') return null;
  const addr = `0x${clean.slice(24)}`;
  return addr === ZERO_ADDRESS ? null : addr;
}

/**
 * Decodes a raw EVM log matching TokenRouter's `ReceivedTransferRemote(uint32 indexed origin, bytes32 indexed recipient, uint256 amountOrId)`.
 */
export function decodeReceivedTransferLog(
  log: WarpDustRawLog,
): DecodedReceivedTransfer | null {
  if (log.topics.length < 3) return null;
  if (log.topics[0]?.toLowerCase() !== RECEIVED_TRANSFER_REMOTE_TOPIC0) {
    return null;
  }

  const originTopic = log.topics[1];
  const recipientTopic = log.topics[2];
  if (!originTopic || !HEX_32_BYTES_REGEX.test(originTopic)) return null;
  if (!recipientTopic) return null;

  const originBig = BigInt(originTopic);
  if (originBig < 0n || originBig > 0xffffffffn) return null;

  const recipient = bytes32ToEvmAddress(recipientTopic);
  if (!recipient) return null;

  if (!HEX_32_BYTES_REGEX.test(log.data)) return null;
  const amount = BigInt(log.data);

  return {
    router: log.address.toLowerCase(),
    origin: Number(originBig),
    recipient,
    amount,
    blockNumber: log.blockNumber,
    transactionHash: log.transactionHash.toLowerCase(),
    logIndex: log.logIndex,
    eventId: `${log.transactionHash.toLowerCase()}:${log.logIndex}`,
  };
}

/** Parses a human-readable decimal native gas string (e.g. "0.001") into base units (wei). */
export function parseNativeUnits(value: string, decimals = 18): bigint {
  const trimmed = value.trim();
  const match = DECIMAL_AMOUNT_REGEX.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid native token amount: "${value}"`);
  }
  const whole = match[1];
  const fraction = match[2] ?? '';
  if (fraction.length > decimals) {
    throw new Error(
      `Amount "${value}" exceeds ${decimals} decimal places precision`,
    );
  }
  const paddedFraction = fraction.padEnd(decimals, '0');
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(paddedFraction || '0');
}

/** Formats base units (wei) into a human-readable decimal string without trailing zeroes. */
export function formatNativeUnits(raw: bigint, decimals = 18): string {
  const negative = raw < 0n;
  const abs = negative ? -raw : raw;
  const str = abs.toString().padStart(decimals + 1, '0');
  const intPart = str.slice(0, str.length - decimals);
  const fracPart = str.slice(str.length - decimals).replace(/0+$/, '');
  const sign = negative ? '-' : '';
  return fracPart ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
}
