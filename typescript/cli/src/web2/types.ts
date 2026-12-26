export const DEFAULT_WEB2_DOMAIN = 0x57454232; // "WEB2" (1464156722)
export const HYPERLANE_MESSAGE_VERSION = 3;

export const Web2HttpMethod = {
  GET: 0,
  POST: 1,
  PUT: 2,
  PATCH: 3,
  DELETE: 4,
} as const;

export type Web2HttpMethod =
  (typeof Web2HttpMethod)[keyof typeof Web2HttpMethod];

export interface Web2ApiRequest {
  method: Web2HttpMethod;
  callbackRecipient: string; // 20-byte EVM hex (0x00..00 for fire-and-forget write)
  callbackGasLimit: number;
  salt: string; // 32-byte hex
  url: string;
  headersJson: string;
  payload: Uint8Array;
}

export interface Web2ApiResponse {
  requestId: string; // 32-byte hex (0x00..00 for unsolicited Web2 push/webhook)
  statusCode: number;
  attestedTimestamp: bigint; // uint64 unix seconds
  responseHeadersHash: string; // 32-byte hex
  payload: Uint8Array;
}

export interface HyperlanePackedMessage {
  version: number;
  nonce: number;
  originDomain: number;
  sender: string; // bytes32 hex
  destinationDomain: number;
  recipient: string; // bytes32 hex
  body: Uint8Array;
}

export interface Web2SenderPermissionRule {
  originDomains?: number[];
  allowedSenders?: string[]; // normalized 20-byte 0x addresses or "*"
  allowedUrlPrefixes: string[];
  allowedMethods?: Web2HttpMethod[];
}

export interface Web2HttpExecutionResult {
  statusCode: number;
  headers?: Record<string, string>;
  body: Uint8Array;
}

export type Web2HttpExecutor = (req: {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Uint8Array;
}) => Promise<Web2HttpExecutionResult>;

export interface Web2AttesterSigner {
  readonly address: string; // normalized 20-byte 0x address
  signDigest(digestHex: string): Promise<Uint8Array>; // 65-byte (r||s||v)
}

export type Web2SignatureRecoverFn = (
  digestHex: string,
  signature65: Uint8Array,
) => string | null;

export interface Web2ProcessedAction {
  requestId: string;
  endpointId: string;
  url: string;
  method: string;
  outcome:
    | 'write-executed'
    | 'read-callback-delivered'
    | 'webhook-delivered'
    | 'duplicate-skipped'
    | 'permission-denied'
    | 'endpoint-hash-mismatch'
    | 'ssrf-blocked';
  httpStatus?: number;
  callbackTxHash?: string;
}
