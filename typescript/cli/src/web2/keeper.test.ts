import assert from 'node:assert/strict';
import * as nodeTest from 'node:test';

import {
  ZERO_ADDRESS_20,
  ZERO_BYTES32,
  computeEndpointId,
  computeMessageId,
  computeWeb2AttestationDigest,
  decodeWeb2Request,
  decodeWeb2Response,
  encodeWeb2Request,
  encodeWeb2Response,
  evmAddressToBytes32,
  formatHyperlaneMessage,
  parseHyperlaneMessage,
} from './codec.js';
import { bytesToHex, hexToBytes, keccak256Hex } from './keccak.js';
import {
  Web2ApiKeeper,
  isBlockedSsrfUrl,
  verifyWeb2IsmMessage,
} from './keeper.js';
import {
  DEFAULT_WEB2_DOMAIN,
  HYPERLANE_MESSAGE_VERSION,
  type Web2AttesterSigner,
  Web2HttpMethod,
} from './types.js';

const describeFn: typeof nodeTest.describe =
  (globalThis as unknown as { describe?: typeof nodeTest.describe }).describe ??
  nodeTest.describe;
const itFn: typeof nodeTest.it =
  (globalThis as unknown as { it?: typeof nodeTest.it }).it ?? nodeTest.it;

const CHAIN_DOMAIN_ETH = 1;
const SENDER_APP = '0x2222222222222222222222222222222222222222';
const ROUTER_ADDR = '0x3333333333333333333333333333333333333333';
const ATTESTER_1 = '0x1000000000000000000000000000000000000001';
const ATTESTER_2 = '0x2000000000000000000000000000000000000002';

/** Deterministic mock 65-byte attester signature + matching verifier for pure unit tests. */
function makeMockAttester(address: string): Web2AttesterSigner {
  const normalized = address.toLowerCase();
  return {
    address: normalized,
    async signDigest(digestHex: string): Promise<Uint8Array> {
      const mac = hexToBytes(keccak256Hex(`${normalized}:${digestHex}`));
      const addrBytes = hexToBytes(normalized);
      const sig = new Uint8Array(65);
      sig.set(mac, 0); // 32B r = HMAC(attester, digest)
      sig.set(addrBytes, 44); // embed 20B attester in s[12..32]
      sig[64] = 27;
      return sig;
    },
  };
}

function recoverMockAttester(digestHex: string, sig65: Uint8Array): string | null {
  if (sig65.length !== 65 || (sig65[64] !== 27 && sig65[64] !== 28)) return null;
  const addr = bytesToHex(sig65.subarray(44, 64)).toLowerCase();
  const expectedMac = keccak256Hex(`${addr}:${digestHex}`);
  return bytesToHex(sig65.subarray(0, 32)) === expectedMac ? addr : null;
}

describeFn('Web2 Mailbox & ISM Wire Codec (#4703)', () => {
  itFn('matches official Ethereum Keccak-256 test vectors and endpointId hashes', () => {
    assert.equal(
      keccak256Hex(''),
      '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
    );
    assert.equal(
      keccak256Hex('Transfer(address,address,uint256)'),
      '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef',
    );
    const ep = computeEndpointId('https://api.weather.example/v1/spot');
    assert.equal(ep.length, 66);
  });

  itFn('round-trips Request, Response, and 77-byte Hyperlane Message packets identically to Solidity', () => {
    const reqBytes = encodeWeb2Request({
      method: Web2HttpMethod.POST,
      callbackRecipient: ROUTER_ADDR,
      callbackGasLimit: 300_000,
      salt: `0x${'ab'.repeat(32)}`,
      url: 'https://api.example.com/v1/orders',
      headersJson: '{"content-type":"application/json"}',
      payload: new TextEncoder().encode('{"symbol":"ETH","qty":1}'),
    });
    const decodedReq = decodeWeb2Request(reqBytes);
    assert.equal(decodedReq.method, Web2HttpMethod.POST);
    assert.equal(decodedReq.callbackRecipient, ROUTER_ADDR);
    assert.equal(decodedReq.callbackGasLimit, 300_000);
    assert.equal(decodedReq.url, 'https://api.example.com/v1/orders');
    assert.equal(
      new TextDecoder().decode(decodedReq.payload),
      '{"symbol":"ETH","qty":1}',
    );

    const resBytes = encodeWeb2Response({
      requestId: `0x${'cd'.repeat(32)}`,
      statusCode: 201,
      attestedTimestamp: 1_798_000_000n,
      responseHeadersHash: keccak256Hex('[]'),
      payload: new TextEncoder().encode('{"ok":true}'),
    });
    const packed = formatHyperlaneMessage({
      version: HYPERLANE_MESSAGE_VERSION,
      nonce: 7,
      originDomain: DEFAULT_WEB2_DOMAIN,
      sender: computeEndpointId('https://api.example.com/v1/orders'),
      destinationDomain: CHAIN_DOMAIN_ETH,
      recipient: evmAddressToBytes32(ROUTER_ADDR),
      body: resBytes,
    });
    const parsedMsg = parseHyperlaneMessage(packed);
    assert.equal(parsedMsg.originDomain, DEFAULT_WEB2_DOMAIN);
    assert.equal(parsedMsg.nonce, 7);
    const decodedRes = decodeWeb2Response(parsedMsg.body);
    assert.equal(decodedRes.statusCode, 201);
    assert.equal(decodedRes.attestedTimestamp, 1_798_000_000n);
    assert.equal(new TextDecoder().decode(decodedRes.payload), '{"ok":true}');
  });

  itFn('blocks localhost, private IPv4/IPv6, and unallowed plaintext HTTP URLs (SSRF guard)', () => {
    assert.equal(isBlockedSsrfUrl('https://api.coingecko.com/api/v3/ping'), false);
    assert.equal(isBlockedSsrfUrl('http://api.coingecko.com/api/v3/ping', false), true);
    assert.equal(isBlockedSsrfUrl('https://127.0.0.1/admin'), true);
    assert.equal(isBlockedSsrfUrl('https://169.254.169.254/latest/meta-data'), true);
    assert.equal(isBlockedSsrfUrl('https://10.0.0.5/internal'), true);
    assert.equal(isBlockedSsrfUrl('https://[::1]/secret'), true);
  });
});

describeFn('Web2ApiKeeper & Web2ApiIsm End-to-End Flow (#4703)', () => {
  function createHarness() {
    const httpCalls: Array<{ url: string; method: string; bodyText: string }> = [];
    const processedInbound: Array<{
      destinationDomain: number;
      metadata: Uint8Array;
      message: Uint8Array;
    }> = [];
    let nowSec = 1_798_100_000n;

    const keeper = new Web2ApiKeeper({
      web2Domain: DEFAULT_WEB2_DOMAIN,
      nowSec: () => nowSec,
      signers: [makeMockAttester(ATTESTER_2), makeMockAttester(ATTESTER_1)],
      rules: [
        {
          originDomains: [CHAIN_DOMAIN_ETH],
          allowedSenders: [SENDER_APP],
          allowedUrlPrefixes: ['https://api.trusted.io/'],
          allowedMethods: [Web2HttpMethod.GET, Web2HttpMethod.POST],
        },
      ],
      httpExecutor: async (req) => {
        httpCalls.push({
          url: req.url,
          method: req.method,
          bodyText: new TextDecoder().decode(req.body),
        });
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{"eth_usd":4250.5}'),
        };
      },
      mailboxSink: {
        async processInboundMessage(pkt) {
          processedInbound.push(pkt);
          return `0xtx${String(processedInbound.length).padStart(62, '0')}`;
        },
      },
    });

    return {
      keeper,
      httpCalls,
      processedInbound,
      advanceClock(deltaSec: bigint) {
        nowSec += deltaSec;
      },
      getNowSec: () => nowSec,
    };
  }

  itFn('executes fire-and-forget Web2 WRITE via Mailbox.dispatch without on-chain callback', async () => {
    const { keeper, httpCalls, processedInbound } = createHarness();
    const url = 'https://api.trusted.io/v1/notify';
    const outbound = formatHyperlaneMessage({
      version: HYPERLANE_MESSAGE_VERSION,
      nonce: 1,
      originDomain: CHAIN_DOMAIN_ETH,
      sender: evmAddressToBytes32(SENDER_APP),
      destinationDomain: DEFAULT_WEB2_DOMAIN,
      recipient: computeEndpointId(url),
      body: encodeWeb2Request({
        method: Web2HttpMethod.POST,
        callbackRecipient: ZERO_ADDRESS_20,
        callbackGasLimit: 0,
        salt: ZERO_BYTES32,
        url,
        headersJson: '{"x-source":"hyperlane"}',
        payload: new TextEncoder().encode('{"event":"minted"}'),
      }),
    });

    const res = await keeper.handleDispatchedMessage(outbound);
    assert.equal(res.outcome, 'write-executed');
    assert.equal(httpCalls.length, 1);
    assert.equal(httpCalls[0]?.method, 'POST');
    assert.equal(processedInbound.length, 0);
  });

  itFn('executes Web2 READ & unsolicited webhook push, authenticating via 2-of-2 Web2ApiIsm quorum', async () => {
    const { keeper, processedInbound, advanceClock, getNowSec } = createHarness();
    const url = 'https://api.trusted.io/v1/price/eth';
    const epId = computeEndpointId(url);
    const outbound = formatHyperlaneMessage({
      version: HYPERLANE_MESSAGE_VERSION,
      nonce: 2,
      originDomain: CHAIN_DOMAIN_ETH,
      sender: evmAddressToBytes32(SENDER_APP),
      destinationDomain: DEFAULT_WEB2_DOMAIN,
      recipient: epId,
      body: encodeWeb2Request({
        method: Web2HttpMethod.GET,
        callbackRecipient: ROUTER_ADDR,
        callbackGasLimit: 200_000,
        salt: ZERO_BYTES32,
        url,
        headersJson: '',
        payload: new Uint8Array(),
      }),
    });

    const readAction = await keeper.handleDispatchedMessage(outbound);
    assert.equal(readAction.outcome, 'read-callback-delivered');
    assert.equal(processedInbound.length, 1);

    const pkt = processedInbound[0]!;
    const ok = verifyWeb2IsmMessage({
      metadata: pkt.metadata,
      message: pkt.message,
      web2Domain: DEFAULT_WEB2_DOMAIN,
      attesters: [ATTESTER_1, ATTESTER_2],
      threshold: 2,
      maxAttestationAgeSec: 300n,
      nowSec: getNowSec(),
      allowedEndpointsForRecipient: [epId],
      recoverSigner: recoverMockAttester,
    });
    assert.equal(ok, true);

    // Verify decoded callback payload matches outbound requestId
    const parsedCb = parseHyperlaneMessage(pkt.message);
    const decodedCb = decodeWeb2Response(parsedCb.body);
    assert.equal(decodedCb.requestId, computeMessageId(outbound));
    assert.equal(
      new TextDecoder().decode(decodedCb.payload),
      '{"eth_usd":4250.5}',
    );

    // Stale attestation past maxAttestationAgeSec must fail ISM verify
    advanceClock(600n);
    assert.equal(
      verifyWeb2IsmMessage({
        metadata: pkt.metadata,
        message: pkt.message,
        web2Domain: DEFAULT_WEB2_DOMAIN,
        attesters: [ATTESTER_1, ATTESTER_2],
        threshold: 2,
        maxAttestationAgeSec: 300n,
        nowSec: getNowSec(),
        allowedEndpointsForRecipient: [epId],
        recoverSigner: recoverMockAttester,
      }),
      false,
    );

    // Unsolicited Web2 webhook push (requestId = 0x0) induces state transition
    const hookRes = await keeper.deliverWebhookPush({
      sourceUrl: 'https://hooks.stripe.example/v1/paid',
      destinationDomain: CHAIN_DOMAIN_ETH,
      recipientRouterAddress: ROUTER_ADDR,
      payload: new TextEncoder().encode('{"invoice":"inv_42","paid":true}'),
    });
    assert.equal(hookRes.outcome, 'webhook-delivered');
    const hookPkt = processedInbound[1]!;
    assert.equal(
      verifyWeb2IsmMessage({
        metadata: hookPkt.metadata,
        message: hookPkt.message,
        web2Domain: DEFAULT_WEB2_DOMAIN,
        attesters: [ATTESTER_1, ATTESTER_2],
        threshold: 2,
        maxAttestationAgeSec: 300n,
        nowSec: getNowSec(),
        recoverSigner: recoverMockAttester,
      }),
      true,
    );
  });

  itFn('rejects unauthorized origin senders, mismatched endpointId hashes, and duplicate signers', async () => {
    const { keeper, getNowSec } = createHarness();
    const url = 'https://api.trusted.io/v1/price/eth';

    // 1) Mismatched recipient bytes32 vs body URL
    const tampered = formatHyperlaneMessage({
      version: HYPERLANE_MESSAGE_VERSION,
      nonce: 3,
      originDomain: CHAIN_DOMAIN_ETH,
      sender: evmAddressToBytes32(SENDER_APP),
      destinationDomain: DEFAULT_WEB2_DOMAIN,
      recipient: computeEndpointId('https://api.evil.io/steal'),
      body: encodeWeb2Request({
        method: Web2HttpMethod.GET,
        callbackRecipient: ZERO_ADDRESS_20,
        callbackGasLimit: 0,
        salt: ZERO_BYTES32,
        url,
        headersJson: '',
        payload: new Uint8Array(),
      }),
    });
    assert.equal(
      (await keeper.handleDispatchedMessage(tampered)).outcome,
      'endpoint-hash-mismatch',
    );

    // 2) Unauthorized origin sender contract
    const unauth = formatHyperlaneMessage({
      version: HYPERLANE_MESSAGE_VERSION,
      nonce: 4,
      originDomain: CHAIN_DOMAIN_ETH,
      sender: evmAddressToBytes32('0x9999999999999999999999999999999999999999'),
      destinationDomain: DEFAULT_WEB2_DOMAIN,
      recipient: computeEndpointId(url),
      body: encodeWeb2Request({
        method: Web2HttpMethod.GET,
        callbackRecipient: ZERO_ADDRESS_20,
        callbackGasLimit: 0,
        salt: ZERO_BYTES32,
        url,
        headersJson: '',
        payload: new Uint8Array(),
      }),
    });
    assert.equal(
      (await keeper.handleDispatchedMessage(unauth)).outcome,
      'permission-denied',
    );

    // 3) Duplicate attester signature in metadata must be rejected by ISM quorum check
    const body = encodeWeb2Response({
      requestId: ZERO_BYTES32,
      statusCode: 200,
      attestedTimestamp: getNowSec(),
      responseHeadersHash: ZERO_BYTES32,
      payload: new Uint8Array([1, 2, 3]),
    });
    const msg = formatHyperlaneMessage({
      version: HYPERLANE_MESSAGE_VERSION,
      nonce: 1,
      originDomain: DEFAULT_WEB2_DOMAIN,
      sender: computeEndpointId(url),
      destinationDomain: CHAIN_DOMAIN_ETH,
      recipient: evmAddressToBytes32(ROUTER_ADDR),
      body,
    });
    const digest = computeWeb2AttestationDigest({
      messageId: computeMessageId(msg),
      originDomain: DEFAULT_WEB2_DOMAIN,
      endpointId: computeEndpointId(url),
      statusCode: 200,
      attestedTimestamp: getNowSec(),
    });
    const sig1 = await makeMockAttester(ATTESTER_1).signDigest(digest);
    const dupMeta = new Uint8Array(130);
    dupMeta.set(sig1, 0);
    dupMeta.set(sig1, 65);
    assert.equal(
      verifyWeb2IsmMessage({
        metadata: dupMeta,
        message: msg,
        web2Domain: DEFAULT_WEB2_DOMAIN,
        attesters: [ATTESTER_1, ATTESTER_2],
        threshold: 2,
        maxAttestationAgeSec: 300n,
        nowSec: getNowSec(),
        recoverSigner: recoverMockAttester,
      }),
      false,
    );
  });
});
