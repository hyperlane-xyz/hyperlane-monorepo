import { expect } from 'chai';
import { BigNumber, ethers } from 'ethers';
import Fastify from 'fastify';
import { pino } from 'pino';
import { Registry } from 'prom-client';
import sinon from 'sinon';

import {
  AbstractMessageIdAuthorizedIsm__factory,
  IL1ScrollMessenger__factory,
  IScrollChain__factory,
  IScrollL2ToL1Service__factory,
  IScrollMessenger__factory,
  ScrollL2ToL1Hook__factory,
  ScrollL2ToL1Ism__factory,
} from '@hyperlane-xyz/core';
import { HyperlaneSmartProvider, MultiProvider } from '@hyperlane-xyz/sdk';
import { addressToBytes32, formatMessage, sleep } from '@hyperlane-xyz/utils';

import { CCIP_ROUTER_OPTIONS, type CcipApp } from '../../src/http.js';
import {
  type BatchWithdrawRootReader,
  DEFAULT_FALLBACK_PAGE_SIZE,
  ScrollBridgeFetcher,
  ScrollLookupDeadlineError,
  ScrollProofPendingError,
  buildScrollEndpointUrl,
  redactScrollApiUrl,
} from '../../src/services/ScrollBridgeFetcher.js';
import { ScrollService } from '../../src/services/ScrollService.js';
import {
  type ScrollSentMessagePublication,
  computeScrollXDomainCalldataHash,
  findMatchingScrollSentMessage,
  validateScrollClaimInfo,
} from '../../src/services/scrollWithdrawalMatcher.js';
import {
  PrometheusMetrics,
  UnhandledErrorReason,
  initializeMetrics,
} from '../../src/utils/prometheus.js';
import {
  type RpcServers,
  createRpcServers,
  replyJson,
} from '../utils/rpcServer.js';

const ORIGIN_DOMAIN = 534352;
const DESTINATION_DOMAIN = 1;
const L1_MESSENGER = '0x6774Bcbd5ceCeF1336b5300fb5186a12DDD8b367';
const L1_ROLLUP = '0xa13BAF47339d63B743e7Da8741db5456DAc1E556';
const L2_MESSENGER = '0x781e90f1c8Fc4611c9b7497C3B47F99Ef6969CbC';
const L2_HOOK = '0x1111111111111111111111111111111111111111';
const L1_ISM = '0x2222222222222222222222222222222222222222';
const RECIPIENT = '0x3333333333333333333333333333333333333333';
const SENDER = '0x4444444444444444444444444444444444444444';
const PINNED_L1_BLOCK_HEX = '0x1234';

function makeHash(seed: string): string {
  return ethers.utils.id(seed);
}

function resolveFetchUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function buildHyperlaneMessage(nonce = 9): {
  message: string;
  messageId: string;
} {
  const message = formatMessage(
    3,
    nonce,
    ORIGIN_DOMAIN,
    addressToBytes32(SENDER),
    DESTINATION_DOMAIN,
    addressToBytes32(RECIPIENT),
    '0xdeadbeef',
  );
  return { message, messageId: ethers.utils.keccak256(message) };
}

function buildPreVerifyCalldata(
  messageId: string,
  msgValue: BigNumber = BigNumber.from(0),
): string {
  return AbstractMessageIdAuthorizedIsm__factory.createInterface().encodeFunctionData(
    'preVerifyMessage',
    [messageId, msgValue],
  );
}

function computeRootForSingleSibling(
  publication: ScrollSentMessagePublication,
  sibling?: string,
): string {
  const leaf = computeScrollXDomainCalldataHash(publication);
  if (!sibling || sibling === '0x') {
    return leaf;
  }
  return publication.nonce.mod(2).isZero()
    ? ethers.utils.keccak256(ethers.utils.concat([leaf, sibling]))
    : ethers.utils.keccak256(ethers.utils.concat([sibling, leaf]));
}

function makeFinalizedRootReader(
  publication: ScrollSentMessagePublication,
  sibling?: string,
): BatchWithdrawRootReader {
  const withdrawRoot = computeRootForSingleSibling(publication, sibling);
  return async () => ({ finalized: true, withdrawRoot });
}

function buildSentMessageLog(params: {
  messenger?: string;
  sender?: string;
  target?: string;
  value?: BigNumber;
  messageNonce?: BigNumber;
  gasLimit?: BigNumber;
  data: string;
  txHash?: string;
}) {
  const iface = IScrollMessenger__factory.createInterface();
  const encoded = iface.encodeEventLog(iface.getEvent('SentMessage'), [
    params.sender ?? L2_HOOK,
    params.target ?? L1_ISM,
    params.value ?? BigNumber.from(0),
    params.messageNonce ?? BigNumber.from(42),
    params.gasLimit ?? BigNumber.from(0),
    params.data,
  ]);
  return {
    address: params.messenger ?? L2_MESSENGER,
    topics: encoded.topics,
    data: encoded.data,
    blockNumber: '0x10',
    blockHash: makeHash('scroll-block'),
    transactionIndex: '0x0',
    removed: false,
    transactionHash: params.txHash ?? makeHash('scroll-tx'),
    logIndex: '0x0',
  };
}

describe('ScrollService and withdrawal matcher', () => {
  const logger = pino({ level: 'silent' });
  let rpcServers: RpcServers;

  beforeEach(() => {
    initializeMetrics(new Registry());
    rpcServers = createRpcServers();
  });

  afterEach(async () => {
    sinon.restore();
    await rpcServers.close();
  });

  describe('scrollWithdrawalMatcher', () => {
    it('matches the exact SentMessage log for the Hyperlane message ID', () => {
      const { messageId } = buildHyperlaneMessage(1);
      const otherId = makeHash('other-message');
      const targetData = buildPreVerifyCalldata(messageId, BigNumber.from(500));
      const logs = [
        buildSentMessageLog({
          messageNonce: BigNumber.from(10),
          value: BigNumber.from(0),
          data: buildPreVerifyCalldata(otherId, BigNumber.from(0)),
        }),
        buildSentMessageLog({
          messageNonce: BigNumber.from(11),
          value: BigNumber.from(500),
          data: targetData,
        }),
      ];

      const matched = findMatchingScrollSentMessage(logs, {
        l2Messenger: L2_MESSENGER,
        l2Hook: L2_HOOK,
        l1Ism: L1_ISM,
        messageId,
      });

      expect(matched.nonce.toNumber()).to.equal(11);
      expect(matched.value.toNumber()).to.equal(500);
      expect(matched.data).to.equal(targetData);
    });

    it('rejects missing or duplicate SentMessage publications', () => {
      const { messageId } = buildHyperlaneMessage(2);
      const data = buildPreVerifyCalldata(messageId);

      expect(() =>
        findMatchingScrollSentMessage([], {
          l2Messenger: L2_MESSENGER,
          l2Hook: L2_HOOK,
          l1Ism: L1_ISM,
          messageId,
        }),
      ).to.throw(/No matching Scroll SentMessage/);

      const dupLog = buildSentMessageLog({ data });
      expect(() =>
        findMatchingScrollSentMessage([dupLog, dupLog], {
          l2Messenger: L2_MESSENGER,
          l2Hook: L2_HOOK,
          l1Ism: L1_ISM,
          messageId,
        }),
      ).to.throw(/Ambiguous Scroll SentMessage/);
    });

    it('validates Scroll ClaimInfo and rejects tampered fields, negative batch_index, odd-digit hex, and mismatched L1 roots', () => {
      const { messageId } = buildHyperlaneMessage(3);
      const data = buildPreVerifyCalldata(messageId, BigNumber.from(100));
      const sibling = makeHash('merkle-sibling');
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(100),
        nonce: BigNumber.from(77),
        data,
      };
      const expectedRoot = computeRootForSingleSibling(publication, sibling);

      const verified = validateScrollClaimInfo(
        {
          from: L2_HOOK,
          to: L1_ISM,
          value: '100',
          nonce: '77',
          message: data,
          claimable: true,
          proof: {
            batch_index: '1234',
            merkle_proof: sibling,
          },
        },
        publication,
        expectedRoot,
      );

      expect(verified.batchIndex.toNumber()).to.equal(1234);
      expect(verified.merkleProof).to.equal(sibling);

      // Value mismatch
      expect(() =>
        validateScrollClaimInfo(
          {
            from: L2_HOOK,
            to: L1_ISM,
            value: '999',
            nonce: '77',
            message: data,
            claimable: true,
            proof: { batch_index: '1234', merkle_proof: sibling },
          },
          publication,
        ),
      ).to.throw(/value mismatch/i);

      // Negative batch_index rejected
      expect(() =>
        validateScrollClaimInfo(
          {
            from: L2_HOOK,
            to: L1_ISM,
            value: '100',
            nonce: '77',
            message: data,
            claimable: true,
            proof: { batch_index: '-1', merkle_proof: sibling },
          },
          publication,
        ),
      ).to.throw(/batch_index must be a uint256/i);

      // Overflow batch_index (> MaxUint256) rejected
      expect(() =>
        validateScrollClaimInfo(
          {
            from: L2_HOOK,
            to: L1_ISM,
            value: '100',
            nonce: '77',
            message: data,
            claimable: true,
            proof: {
              batch_index: ethers.constants.MaxUint256.add(1).toString(),
              merkle_proof: sibling,
            },
          },
          publication,
        ),
      ).to.throw(/batch_index must be a uint256/i);

      // Odd-digit merkle_proof ("0x1") rejected
      expect(() =>
        validateScrollClaimInfo(
          {
            from: L2_HOOK,
            to: L1_ISM,
            value: '100',
            nonce: '77',
            message: data,
            claimable: true,
            proof: { batch_index: '1234', merkle_proof: '0x1' },
          },
          publication,
        ),
      ).to.throw(/32-byte aligned hex/i);

      // Non-32-byte-aligned even hex ("0x1234") rejected
      expect(() =>
        validateScrollClaimInfo(
          {
            from: L2_HOOK,
            to: L1_ISM,
            value: '100',
            nonce: '77',
            message: data,
            claimable: true,
            proof: { batch_index: '1234', merkle_proof: '0x1234' },
          },
          publication,
        ),
      ).to.throw(/32-byte aligned hex/i);

      // Well-formed 32-byte sibling that does not match finalized L1 withdrawRoot rejected
      expect(() =>
        validateScrollClaimInfo(
          {
            from: L2_HOOK,
            to: L1_ISM,
            value: '100',
            nonce: '77',
            message: data,
            claimable: true,
            proof: {
              batch_index: '1234',
              merkle_proof: makeHash('wrong-sibling'),
            },
          },
          publication,
          expectedRoot,
        ),
      ).to.throw(/does not match finalized L1 withdrawRoot/i);
    });
  });

  describe('ScrollBridgeFetcher', () => {
    it('builds endpoint URLs preserving configured query params, redacts query strings, and sizes default pages under 128 KiB', () => {
      expect(DEFAULT_FALLBACK_PAGE_SIZE).to.equal(25);
      const configuredBase = 'https://scroll-api.example/api/?key=demo-key';
      expect(buildScrollEndpointUrl(configuredBase, '/txsbyhashes')).to.equal(
        'https://scroll-api.example/api/txsbyhashes?key=demo-key',
      );
      expect(
        buildScrollEndpointUrl(configuredBase, '/l2/unclaimed/withdrawals', {
          address: L2_HOOK,
          page: '2',
          page_size: String(DEFAULT_FALLBACK_PAGE_SIZE),
        }),
      ).to.equal(
        `https://scroll-api.example/api/l2/unclaimed/withdrawals?key=demo-key&address=${encodeURIComponent(L2_HOOK)}&page=2&page_size=25`,
      );
      expect(redactScrollApiUrl(configuredBase)).to.equal(
        'https://scroll-api.example/api',
      );
    });

    it('prefers the nonce-matched claim over an earlier row without claim_info', async () => {
      const { messageId } = buildHyperlaneMessage(40);
      const txHash = makeHash('scroll-multi-row-tx');
      const data = buildPreVerifyCalldata(messageId);
      const proofBytes = makeHash('proof-node-multi');
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(0),
        nonce: BigNumber.from(88),
        data,
      };

      sinon.stub(globalThis, 'fetch').resolves(
        new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: '',
            data: {
              results: [
                {
                  hash: txHash,
                  claim_info: null,
                },
                {
                  hash: txHash,
                  claim_info: {
                    from: L2_HOOK,
                    to: L1_ISM,
                    value: '0',
                    nonce: '88',
                    message: data,
                    claimable: true,
                    proof: {
                      batch_index: '502',
                      merkle_proof: proofBytes,
                    },
                  },
                },
              ],
              total: 2,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

      const fetcher = new ScrollBridgeFetcher('scroll', {
        timeoutMs: 5_000,
        maxResponseBytes: 65_536,
      });
      const proof = await fetcher.fetchWithdrawalProof(
        'https://scroll-api.example/api',
        txHash,
        publication,
        logger,
        makeFinalizedRootReader(publication, proofBytes),
      );

      expect(proof.batchIndex.toNumber()).to.equal(502);
      expect(proof.merkleProof).to.equal(proofBytes);
    });

    it('paginates beyond page 1 in GET /l2/unclaimed/withdrawals fallback and preserves base query params', async () => {
      const { messageId } = buildHyperlaneMessage(4);
      const txHash = makeHash('scroll-origin-tx-4');
      const otherHash = makeHash('scroll-other-tx');
      const data = buildPreVerifyCalldata(messageId);
      const proofBytes = makeHash('proof-node-1');
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(0),
        nonce: BigNumber.from(88),
        data,
      };

      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.onCall(0).resolves(new Response('not found', { status: 404 }));
      fetchStub.onCall(1).resolves(
        new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: '',
            data: {
              results: [{ hash: otherHash, claim_info: null }],
              total: 2,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      fetchStub.onCall(2).resolves(
        new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: '',
            data: {
              results: [
                {
                  hash: txHash,
                  claim_info: {
                    from: L2_HOOK,
                    to: L1_ISM,
                    value: '0',
                    nonce: '88',
                    message: data,
                    claimable: true,
                    proof: {
                      batch_index: '501',
                      merkle_proof: proofBytes,
                    },
                  },
                },
              ],
              total: 2,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

      const fetcher = new ScrollBridgeFetcher('scroll', {
        timeoutMs: 5_000,
        maxResponseBytes: 65_536,
        fallbackPageSize: 1,
        maxFallbackPages: 4,
      });
      const proof = await fetcher.fetchWithdrawalProof(
        'https://scroll-api.example/api?key=route-key',
        txHash,
        publication,
        logger,
        makeFinalizedRootReader(publication, proofBytes),
      );

      expect(proof.batchIndex.toNumber()).to.equal(501);
      expect(proof.merkleProof).to.equal(proofBytes);
      expect(fetchStub.callCount).to.equal(3);
      expect(resolveFetchUrl(fetchStub.getCall(0).args[0])).to.equal(
        'https://scroll-api.example/api/txsbyhashes?key=route-key',
      );
      expect(resolveFetchUrl(fetchStub.getCall(1).args[0])).to.include(
        'page=1',
      );
      expect(resolveFetchUrl(fetchStub.getCall(1).args[0])).to.include(
        'key=route-key',
      );
      expect(resolveFetchUrl(fetchStub.getCall(2).args[0])).to.include(
        'page=2',
      );
    });

    it('reduces fallback page_size when a page exceeds maxResponseBytes while keeping the byte limit enforced', async () => {
      const { messageId } = buildHyperlaneMessage(43);
      const txHash = makeHash('scroll-oversized-page-tx');
      const otherHash = makeHash('scroll-filler-tx');
      const data = buildPreVerifyCalldata(messageId);
      const proofBytes = makeHash('proof-shrunk-page');
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(0),
        nonce: BigNumber.from(55),
        data,
      };

      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.callsFake(async (input) => {
        const url = new URL(resolveFetchUrl(input));
        if (url.pathname.endsWith('/txsbyhashes')) {
          return new Response('not found', { status: 404 });
        }
        const pageSize = Number(url.searchParams.get('page_size'));
        const page = Number(url.searchParams.get('page'));
        if (pageSize > 1) {
          // Oversized payload exceeding 1,500-byte limit when page_size > 1
          return new Response('x'.repeat(2_000), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        const item =
          page === 1
            ? { hash: otherHash, claim_info: null }
            : {
                hash: txHash,
                claim_info: {
                  from: L2_HOOK,
                  to: L1_ISM,
                  value: '0',
                  nonce: '55',
                  message: data,
                  claimable: true,
                  proof: { batch_index: '610', merkle_proof: proofBytes },
                },
              };
        return new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: '',
            data: { results: [item], total: 2 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const fetcher = new ScrollBridgeFetcher('scroll', {
        timeoutMs: 5_000,
        maxResponseBytes: 1_500,
        fallbackPageSize: 4,
        maxFallbackPages: 4,
      });

      const proof = await fetcher.fetchWithdrawalProof(
        'https://scroll-api.example/api',
        txHash,
        publication,
        logger,
        makeFinalizedRootReader(publication, proofBytes),
      );
      expect(proof.batchIndex.toNumber()).to.equal(610);
      expect(proof.merkleProof).to.equal(proofBytes);
    });

    it('enforces a shared lookup deadline and resumes fallback pagination across retries to reach page 4', async () => {
      const { messageId } = buildHyperlaneMessage(44);
      const txHash = makeHash('scroll-page-four-tx');
      const otherHash = makeHash('scroll-slow-filler-tx');
      const data = buildPreVerifyCalldata(messageId);
      const proofBytes = makeHash('proof-page-4');
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(0),
        nonce: BigNumber.from(104),
        data,
      };

      const requestedPages: Array<number> = [];
      sinon.stub(globalThis, 'fetch').callsFake(async (input, init) => {
        const url = new URL(resolveFetchUrl(input));
        if (url.pathname.endsWith('/txsbyhashes')) {
          return new Response('not found', { status: 404 });
        }
        const page = Number(url.searchParams.get('page'));
        requestedPages.push(page);

        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(resolve, 35);
          init?.signal?.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              const abortErr = new Error('The operation was aborted');
              abortErr.name = 'TimeoutError';
              reject(abortErr);
            },
            { once: true },
          );
        });

        const item =
          page === 4
            ? {
                hash: txHash,
                claim_info: {
                  from: L2_HOOK,
                  to: L1_ISM,
                  value: '0',
                  nonce: '104',
                  message: data,
                  claimable: true,
                  proof: { batch_index: '804', merkle_proof: proofBytes },
                },
              }
            : { hash: otherHash, claim_info: null };

        return new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: '',
            data: { results: [item], total: 4 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const fetcher = new ScrollBridgeFetcher('scroll', {
        timeoutMs: 500,
        lookupDeadlineMs: 95,
        maxResponseBytes: 65_536,
        fallbackPageSize: 1,
        maxFallbackPages: 10,
      });

      // Attempt 1: scans pages 1 and 2, then hits the 95ms shared lookup deadline on page 3
      let firstErr: unknown;
      try {
        await fetcher.fetchWithdrawalProof(
          'https://scroll-api.example/api',
          txHash,
          publication,
          logger,
          makeFinalizedRootReader(publication, proofBytes),
        );
      } catch (err) {
        firstErr = err;
      }
      expect(firstErr).to.be.instanceOf(ScrollLookupDeadlineError);

      // Attempt 2: resumes from the saved cursor (page 3) instead of restarting at page 1, reaching page 4
      const proof = await fetcher.fetchWithdrawalProof(
        'https://scroll-api.example/api',
        txHash,
        publication,
        logger,
        makeFinalizedRootReader(publication, proofBytes),
      );
      expect(proof.batchIndex.toNumber()).to.equal(804);
      expect(proof.merkleProof).to.equal(proofBytes);
      expect(requestedPages[0]).to.equal(1);
      expect(requestedPages[requestedPages.length - 1]).to.equal(4);
      // Confirm Attempt 2 did not restart at page 1
      expect(requestedPages.filter((p) => p === 1)).to.have.lengthOf(1);
    });

    it('does not misclassify fallback pagination budget exhaustion as pending finalization', async () => {
      const { messageId } = buildHyperlaneMessage(41);
      const txHash = makeHash('scroll-budget-tx');
      const otherHash = makeHash('scroll-unrelated-tx');
      const data = buildPreVerifyCalldata(messageId);
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(0),
        nonce: BigNumber.from(99),
        data,
      };

      const fetchStub = sinon.stub(globalThis, 'fetch');
      fetchStub.callsFake(async (input) => {
        const url = resolveFetchUrl(input);
        if (url.includes('/txsbyhashes')) {
          return new Response('not found', { status: 404 });
        }
        return new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: '',
            data: {
              results: [{ hash: otherHash, claim_info: null }],
              total: 50,
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      });

      const fetcher = new ScrollBridgeFetcher('scroll', {
        timeoutMs: 5_000,
        maxResponseBytes: 65_536,
        fallbackPageSize: 1,
        maxFallbackPages: 2,
      });

      let caught: unknown;
      try {
        await fetcher.fetchWithdrawalProof(
          'https://scroll-api.example/api',
          txHash,
          publication,
          logger,
          makeFinalizedRootReader(publication),
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(Error);
      expect(caught).to.not.be.instanceOf(ScrollProofPendingError);
      expect((caught as Error).message).to.match(
        /pagination budget \(2 pages\) exhausted/i,
      );
      expect(fetchStub.callCount).to.equal(3);
    });

    it('throws ScrollProofPendingError when claim_info is not yet claimable', async () => {
      const { messageId } = buildHyperlaneMessage(5);
      const txHash = makeHash('scroll-origin-tx-5');
      const data = buildPreVerifyCalldata(messageId);
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(0),
        nonce: BigNumber.from(89),
        data,
      };

      sinon.stub(globalThis, 'fetch').resolves(
        new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: '',
            data: {
              results: [
                {
                  hash: txHash,
                  claim_info: {
                    from: L2_HOOK,
                    to: L1_ISM,
                    value: '0',
                    nonce: '89',
                    message: data,
                    claimable: false,
                    proof: { batch_index: '0', merkle_proof: '0x' },
                  },
                },
              ],
              total: 1,
            },
          }),
          { status: 200 },
        ),
      );

      const fetcher = new ScrollBridgeFetcher('scroll', {
        timeoutMs: 5_000,
        maxResponseBytes: 65_536,
      });

      let caught: unknown;
      try {
        await fetcher.fetchWithdrawalProof(
          'https://scroll-api.example/api',
          txHash,
          publication,
          logger,
          makeFinalizedRootReader(publication),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).to.be.instanceOf(ScrollProofPendingError);
    });

    it('verifies candidate proof against L1 batch finalization and withdrawRoot reader', async () => {
      const { messageId } = buildHyperlaneMessage(42);
      const txHash = makeHash('scroll-root-reader-tx');
      const data = buildPreVerifyCalldata(messageId);
      const sibling = makeHash('root-reader-sibling');
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(0),
        nonce: BigNumber.from(7),
        data,
      };
      const validRoot = computeRootForSingleSibling(publication, sibling);

      sinon.stub(globalThis, 'fetch').callsFake(
        async () =>
          new Response(
            JSON.stringify({
              errcode: 0,
              errmsg: '',
              data: {
                results: [
                  {
                    hash: txHash,
                    claim_info: {
                      from: L2_HOOK,
                      to: L1_ISM,
                      value: '0',
                      nonce: '7',
                      message: data,
                      claimable: true,
                      proof: { batch_index: '777', merkle_proof: sibling },
                    },
                  },
                ],
                total: 1,
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      );

      const fetcher = new ScrollBridgeFetcher('scroll', {
        timeoutMs: 5_000,
        maxResponseBytes: 65_536,
      });

      // Unfinalized on L1 -> pending
      let pendingErr: unknown;
      try {
        await fetcher.fetchWithdrawalProof(
          'https://scroll-api.example/api',
          txHash,
          publication,
          logger,
          async () => ({ finalized: false, withdrawRoot: validRoot }),
        );
      } catch (err) {
        pendingErr = err;
      }
      expect(pendingErr).to.be.instanceOf(ScrollProofPendingError);

      // Finalized on L1 with wrong root -> mismatch error
      let mismatchErr: unknown;
      try {
        await fetcher.fetchWithdrawalProof(
          'https://scroll-api.example/api',
          txHash,
          publication,
          logger,
          async () => ({
            finalized: true,
            withdrawRoot: makeHash('wrong-onchain-root'),
          }),
        );
      } catch (err) {
        mismatchErr = err;
      }
      expect((mismatchErr as Error).message).to.match(
        /does not match finalized L1 withdrawRoot/i,
      );

      // Finalized on L1 with matching root -> succeeds
      const verified = await fetcher.fetchWithdrawalProof(
        'https://scroll-api.example/api',
        txHash,
        publication,
        logger,
        async () => ({ finalized: true, withdrawRoot: validRoot }),
      );
      expect(verified.batchIndex.toNumber()).to.equal(777);
      expect(verified.merkleProof).to.equal(sibling);
    });
  });

  describe('ScrollService Fastify CCIP-Read routes', () => {
    async function buildRealRpcMultiProvider(
      txHash: string,
      logs: Array<ReturnType<typeof buildSentMessageLog>>,
      options: {
        alreadyVerified?: boolean;
        batches?: Record<number, { finalized: boolean; withdrawRoot: string }>;
        failL1EthCall?: boolean;
        failL2Rpc?: boolean;
        failRollupCall?: boolean;
        observedRollupBlockTags?: Array<string>;
      } = {},
    ): Promise<MultiProvider> {
      const ismIface = ScrollL2ToL1Ism__factory.createInterface();
      const authorizedHookSelector = ismIface.getSighash('authorizedHook');
      const l1MessengerSelector = ismIface.getSighash('l1Messenger');
      const isVerifiedSelector = ismIface.getSighash('isVerified');

      const l1MessengerIface = IL1ScrollMessenger__factory.createInterface();
      const rollupSelector = l1MessengerIface.getSighash('rollup');

      const rollupIface = IScrollChain__factory.createInterface();
      const isBatchFinalizedSelector =
        rollupIface.getSighash('isBatchFinalized');
      const withdrawRootsSelector = rollupIface.getSighash('withdrawRoots');

      const hookIface = ScrollL2ToL1Hook__factory.createInterface();
      const l2MessengerSelector = hookIface.getSighash('l2Messenger');

      const l1RpcUrl = await rpcServers.start((req, res) => {
        if (req.method === 'eth_chainId') {
          replyJson(res, { jsonrpc: '2.0', id: req.id, result: '0x1' });
          return;
        }
        if (req.method === 'eth_blockNumber') {
          if (options.failL1EthCall) {
            res.statusCode = 503;
            res.end('Service Unavailable');
            return;
          }
          replyJson(res, {
            jsonrpc: '2.0',
            id: req.id,
            result: PINNED_L1_BLOCK_HEX,
          });
          return;
        }
        if (req.method === 'eth_call') {
          if (options.failL1EthCall) {
            res.statusCode = 503;
            res.end('Service Unavailable');
            return;
          }
          const callParam = req.params[0];
          const blockTagParam =
            typeof req.params[1] === 'string' ? req.params[1] : '';
          const callTo =
            typeof callParam === 'object' &&
            callParam !== null &&
            'to' in callParam &&
            typeof callParam.to === 'string'
              ? callParam.to.toLowerCase()
              : '';
          const callData =
            typeof callParam === 'object' &&
            callParam !== null &&
            'data' in callParam &&
            typeof callParam.data === 'string'
              ? callParam.data
              : '';
          if (callTo === L1_ISM.toLowerCase()) {
            if (callData.startsWith(authorizedHookSelector)) {
              replyJson(res, {
                jsonrpc: '2.0',
                id: req.id,
                result: ethers.utils.defaultAbiCoder.encode(
                  ['bytes32'],
                  [addressToBytes32(L2_HOOK)],
                ),
              });
              return;
            }
            if (callData.startsWith(l1MessengerSelector)) {
              replyJson(res, {
                jsonrpc: '2.0',
                id: req.id,
                result: ethers.utils.defaultAbiCoder.encode(
                  ['address'],
                  [L1_MESSENGER],
                ),
              });
              return;
            }
            if (callData.startsWith(isVerifiedSelector)) {
              replyJson(res, {
                jsonrpc: '2.0',
                id: req.id,
                result: ethers.utils.defaultAbiCoder.encode(
                  ['bool'],
                  [options.alreadyVerified ?? false],
                ),
              });
              return;
            }
          }
          if (
            callTo === L1_MESSENGER.toLowerCase() &&
            callData.startsWith(rollupSelector)
          ) {
            if (options.failRollupCall) {
              res.statusCode = 503;
              res.end('Rollup lookup disabled');
              return;
            }
            replyJson(res, {
              jsonrpc: '2.0',
              id: req.id,
              result: ethers.utils.defaultAbiCoder.encode(
                ['address'],
                [L1_ROLLUP],
              ),
            });
            return;
          }
          if (callTo === L1_ROLLUP.toLowerCase()) {
            if (callData.startsWith(isBatchFinalizedSelector)) {
              options.observedRollupBlockTags?.push(blockTagParam);
              const [batchIndex] = rollupIface.decodeFunctionData(
                'isBatchFinalized',
                callData,
              );
              const entry =
                options.batches?.[BigNumber.from(batchIndex).toNumber()];
              replyJson(res, {
                jsonrpc: '2.0',
                id: req.id,
                result: ethers.utils.defaultAbiCoder.encode(
                  ['bool'],
                  [entry?.finalized ?? false],
                ),
              });
              return;
            }
            if (callData.startsWith(withdrawRootsSelector)) {
              options.observedRollupBlockTags?.push(blockTagParam);
              const [batchIndex] = rollupIface.decodeFunctionData(
                'withdrawRoots',
                callData,
              );
              const entry =
                options.batches?.[BigNumber.from(batchIndex).toNumber()];
              replyJson(res, {
                jsonrpc: '2.0',
                id: req.id,
                result: ethers.utils.defaultAbiCoder.encode(
                  ['bytes32'],
                  [entry?.withdrawRoot ?? ethers.constants.HashZero],
                ),
              });
              return;
            }
          }
        }
        replyJson(res, {
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32601, message: `Unsupported L1 RPC ${req.method}` },
        });
      });

      const l2RpcUrl = await rpcServers.start((req, res) => {
        if (options.failL2Rpc) {
          res.statusCode = 503;
          res.end('L2 Unavailable');
          return;
        }
        if (req.method === 'eth_chainId') {
          replyJson(res, { jsonrpc: '2.0', id: req.id, result: '0x82750' });
          return;
        }
        if (req.method === 'eth_call') {
          const callParam = req.params[0];
          const callTo =
            typeof callParam === 'object' &&
            callParam !== null &&
            'to' in callParam &&
            typeof callParam.to === 'string'
              ? callParam.to.toLowerCase()
              : '';
          const callData =
            typeof callParam === 'object' &&
            callParam !== null &&
            'data' in callParam &&
            typeof callParam.data === 'string'
              ? callParam.data
              : '';
          if (
            callTo === L2_HOOK.toLowerCase() &&
            callData.startsWith(l2MessengerSelector)
          ) {
            replyJson(res, {
              jsonrpc: '2.0',
              id: req.id,
              result: ethers.utils.defaultAbiCoder.encode(
                ['address'],
                [L2_MESSENGER],
              ),
            });
            return;
          }
        }
        if (req.method === 'eth_getTransactionReceipt') {
          replyJson(res, {
            jsonrpc: '2.0',
            id: req.id,
            result: {
              to: L2_HOOK,
              from: SENDER,
              contractAddress: null,
              transactionIndex: '0x0',
              gasUsed: '0x5208',
              logsBloom: `0x${'00'.repeat(256)}`,
              blockHash: makeHash('scroll-block'),
              transactionHash: txHash,
              logs,
              blockNumber: '0x10',
              confirmations: '0x5',
              cumulativeGasUsed: '0x5208',
              effectiveGasPrice: '0x3b9aca00',
              status: '0x1',
              type: '0x2',
            },
          });
          return;
        }
        replyJson(res, {
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32601, message: `Unsupported L2 RPC ${req.method}` },
        });
      });

      const multiProvider = new MultiProvider({
        ethereum: {
          name: 'ethereum',
          chainId: 1,
          domainId: DESTINATION_DOMAIN,
          protocol: 'ethereum',
          rpcUrls: [{ http: l1RpcUrl }],
        },
        scroll: {
          name: 'scroll',
          chainId: ORIGIN_DOMAIN,
          domainId: ORIGIN_DOMAIN,
          protocol: 'ethereum',
          rpcUrls: [{ http: l2RpcUrl }],
        },
      });
      multiProvider.setProvider(
        'ethereum',
        new HyperlaneSmartProvider(
          { chainId: 1, name: 'ethereum' },
          [{ http: l1RpcUrl }],
          [],
          { maxRetries: 1, baseRetryDelayMs: 1, fallbackStaggerMs: 20 },
        ),
      );
      multiProvider.setProvider(
        'scroll',
        new HyperlaneSmartProvider(
          { chainId: ORIGIN_DOMAIN, name: 'scroll' },
          [{ http: l2RpcUrl }],
          [],
          { maxRetries: 1, baseRetryDelayMs: 1, fallbackStaggerMs: 20 },
        ),
      );
      return multiProvider;
    }

    it('serves ABI-encoded withdrawal proof over POST and GET CCIP-read routes, pins L1 rollup blockTag, and skips faulty mirrors', async () => {
      const { message, messageId } = buildHyperlaneMessage(12);
      const txHash = makeHash('scroll-e2e-tx');
      const preVerifyData = buildPreVerifyCalldata(
        messageId,
        BigNumber.from(250),
      );
      const sibling = makeHash('scroll-sibling');
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(250),
        nonce: BigNumber.from(314),
        data: preVerifyData,
      };
      const validWithdrawRoot = computeRootForSingleSibling(
        publication,
        sibling,
      );
      const logs = [
        buildSentMessageLog({
          value: BigNumber.from(250),
          messageNonce: BigNumber.from(314),
          data: preVerifyData,
          txHash,
        }),
      ];

      const observedRollupBlockTags: Array<string> = [];
      const multiProvider = await buildRealRpcMultiProvider(txHash, logs, {
        batches: {
          900: { finalized: true, withdrawRoot: validWithdrawRoot },
        },
        observedRollupBlockTags,
      });
      const healthyStub = sinon.stub().callsFake(async () => {
        await sleep(15);
        return {
          batchIndex: BigNumber.from(900),
          merkleProof: sibling,
        };
      });
      const hyperlaneService = {
        getOriginTransactionHashByMessageId: sinon.stub().resolves(txHash),
      };

      const service = new ScrollService({
        serviceName: 'scroll',
        multiProvider,
        bridgeApiUrls: [
          'https://negative-batch-mirror.scroll.example/api',
          'https://bad-root-mirror.scroll.example/api',
          'https://primary.scroll.example/api',
        ],
        maxAttempts: 2,
        baseRetryDelayMs: 5,
        bridgeFetcher: {
          fetchWithdrawalProof: async (url, hash, pub, log, rootReader) => {
            if (url.includes('negative-batch-mirror')) {
              return {
                batchIndex: BigNumber.from(-1),
                merkleProof: sibling,
              };
            }
            if (url.includes('bad-root-mirror')) {
              return {
                batchIndex: BigNumber.from(900),
                merkleProof: makeHash('forged-sibling'),
              };
            }
            return healthyStub(url, hash, pub, log, rootReader);
          },
        },
        hyperlaneService,
      });

      const app: CcipApp = Fastify({
        loggerInstance: pino({ level: 'silent' }),
        routerOptions: CCIP_ROUTER_OPTIONS,
      });
      service.registerRoutes(app, '/scroll');

      const callData =
        IScrollL2ToL1Service__factory.createInterface().encodeFunctionData(
          'getWithdrawalProof',
          [message],
        );

      const postRes = await app.inject({
        method: 'POST',
        url: '/scroll/getWithdrawalProof',
        payload: {
          sender: L1_ISM,
          data: callData,
          origin_tx_hash: txHash,
        },
      });
      expect(postRes.statusCode).to.equal(200);
      expect(hyperlaneService.getOriginTransactionHashByMessageId.called).to.be
        .false;
      expect(observedRollupBlockTags.length).to.be.greaterThanOrEqual(2);
      expect(
        observedRollupBlockTags.every((tag) => tag === PINNED_L1_BLOCK_HEX),
      ).to.be.true;

      const postBody: { data: string } = postRes.json();
      const decoded =
        IScrollL2ToL1Service__factory.createInterface().decodeFunctionResult(
          'getWithdrawalProof',
          postBody.data,
        );
      expect(decoded.from).to.equal(L2_HOOK);
      expect(decoded.to).to.equal(L1_ISM);
      expect(decoded.value.toNumber()).to.equal(250);
      expect(decoded.nonce.toNumber()).to.equal(314);
      expect(decoded.data).to.equal(preVerifyData);
      expect(decoded.proof.batchIndex.toNumber()).to.equal(900);
      expect(decoded.proof.merkleProof).to.equal(sibling);

      const getRes = await app.inject({
        method: 'GET',
        url: `/scroll/getWithdrawalProof/${L1_ISM}/${callData}.json`,
      });
      expect(getRes.statusCode).to.equal(200);
      expect(hyperlaneService.getOriginTransactionHashByMessageId.calledOnce).to
        .be.true;

      await app.close();
    });

    it('reports SCROLL_PROOF_MISMATCH when the only mirror returns a Merkle proof that fails L1 withdrawRoot verification', async () => {
      const { message, messageId } = buildHyperlaneMessage(17);
      const txHash = makeHash('scroll-only-bad-root-tx');
      const preVerifyData = buildPreVerifyCalldata(
        messageId,
        BigNumber.from(250),
      );
      const validSibling = makeHash('scroll-true-sibling');
      const publication: ScrollSentMessagePublication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(250),
        nonce: BigNumber.from(314),
        data: preVerifyData,
      };
      const validWithdrawRoot = computeRootForSingleSibling(
        publication,
        validSibling,
      );
      const logs = [
        buildSentMessageLog({
          value: BigNumber.from(250),
          messageNonce: BigNumber.from(314),
          data: preVerifyData,
          txHash,
        }),
      ];

      const multiProvider = await buildRealRpcMultiProvider(txHash, logs, {
        batches: {
          900: { finalized: true, withdrawRoot: validWithdrawRoot },
        },
      });
      const logSpy = sinon.spy(PrometheusMetrics, 'logUnhandledError');

      const service = new ScrollService({
        serviceName: 'scroll',
        multiProvider,
        bridgeApiUrls: ['https://bad-root-only.scroll.example/api'],
        maxAttempts: 2,
        baseRetryDelayMs: 1,
        bridgeFetcher: {
          fetchWithdrawalProof: async () => ({
            batchIndex: BigNumber.from(900),
            merkleProof: makeHash('forged-only-sibling'),
          }),
        },
        hyperlaneService: {
          getOriginTransactionHashByMessageId: sinon.stub().resolves(txHash),
        },
      });

      const app: CcipApp = Fastify({
        loggerInstance: pino({ level: 'silent' }),
        routerOptions: CCIP_ROUTER_OPTIONS,
      });
      service.registerRoutes(app, '/scroll');

      const callData =
        IScrollL2ToL1Service__factory.createInterface().encodeFunctionData(
          'getWithdrawalProof',
          [message],
        );

      const res = await app.inject({
        method: 'POST',
        url: '/scroll/getWithdrawalProof',
        payload: { sender: L1_ISM, data: callData, origin_tx_hash: txHash },
      });

      expect(res.statusCode).to.equal(500);
      expect(
        logSpy.calledWith('scroll', UnhandledErrorReason.SCROLL_PROOF_MISMATCH),
      ).to.be.true;

      await app.close();
    });

    it('returns a usable fast-path CCIP response when withdrawal is already verified on L1 even if L2 RPC and rollup reads are down', async () => {
      const { message, messageId } = buildHyperlaneMessage(14);
      const txHash = makeHash('scroll-oob-tx');

      const multiProvider = await buildRealRpcMultiProvider(txHash, [], {
        alreadyVerified: true,
        failL2Rpc: true,
        failRollupCall: true,
      });
      const bridgeFetcher = {
        fetchWithdrawalProof: sinon
          .stub()
          .rejects(new Error('bridge API pruned claimed withdrawal')),
      };
      const hyperlaneService = {
        getOriginTransactionHashByMessageId: sinon
          .stub()
          .rejects(new Error('explorer unavailable')),
      };

      const service = new ScrollService({
        serviceName: 'scroll',
        multiProvider,
        bridgeApiUrls: ['https://primary.scroll.example/api'],
        maxAttempts: 1,
        baseRetryDelayMs: 1,
        bridgeFetcher,
        hyperlaneService,
      });

      const app: CcipApp = Fastify({
        loggerInstance: pino({ level: 'silent' }),
        routerOptions: CCIP_ROUTER_OPTIONS,
      });
      service.registerRoutes(app, '/scroll');

      const callData =
        IScrollL2ToL1Service__factory.createInterface().encodeFunctionData(
          'getWithdrawalProof',
          [message],
        );

      const res = await app.inject({
        method: 'GET',
        url: `/scroll/getWithdrawalProof/${L1_ISM}/${callData}.json`,
      });
      expect(res.statusCode).to.equal(200);
      expect(bridgeFetcher.fetchWithdrawalProof.called).to.be.false;
      expect(hyperlaneService.getOriginTransactionHashByMessageId.called).to.be
        .false;

      const decoded =
        IScrollL2ToL1Service__factory.createInterface().decodeFunctionResult(
          'getWithdrawalProof',
          res.json().data,
        );
      expect(decoded.from).to.equal(L2_HOOK);
      expect(decoded.to).to.equal(L1_ISM);
      expect(decoded.data).to.equal(
        buildPreVerifyCalldata(messageId, BigNumber.from(0)),
      );

      await app.close();
    });

    it('classifies route RPC transport failures as RPC_UNAVAILABLE via readOnchain', async () => {
      const { message } = buildHyperlaneMessage(16);
      const txHash = makeHash('scroll-rpc-down-tx');
      const multiProvider = await buildRealRpcMultiProvider(txHash, [], {
        failL1EthCall: true,
      });

      const logSpy = sinon.spy(PrometheusMetrics, 'logUnhandledError');
      const service = new ScrollService({
        serviceName: 'scroll',
        multiProvider,
        bridgeApiUrls: ['https://primary.scroll.example/api'],
        maxAttempts: 1,
        baseRetryDelayMs: 1,
        bridgeFetcher: { fetchWithdrawalProof: sinon.stub() },
        hyperlaneService: {
          getOriginTransactionHashByMessageId: sinon.stub().resolves(txHash),
        },
      });

      const app: CcipApp = Fastify({
        loggerInstance: pino({ level: 'silent' }),
        routerOptions: CCIP_ROUTER_OPTIONS,
      });
      service.registerRoutes(app, '/scroll');

      const callData =
        IScrollL2ToL1Service__factory.createInterface().encodeFunctionData(
          'getWithdrawalProof',
          [message],
        );

      const res = await app.inject({
        method: 'POST',
        url: '/scroll/getWithdrawalProof',
        payload: { sender: L1_ISM, data: callData, origin_tx_hash: txHash },
      });

      expect(res.statusCode).to.equal(500);
      expect(logSpy.calledWith('scroll', UnhandledErrorReason.RPC_UNAVAILABLE))
        .to.be.true;
      expect(
        logSpy.calledWith(
          'scroll',
          UnhandledErrorReason.SCROLL_ROUTE_NOT_CONFIGURED,
        ),
      ).to.be.false;

      await app.close();
    });

    it('propagates pending batch finalization as HTTP 500 LookupPendingError after retries', async () => {
      const { message, messageId } = buildHyperlaneMessage(15);
      const txHash = makeHash('scroll-pending-tx');
      const preVerifyData = buildPreVerifyCalldata(messageId);
      const logs = [buildSentMessageLog({ data: preVerifyData, txHash })];

      const multiProvider = await buildRealRpcMultiProvider(txHash, logs);
      const bridgeFetcher = {
        fetchWithdrawalProof: sinon
          .stub()
          .rejects(new ScrollProofPendingError(txHash)),
      };
      const hyperlaneService = {
        getOriginTransactionHashByMessageId: sinon.stub().resolves(txHash),
      };

      const logSpy = sinon.spy(PrometheusMetrics, 'logUnhandledError');
      const service = new ScrollService({
        serviceName: 'scroll',
        multiProvider,
        bridgeApiUrls: ['https://primary.scroll.example/api'],
        maxAttempts: 2,
        baseRetryDelayMs: 1,
        bridgeFetcher,
        hyperlaneService,
      });

      const app: CcipApp = Fastify({
        loggerInstance: pino({ level: 'silent' }),
        routerOptions: CCIP_ROUTER_OPTIONS,
      });
      service.registerRoutes(app, '/scroll');

      const callData =
        IScrollL2ToL1Service__factory.createInterface().encodeFunctionData(
          'getWithdrawalProof',
          [message],
        );

      const res = await app.inject({
        method: 'POST',
        url: '/scroll/getWithdrawalProof',
        payload: { sender: L1_ISM, data: callData, origin_tx_hash: txHash },
      });

      expect(res.statusCode).to.equal(500);
      expect(res.json().error).to.match(/pending/i);
      expect(bridgeFetcher.fetchWithdrawalProof.callCount).to.equal(2);
      expect(logSpy.called).to.be.true;

      await app.close();
    });
  });
});
