import { expect } from 'chai';
import { BigNumber, ethers } from 'ethers';
import Fastify from 'fastify';
import { pino } from 'pino';
import { Registry } from 'prom-client';
import sinon from 'sinon';

import {
  AbstractMessageIdAuthorizedIsm__factory,
  IScrollL2ToL1Service__factory,
  IScrollMessenger__factory,
  ScrollL2ToL1Hook__factory,
  ScrollL2ToL1Ism__factory,
} from '@hyperlane-xyz/core';
import { MultiProvider } from '@hyperlane-xyz/sdk';
import { addressToBytes32, formatMessage } from '@hyperlane-xyz/utils';

import {
  ScrollBridgeFetcher,
  ScrollProofPendingError,
} from '../../src/services/ScrollBridgeFetcher.js';
import { ScrollService } from '../../src/services/ScrollService.js';
import {
  findMatchingScrollSentMessage,
  validateScrollClaimInfo,
} from '../../src/services/scrollWithdrawalMatcher.js';
import {
  PrometheusMetrics,
  initializeMetrics,
} from '../../src/utils/prometheus.js';
import {
  type RpcServers,
  createRpcServers,
  replyJson,
} from '../utils/rpcServer.js';

const ORIGIN_DOMAIN = 534352;
const DESTINATION_DOMAIN = 1;
const L2_MESSENGER = '0x781e90f1c8Fc4611c9b7497C3B47F99Ef6969CbC';
const L2_HOOK = '0x1111111111111111111111111111111111111111';
const L1_ISM = '0x2222222222222222222222222222222222222222';
const RECIPIENT = '0x3333333333333333333333333333333333333333';
const SENDER = '0x4444444444444444444444444444444444444444';

function makeHash(seed: string): string {
  return ethers.utils.id(seed);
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

    it('validates Scroll ClaimInfo and rejects tampered fields', () => {
      const { messageId } = buildHyperlaneMessage(3);
      const data = buildPreVerifyCalldata(messageId, BigNumber.from(100));
      const sibling = makeHash('merkle-sibling');
      const publication = {
        from: L2_HOOK,
        to: L1_ISM,
        value: BigNumber.from(100),
        nonce: BigNumber.from(77),
        data,
      };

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
      );

      expect(verified.batchIndex.toNumber()).to.equal(1234);
      expect(verified.merkleProof).to.equal(sibling);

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
    });
  });

  describe('ScrollBridgeFetcher', () => {
    it('fetches finalized proof via POST /txsbyhashes and falls back to GET /l2/unclaimed/withdrawals', async () => {
      const { messageId } = buildHyperlaneMessage(4);
      const txHash = makeHash('scroll-origin-tx-4');
      const data = buildPreVerifyCalldata(messageId);
      const proofBytes = makeHash('proof-node-1');
      const publication = {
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
      const proof = await fetcher.fetchWithdrawalProof(
        'https://scroll-api.example/api',
        txHash,
        publication,
        logger,
      );

      expect(proof.batchIndex.toNumber()).to.equal(501);
      expect(proof.merkleProof).to.equal(proofBytes);
      expect(fetchStub.callCount).to.equal(2);
    });

    it('throws ScrollProofPendingError when claim_info is not yet claimable', async () => {
      const { messageId } = buildHyperlaneMessage(5);
      const txHash = makeHash('scroll-origin-tx-5');
      const data = buildPreVerifyCalldata(messageId);
      const publication = {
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
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).to.be.instanceOf(ScrollProofPendingError);
    });
  });

  describe('ScrollService Fastify CCIP-Read routes', () => {
    async function buildRealRpcMultiProvider(
      txHash: string,
      logs: Array<ReturnType<typeof buildSentMessageLog>>,
    ): Promise<MultiProvider> {
      const ismIface = ScrollL2ToL1Ism__factory.createInterface();
      const authorizedHookSelector = ismIface.getSighash('authorizedHook');
      const hookIface = ScrollL2ToL1Hook__factory.createInterface();
      const l2MessengerSelector = hookIface.getSighash('l2Messenger');

      const l1RpcUrl = await rpcServers.start((req, res) => {
        if (req.method === 'eth_chainId') {
          replyJson(res, { jsonrpc: '2.0', id: req.id, result: '0x1' });
          return;
        }
        if (req.method === 'eth_call') {
          const callParam = req.params[0];
          const callData =
            typeof callParam === 'object' &&
            callParam !== null &&
            'data' in callParam &&
            typeof callParam.data === 'string'
              ? callParam.data
              : '';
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
        }
        replyJson(res, {
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32601, message: `Unsupported L1 RPC ${req.method}` },
        });
      });

      const l2RpcUrl = await rpcServers.start((req, res) => {
        if (req.method === 'eth_chainId') {
          replyJson(res, { jsonrpc: '2.0', id: req.id, result: '0x82750' });
          return;
        }
        if (req.method === 'eth_call') {
          const callParam = req.params[0];
          const callData =
            typeof callParam === 'object' &&
            callParam !== null &&
            'data' in callParam &&
            typeof callParam.data === 'string'
              ? callParam.data
              : '';
          if (callData.startsWith(l2MessengerSelector)) {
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

      return new MultiProvider({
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
    }

    it('serves ABI-encoded withdrawal proof over POST and GET CCIP-read routes', async () => {
      const { message, messageId } = buildHyperlaneMessage(12);
      const txHash = makeHash('scroll-e2e-tx');
      const preVerifyData = buildPreVerifyCalldata(
        messageId,
        BigNumber.from(250),
      );
      const sibling = makeHash('scroll-sibling');
      const logs = [
        buildSentMessageLog({
          value: BigNumber.from(250),
          messageNonce: BigNumber.from(314),
          data: preVerifyData,
          txHash,
        }),
      ];

      const multiProvider = await buildRealRpcMultiProvider(txHash, logs);
      const bridgeFetcher = {
        fetchWithdrawalProof: sinon.stub().resolves({
          batchIndex: BigNumber.from(900),
          merkleProof: sibling,
        }),
      };
      const hyperlaneService = {
        getOriginTransactionHashByMessageId: sinon.stub().resolves(txHash),
      };

      const service = new ScrollService({
        serviceName: 'scroll',
        multiProvider,
        bridgeApiUrls: [
          'https://dead-mirror.scroll.example/api',
          'https://primary.scroll.example/api',
        ],
        maxAttempts: 2,
        baseRetryDelayMs: 5,
        bridgeFetcher: {
          fetchWithdrawalProof: async (url, hash, pub, log) => {
            if (url.includes('dead-mirror')) {
              throw new Error('mirror offline');
            }
            return bridgeFetcher.fetchWithdrawalProof(url, hash, pub, log);
          },
        },
        hyperlaneService,
      });

      const app = Fastify({ logger: false });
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

      const app = Fastify({ logger: false });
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
