import {
  HYPERLANE_MESSAGE_VERSION,
  type Web2AttesterSigner,
  type Web2HttpExecutor,
  Web2HttpMethod,
  type Web2ProcessedAction,
  type Web2SenderPermissionRule,
  type Web2SignatureRecoverFn,
} from './types.js';
import {
  ZERO_ADDRESS_20,
  ZERO_BYTES32,
  bytes32ToEvmAddressStrict,
  computeEndpointId,
  computeMessageId,
  computeWeb2AttestationDigest,
  decodeWeb2Request,
  decodeWeb2Response,
  encodeWeb2Response,
  evmAddressToBytes32,
  formatHyperlaneMessage,
  httpMethodToString,
  parseHyperlaneMessage,
} from './codec.js';
import { keccak256Hex } from './keccak.js';

const PRIVATE_IPV4_REGEX =
  /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/;

export function isBlockedSsrfUrl(rawUrl: string, allowHttp = false): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return true;
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== 'https:' && !(allowHttp && proto === 'http:')) {
    return true;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === '::1' ||
    host.startsWith('fc') ||
    host.startsWith('fd') ||
    host.startsWith('fe80') ||
    PRIVATE_IPV4_REGEX.test(host)
  ) {
    return true;
  }
  return false;
}

export function isSenderPermitted(params: {
  originDomain: number;
  senderAddress: string;
  url: string;
  method: Web2HttpMethod;
  rules: readonly Web2SenderPermissionRule[];
}): boolean {
  const normalizedSender = params.senderAddress.toLowerCase();
  return params.rules.some((rule) => {
    if (
      rule.originDomains &&
      rule.originDomains.length > 0 &&
      !rule.originDomains.includes(params.originDomain)
    ) {
      return false;
    }
    if (rule.allowedSenders && rule.allowedSenders.length > 0) {
      const ok = rule.allowedSenders.some(
        (s) => s === '*' || s.toLowerCase() === normalizedSender,
      );
      if (!ok) return false;
    }
    if (
      rule.allowedMethods &&
      rule.allowedMethods.length > 0 &&
      !rule.allowedMethods.includes(params.method)
    ) {
      return false;
    }
    return rule.allowedUrlPrefixes.some((prefix) =>
      params.url.startsWith(prefix),
    );
  });
}

export function verifyWeb2IsmMessage(params: {
  metadata: Uint8Array;
  message: Uint8Array;
  web2Domain: number;
  attesters: readonly string[];
  threshold: number;
  maxAttestationAgeSec: bigint;
  nowSec: bigint;
  allowedEndpointsForRecipient?: readonly string[];
  recoverSigner: Web2SignatureRecoverFn;
}): boolean {
  const parsed = parseHyperlaneMessage(params.message);
  if (parsed.originDomain !== params.web2Domain) return false;

  if (
    params.allowedEndpointsForRecipient &&
    !params.allowedEndpointsForRecipient.some(
      (ep) => ep.toLowerCase() === parsed.sender.toLowerCase(),
    )
  ) {
    return false;
  }

  let res;
  try {
    res = decodeWeb2Response(parsed.body);
  } catch {
    return false;
  }

  if (params.maxAttestationAgeSec > 0n) {
    if (res.attestedTimestamp > params.nowSec + 60n) return false;
    if (params.nowSec > res.attestedTimestamp + params.maxAttestationAgeSec) {
      return false;
    }
  }

  if (params.metadata.length % 65 !== 0) return false;
  const sigCount = params.metadata.length / 65;
  if (sigCount < params.threshold || params.threshold <= 0) return false;

  const digest = computeWeb2AttestationDigest({
    messageId: computeMessageId(params.message),
    originDomain: params.web2Domain,
    endpointId: parsed.sender,
    statusCode: res.statusCode,
    attestedTimestamp: res.attestedTimestamp,
  });

  const attesterSet = new Set(params.attesters.map((a) => a.toLowerCase()));
  let lastSigner = '0x0000000000000000000000000000000000000000';
  let valid = 0;

  for (let i = 0; i < sigCount; i++) {
    const sig = params.metadata.subarray(i * 65, (i + 1) * 65);
    const recovered = params.recoverSigner(digest, sig)?.toLowerCase();
    if (!recovered || !attesterSet.has(recovered)) return false;
    if (BigInt(recovered) <= BigInt(lastSigner)) return false;
    lastSigner = recovered;
    valid++;
    if (valid >= params.threshold) return true;
  }

  return false;
}

export interface Web2ChainMailboxSink {
  processInboundMessage(params: {
    destinationDomain: number;
    metadata: Uint8Array;
    message: Uint8Array;
  }): Promise<string>;
}

export class Web2ApiKeeper {
  private readonly web2Domain: number;
  private readonly rules: readonly Web2SenderPermissionRule[];
  private readonly signers: readonly Web2AttesterSigner[];
  private readonly httpExecutor: Web2HttpExecutor;
  private readonly mailboxSink: Web2ChainMailboxSink;
  private readonly allowHttp: boolean;
  private readonly nowSec: () => bigint;
  private inboundNonce = 1;
  private readonly processedRequestIds = new Set<string>();

  constructor(options: {
    web2Domain: number;
    rules: readonly Web2SenderPermissionRule[];
    signers: readonly Web2AttesterSigner[];
    httpExecutor: Web2HttpExecutor;
    mailboxSink: Web2ChainMailboxSink;
    allowHttp?: boolean;
    nowSec?: () => bigint;
  }) {
    this.web2Domain = options.web2Domain;
    this.rules = options.rules;
    this.signers = [...options.signers].sort((a, b) =>
      BigInt(a.address) < BigInt(b.address) ? -1 : 1,
    );
    this.httpExecutor = options.httpExecutor;
    this.mailboxSink = options.mailboxSink;
    this.allowHttp = options.allowHttp ?? false;
    this.nowSec = options.nowSec ?? (() => BigInt(Math.trunc(Date.now() / 1000)));
  }

  private async signQuorumMetadata(params: {
    rawMessage: Uint8Array;
    endpointId: string;
    statusCode: number;
    attestedTimestamp: bigint;
  }): Promise<Uint8Array> {
    const digest = computeWeb2AttestationDigest({
      messageId: computeMessageId(params.rawMessage),
      originDomain: this.web2Domain,
      endpointId: params.endpointId,
      statusCode: params.statusCode,
      attestedTimestamp: params.attestedTimestamp,
    });
    const metadata = new Uint8Array(this.signers.length * 65);
    for (let i = 0; i < this.signers.length; i++) {
      const sig = await this.signers[i].signDigest(digest);
      if (sig.length !== 65) {
        throw new Error(`Attester signature must be 65 bytes, got ${sig.length}`);
      }
      metadata.set(sig, i * 65);
    }
    return metadata;
  }

  public async handleDispatchedMessage(
    rawOutboundMessage: Uint8Array,
  ): Promise<Web2ProcessedAction> {
    const requestId = computeMessageId(rawOutboundMessage);
    const parsed = parseHyperlaneMessage(rawOutboundMessage);
    if (parsed.destinationDomain !== this.web2Domain) {
      throw new Error(
        `Outbound destination ${parsed.destinationDomain} !== web2Domain ${this.web2Domain}`,
      );
    }

    const req = decodeWeb2Request(parsed.body);
    const methodStr = httpMethodToString(req.method);
    const computedEpId = computeEndpointId(req.url);

    if (this.processedRequestIds.has(requestId)) {
      return {
        requestId,
        endpointId: computedEpId,
        url: req.url,
        method: methodStr,
        outcome: 'duplicate-skipped',
      };
    }

    if (computedEpId.toLowerCase() !== parsed.recipient.toLowerCase()) {
      this.processedRequestIds.add(requestId);
      return {
        requestId,
        endpointId: computedEpId,
        url: req.url,
        method: methodStr,
        outcome: 'endpoint-hash-mismatch',
      };
    }

    if (isBlockedSsrfUrl(req.url, this.allowHttp)) {
      this.processedRequestIds.add(requestId);
      return {
        requestId,
        endpointId: computedEpId,
        url: req.url,
        method: methodStr,
        outcome: 'ssrf-blocked',
      };
    }

    const originSender = bytes32ToEvmAddressStrict(parsed.sender);
    if (
      !isSenderPermitted({
        originDomain: parsed.originDomain,
        senderAddress: originSender,
        url: req.url,
        method: req.method,
        rules: this.rules,
      })
    ) {
      this.processedRequestIds.add(requestId);
      return {
        requestId,
        endpointId: computedEpId,
        url: req.url,
        method: methodStr,
        outcome: 'permission-denied',
      };
    }

    const parsedHeaders = req.headersJson
      ? (JSON.parse(req.headersJson) as Record<string, string>)
      : {};
    const httpRes = await this.httpExecutor({
      url: req.url,
      method: methodStr,
      headers: parsedHeaders,
      body: req.payload,
    });
    this.processedRequestIds.add(requestId);

    if (req.callbackRecipient.toLowerCase() === ZERO_ADDRESS_20) {
      return {
        requestId,
        endpointId: computedEpId,
        url: req.url,
        method: methodStr,
        outcome: 'write-executed',
        httpStatus: httpRes.statusCode,
      };
    }

    const txHash = await this.submitResponseToChain({
      destinationDomain: parsed.originDomain,
      recipientAddress: req.callbackRecipient,
      endpointId: computedEpId,
      requestId,
      statusCode: httpRes.statusCode,
      headers: httpRes.headers ?? {},
      payload: httpRes.body,
    });

    return {
      requestId,
      endpointId: computedEpId,
      url: req.url,
      method: methodStr,
      outcome: 'read-callback-delivered',
      httpStatus: httpRes.statusCode,
      callbackTxHash: txHash,
    };
  }

  private async submitResponseToChain(params: {
    destinationDomain: number;
    recipientAddress: string;
    endpointId: string;
    requestId: string;
    statusCode: number;
    headers: Record<string, string>;
    payload: Uint8Array;
  }): Promise<string> {
    const attestedTimestamp = this.nowSec();
    const sortedHeaderEntries = Object.entries(params.headers).sort(
      ([a], [b]) => a.toLowerCase().localeCompare(b.toLowerCase()),
    );
    const responseHeadersHash = keccak256Hex(JSON.stringify(sortedHeaderEntries));

    const responseBody = encodeWeb2Response({
      requestId: params.requestId,
      statusCode: params.statusCode,
      attestedTimestamp,
      responseHeadersHash,
      payload: params.payload,
    });

    const inboundMessage = formatHyperlaneMessage({
      version: HYPERLANE_MESSAGE_VERSION,
      nonce: this.inboundNonce++,
      originDomain: this.web2Domain,
      sender: params.endpointId,
      destinationDomain: params.destinationDomain,
      recipient: evmAddressToBytes32(params.recipientAddress),
      body: responseBody,
    });

    const metadata = await this.signQuorumMetadata({
      rawMessage: inboundMessage,
      endpointId: params.endpointId,
      statusCode: params.statusCode,
      attestedTimestamp,
    });

    return this.mailboxSink.processInboundMessage({
      destinationDomain: params.destinationDomain,
      metadata,
      message: inboundMessage,
    });
  }

  /** Induce an on-chain state transition from a Web2 webhook / push source (#4703). */
  public async deliverWebhookPush(params: {
    sourceUrl: string;
    destinationDomain: number;
    recipientRouterAddress: string;
    statusCode?: number;
    headers?: Record<string, string>;
    payload: Uint8Array;
  }): Promise<Web2ProcessedAction> {
    const endpointId = computeEndpointId(params.sourceUrl);
    const statusCode = params.statusCode ?? 200;
    const callbackTxHash = await this.submitResponseToChain({
      destinationDomain: params.destinationDomain,
      recipientAddress: params.recipientRouterAddress,
      endpointId,
      requestId: ZERO_BYTES32,
      statusCode,
      headers: params.headers ?? {},
      payload: params.payload,
    });
    return {
      requestId: ZERO_BYTES32,
      endpointId,
      url: params.sourceUrl,
      method: 'WEBHOOK',
      outcome: 'webhook-delivered',
      httpStatus: statusCode,
      callbackTxHash,
    };
  }
}
