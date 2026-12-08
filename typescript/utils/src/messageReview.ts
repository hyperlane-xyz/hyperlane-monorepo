import { messageId, parseMessage } from './messages.js';

export type MessageReviewPolicy = {
  version: number;
  origin: number;
  destination: number;
  sender: string;
  recipient: string;
  maxBodyBytes: number;
  expectedMessageId?: string;
};

const bytes32 = /^0x[0-9a-fA-F]{64}$/;
const uint32 = (value: number) =>
  Number.isInteger(value) && value >= 0 && value <= 0xffffffff;

/**
 * Inspect actual packed Hyperlane bytes, not a caller-provided parsed summary.
 * Sender and recipient must be full 32-byte protocol addresses. A policy match
 * is not ISM verification, authorization, or proof of delivery.
 */
export function reviewPackedMessage(
  message: string,
  policy: MessageReviewPolicy,
) {
  if (
    !Number.isInteger(policy.version) ||
    policy.version < 0 ||
    policy.version > 255 ||
    !uint32(policy.origin) ||
    !uint32(policy.destination) ||
    !bytes32.test(policy.sender) ||
    !bytes32.test(policy.recipient) ||
    !Number.isSafeInteger(policy.maxBodyBytes) ||
    policy.maxBodyBytes < 0 ||
    (policy.expectedMessageId !== undefined &&
      !bytes32.test(policy.expectedMessageId))
  ) {
    throw new Error('Invalid message review policy');
  }
  // A packed header is exactly 77 bytes. Reject oversize input before parsing.
  const bodyBytes = (message.length - 2) / 2 - 77;
  if (
    !Number.isSafeInteger(bodyBytes) ||
    bodyBytes < 0 ||
    bodyBytes > policy.maxBodyBytes ||
    !/^0x[0-9a-fA-F]+$/.test(message)
  ) {
    throw new Error('Malformed message or body budget exceeded');
  }
  const parsed = parseMessage(message);
  if (
    parsed.version !== policy.version ||
    parsed.origin !== policy.origin ||
    parsed.destination !== policy.destination ||
    parsed.sender.toLowerCase() !== policy.sender.toLowerCase() ||
    parsed.recipient.toLowerCase() !== policy.recipient.toLowerCase()
  ) {
    throw new Error('Packed message does not match review policy');
  }
  const id = messageId(message);
  if (
    policy.expectedMessageId !== undefined &&
    id.toLowerCase() !== policy.expectedMessageId.toLowerCase()
  ) {
    throw new Error('Packed message changed since review');
  }
  return { id, bodyBytes, parsed };
}
