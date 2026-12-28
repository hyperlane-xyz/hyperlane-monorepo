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

const SCROLL_RELAY_IFACE = new ethers.utils.Interface([
  'function relayMessage(address from, address to, uint256 value, uint256 nonce, bytes message)',
]);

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

function parseClaimUint256(raw: string, field: string): BigNumber {
  let parsed: BigNumber;
  try {
    parsed = BigNumber.from(raw);
  } catch {
    throw new Error(`Scroll claim_info ${field} must be a uint256`);
  }
  assert(
    parsed.gte(0) && parsed.lte(ethers.constants.MaxUint256),
    `Scroll claim_info ${field} must be a uint256`,
  );
  return parsed;
}

/**
 * Computes the Scroll withdraw trie leaf hash for a `SentMessage` publication
 * (`keccak256(abi.encodeWithSignature("relayMessage(address,address,uint256,uint256,bytes)", ...))`).
 */
export function computeScrollXDomainCalldataHash(
  publication: ScrollSentMessagePublication,
): string {
  const calldata = SCROLL_RELAY_IFACE.encodeFunctionData('relayMessage', [
    publication.from,
    publication.to,
    publication.value,
    publication.nonce,
    publication.data,
  ]);
  return ethers.utils.keccak256(calldata);
}

/**
 * Verifies a Scroll binary withdraw trie Merkle inclusion proof against a
 * finalized L1 `IScrollChain.withdrawRoots(batchIndex)` root.
 */
export function verifyScrollWithdrawMerkleProof(
  expectedWithdrawRoot: string,
  publication: ScrollSentMessagePublication,
  merkleProof: string,
): boolean {
  if (
    !ethers.utils.isHexString(expectedWithdrawRoot, 32) ||
    expectedWithdrawRoot === ethers.constants.HashZero
  ) {
    return false;
  }
  const proofByteLength = ethers.utils.hexDataLength(merkleProof);
  if (
    !ethers.utils.isHexString(merkleProof) ||
    merkleProof.length % 2 !== 0 ||
    proofByteLength === null ||
    proofByteLength % 32 !== 0
  ) {
    return false;
  }

  const proofBytes = ethers.utils.arrayify(merkleProof);
  let computed = computeScrollXDomainCalldataHash(publication);
  let index = publication.nonce;

  for (let offset = 0; offset < proofBytes.length; offset += 32) {
    const sibling = proofBytes.subarray(offset, offset + 32);
    computed = index.mod(2).isZero()
      ? ethers.utils.keccak256(ethers.utils.concat([computed, sibling]))
      : ethers.utils.keccak256(ethers.utils.concat([sibling, computed]));
    index = index.div(2);
  }

  return computed.toLowerCase() === expectedWithdrawRoot.toLowerCase();
}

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
 * against the verified on-chain L2 `SentMessage` publication and, when
 * provided, the finalized L1 `IScrollChain` withdrawal root.
 */
export function validateScrollClaimInfo(
  claimInfo: ScrollClaimInfo,
  publication: ScrollSentMessagePublication,
  expectedWithdrawRoot?: string,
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

  const claimValue = parseClaimUint256(claimInfo.value, 'value');
  assert(claimValue.eq(publication.value), 'Scroll claim_info value mismatch');

  const claimNonce = parseClaimUint256(claimInfo.nonce, 'nonce');
  assert(claimNonce.eq(publication.nonce), 'Scroll claim_info nonce mismatch');

  assert(
    ethers.utils.isHexString(claimInfo.message) &&
      claimInfo.message.toLowerCase() === publication.data.toLowerCase(),
    'Scroll claim_info message calldata mismatch',
  );

  const batchIndex = parseClaimUint256(
    claimInfo.proof.batch_index,
    'batch_index',
  );
  const merkleProof = claimInfo.proof.merkle_proof;
  const merkleProofByteLength = ethers.utils.hexDataLength(merkleProof);
  assert(
    ethers.utils.isHexString(merkleProof) &&
      merkleProof.length % 2 === 0 &&
      merkleProofByteLength !== null &&
      merkleProofByteLength % 32 === 0,
    'Scroll claim_info merkle_proof must be 32-byte aligned hex',
  );

  if (expectedWithdrawRoot !== undefined) {
    assert(
      verifyScrollWithdrawMerkleProof(
        expectedWithdrawRoot,
        publication,
        merkleProof,
      ),
      'Scroll claim_info merkle_proof does not match finalized L1 withdrawRoot',
    );
  }

  return { batchIndex, merkleProof };
}
