import { BigNumber, ethers } from 'ethers';
import { z } from 'zod';

import {
  AbstractMessageIdAuthorizedIsm__factory,
  IScrollMessenger__factory,
} from '@hyperlane-xyz/core';
import { assert } from '@hyperlane-xyz/utils';

const SCROLL_MESSENGER_IFACE = IScrollMessenger__factory.createInterface();
const SENT_MESSAGE_TOPIC = SCROLL_MESSENGER_IFACE.getEventTopic('SentMessage');

const AUTHORIZED_ISM_IFACE =
  AbstractMessageIdAuthorizedIsm__factory.createInterface();
const PRE_VERIFY_SIGHASH = AUTHORIZED_ISM_IFACE.getSighash('preVerifyMessage');

export interface ScrollSentMessagePublication {
  from: string;
  to: string;
  value: BigNumber;
  nonce: BigNumber;
  data: string;
}

export interface ScrollWithdrawalProof {
  batchIndex: BigNumber;
  merkleProof: string;
}

export const ScrollClaimInfoSchema = z.object({
  from: z.string(),
  to: z.string(),
  value: z.string(),
  nonce: z.string(),
  message: z.string(),
  claimable: z.boolean(),
  proof: z.object({
    batch_index: z.string(),
    merkle_proof: z.string(),
  }),
});

export type ScrollClaimInfo = z.infer<typeof ScrollClaimInfoSchema>;

/**
 * Locates the unique `IScrollMessenger.SentMessage` log emitted in the origin
 * Scroll L2 receipt that commits to `preVerifyMessage(messageId, value)`.
 */
export function findMatchingScrollSentMessage(
  logs: ReadonlyArray<{
    address: string;
    topics: Array<string>;
    data: string;
  }>,
  expected: {
    l2Messenger: string;
    l2Hook: string;
    l1Ism: string;
    messageId: string;
  },
): ScrollSentMessagePublication {
  const expectedMessenger = ethers.utils.getAddress(expected.l2Messenger);
  const expectedHook = ethers.utils.getAddress(expected.l2Hook);
  const expectedIsm = ethers.utils.getAddress(expected.l1Ism);
  const expectedMessageId = expected.messageId.toLowerCase();

  const matches: Array<ScrollSentMessagePublication> = [];

  for (const log of logs) {
    if (!ethers.utils.isAddress(log.address)) continue;
    if (ethers.utils.getAddress(log.address) !== expectedMessenger) continue;
    if (log.topics[0] !== SENT_MESSAGE_TOPIC) continue;

    let parsed: ethers.utils.LogDescription;
    try {
      parsed = SCROLL_MESSENGER_IFACE.parseLog(log);
    } catch {
      continue;
    }

    const sender = ethers.utils.getAddress(String(parsed.args.sender));
    const target = ethers.utils.getAddress(String(parsed.args.target));
    if (sender !== expectedHook || target !== expectedIsm) continue;

    const value = BigNumber.from(parsed.args.value);
    const nonce = BigNumber.from(parsed.args.messageNonce);
    const data = String(parsed.args.message);
    if (!data.toLowerCase().startsWith(PRE_VERIFY_SIGHASH.toLowerCase())) {
      continue;
    }

    let decodedPreVerify: ethers.utils.Result;
    try {
      decodedPreVerify = AUTHORIZED_ISM_IFACE.decodeFunctionData(
        'preVerifyMessage',
        data,
      );
    } catch {
      continue;
    }

    const committedId = String(decodedPreVerify[0]).toLowerCase();
    const committedValue = BigNumber.from(decodedPreVerify[1]);
    if (committedId !== expectedMessageId || !committedValue.eq(value)) {
      continue;
    }

    matches.push({
      from: sender,
      to: target,
      value,
      nonce,
      data,
    });
  }

  assert(
    matches.length > 0,
    `No matching Scroll SentMessage log found for Hyperlane message ${expected.messageId}`,
  );
  assert(
    matches.length === 1,
    `Ambiguous Scroll SentMessage logs (${matches.length}) found for Hyperlane message ${expected.messageId}`,
  );

  return matches[0];
}

/**
 * Cross-checks an untrusted Scroll Bridge History API `claim_info` payload
 * against the verified on-chain L2 `SentMessage` publication.
 */
export function validateScrollClaimInfo(
  claimInfo: ScrollClaimInfo,
  publication: ScrollSentMessagePublication,
): ScrollWithdrawalProof {
  assert(
    ethers.utils.isAddress(claimInfo.from) &&
      ethers.utils.getAddress(claimInfo.from) === publication.from,
    'Scroll claim_info sender mismatch',
  );
  assert(
    ethers.utils.isAddress(claimInfo.to) &&
      ethers.utils.getAddress(claimInfo.to) === publication.to,
    'Scroll claim_info target mismatch',
  );

  const claimValue = BigNumber.from(claimInfo.value);
  assert(claimValue.eq(publication.value), 'Scroll claim_info value mismatch');

  const claimNonce = BigNumber.from(claimInfo.nonce);
  assert(claimNonce.eq(publication.nonce), 'Scroll claim_info nonce mismatch');

  assert(
    ethers.utils.isHexString(claimInfo.message) &&
      claimInfo.message.toLowerCase() === publication.data.toLowerCase(),
    'Scroll claim_info message calldata mismatch',
  );

  const batchIndex = BigNumber.from(claimInfo.proof.batch_index);
  const merkleProof = claimInfo.proof.merkle_proof;
  assert(
    ethers.utils.isHexString(merkleProof) &&
      ethers.utils.hexDataLength(merkleProof) % 32 === 0,
    'Scroll claim_info merkle_proof must be 32-byte aligned hex',
  );

  return { batchIndex, merkleProof };
}
