import {
  bytesToHex,
  hexToBytes,
  keccak256Bytes,
  keccak256Hex,
} from './keccak.js';
import {
  HYPERLANE_MESSAGE_VERSION,
  type HyperlanePackedMessage,
  type Web2ApiRequest,
  type Web2ApiResponse,
  Web2HttpMethod,
} from './types.js';

export const PACKET_REQUEST = 1;
export const PACKET_RESPONSE = 2;
export const ZERO_ADDRESS_20 = '0x0000000000000000000000000000000000000000';
export const ZERO_BYTES32 = `0x${'0'.repeat(64)}`;

const METHOD_NAMES: Record<Web2HttpMethod, string> = {
  [Web2HttpMethod.GET]: 'GET',
  [Web2HttpMethod.POST]: 'POST',
  [Web2HttpMethod.PUT]: 'PUT',
  [Web2HttpMethod.PATCH]: 'PATCH',
  [Web2HttpMethod.DELETE]: 'DELETE',
};

export function httpMethodToString(method: Web2HttpMethod): string {
  const name = METHOD_NAMES[method];
  if (!name) throw new Error(`Unsupported Web2HttpMethod: ${method}`);
  return name;
}

export function computeEndpointId(url: string): string {
  return keccak256Hex(url);
}

export function evmAddressToBytes32(address: string): string {
  const clean = address.startsWith('0x') ? address.slice(2) : address;
  if (clean.length !== 40 || !/^[0-9a-fA-F]{40}$/.test(clean)) {
    throw new Error(`Invalid 20-byte EVM address: "${address}"`);
  }
  return `0x${clean.toLowerCase().padStart(64, '0')}`;
}

export function bytes32ToEvmAddressStrict(bytes32Hex: string): string {
  const bytes = hexToBytes(bytes32Hex);
  if (bytes.length !== 32) {
    throw new Error(`Expected 32 bytes, got ${bytes.length}`);
  }
  for (let i = 0; i < 12; i++) {
    if (bytes[i] !== 0) {
      throw new Error(`Non-zero upper 12 bytes in EVM bytes32: ${bytes32Hex}`);
    }
  }
  return bytesToHex(bytes.subarray(12));
}

export function encodeWeb2Request(req: Web2ApiRequest): Uint8Array {
  const enc = new TextEncoder();
  const urlBytes = enc.encode(req.url);
  const hdrBytes = enc.encode(req.headersJson);
  if (urlBytes.length === 0 || urlBytes.length > 0xffff) {
    throw new Error('Web2Api: invalid url length');
  }
  if (hdrBytes.length > 0xffff) {
    throw new Error('Web2Api: headersJson too large');
  }
  const cbBytes = hexToBytes(req.callbackRecipient);
  const saltBytes = hexToBytes(req.salt);
  if (cbBytes.length !== 20 || saltBytes.length !== 32) {
    throw new Error('Web2Api: invalid callbackRecipient or salt length');
  }

  const total =
    1 + 1 + 20 + 4 + 32 + 2 + urlBytes.length + 2 + hdrBytes.length + 4 + req.payload.length;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  let pos = 0;
  out[pos++] = PACKET_REQUEST;
  out[pos++] = req.method;
  out.set(cbBytes, pos);
  pos += 20;
  view.setUint32(pos, req.callbackGasLimit >>> 0, false);
  pos += 4;
  out.set(saltBytes, pos);
  pos += 32;
  view.setUint16(pos, urlBytes.length, false);
  pos += 2;
  out.set(urlBytes, pos);
  pos += urlBytes.length;
  view.setUint16(pos, hdrBytes.length, false);
  pos += 2;
  out.set(hdrBytes, pos);
  pos += hdrBytes.length;
  view.setUint32(pos, req.payload.length >>> 0, false);
  pos += 4;
  out.set(req.payload, pos);
  return out;
}

export function decodeWeb2Request(body: Uint8Array): Web2ApiRequest {
  if (body.length < 66) {
    throw new Error('Web2Api: request body too short');
  }
  if (body[0] !== PACKET_REQUEST) {
    throw new Error(`Web2Api: expected PACKET_REQUEST (1), got ${body[0]}`);
  }
  const dec = new TextDecoder();
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let pos = 1;
  const method = body[pos++] as Web2HttpMethod;
  if (!(method in METHOD_NAMES)) {
    throw new Error(`Web2Api: invalid HTTP method ${method}`);
  }
  const callbackRecipient = bytesToHex(body.subarray(pos, pos + 20));
  pos += 20;
  const callbackGasLimit = view.getUint32(pos, false);
  pos += 4;
  const salt = bytesToHex(body.subarray(pos, pos + 32));
  pos += 32;

  const urlLen = view.getUint16(pos, false);
  pos += 2;
  if (urlLen === 0 || pos + urlLen + 6 > body.length) {
    throw new Error('Web2Api: malformed url slice');
  }
  const url = dec.decode(body.subarray(pos, pos + urlLen));
  pos += urlLen;

  const hdrLen = view.getUint16(pos, false);
  pos += 2;
  if (pos + hdrLen + 4 > body.length) {
    throw new Error('Web2Api: malformed headers slice');
  }
  const headersJson = dec.decode(body.subarray(pos, pos + hdrLen));
  pos += hdrLen;

  const payloadLen = view.getUint32(pos, false);
  pos += 4;
  if (pos + payloadLen !== body.length) {
    throw new Error('Web2Api: request payload length mismatch');
  }
  const payload = body.slice(pos, pos + payloadLen);

  return {
    method,
    callbackRecipient,
    callbackGasLimit,
    salt,
    url,
    headersJson,
    payload,
  };
}

export function encodeWeb2Response(res: Web2ApiResponse): Uint8Array {
  const reqIdBytes = hexToBytes(res.requestId);
  const hdrHashBytes = hexToBytes(res.responseHeadersHash);
  if (reqIdBytes.length !== 32 || hdrHashBytes.length !== 32) {
    throw new Error('Web2Api: invalid requestId or responseHeadersHash');
  }
  const out = new Uint8Array(79 + res.payload.length);
  const view = new DataView(out.buffer);
  let pos = 0;
  out[pos++] = PACKET_RESPONSE;
  out.set(reqIdBytes, pos);
  pos += 32;
  view.setUint16(pos, res.statusCode & 0xffff, false);
  pos += 2;
  view.setBigUint64(pos, res.attestedTimestamp, false);
  pos += 8;
  out.set(hdrHashBytes, pos);
  pos += 32;
  view.setUint32(pos, res.payload.length >>> 0, false);
  pos += 4;
  out.set(res.payload, pos);
  return out;
}

export function decodeWeb2Response(body: Uint8Array): Web2ApiResponse {
  if (body.length < 79) {
    throw new Error('Web2Api: short response');
  }
  if (body[0] !== PACKET_RESPONSE) {
    throw new Error(`Web2Api: expected PACKET_RESPONSE (2), got ${body[0]}`);
  }
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const requestId = bytesToHex(body.subarray(1, 33));
  const statusCode = view.getUint16(33, false);
  const attestedTimestamp = view.getBigUint64(35, false);
  const responseHeadersHash = bytesToHex(body.subarray(43, 75));
  const payloadLen = view.getUint32(75, false);
  if (79 + payloadLen !== body.length) {
    throw new Error('Web2Api: response payload mismatch');
  }
  return {
    requestId,
    statusCode,
    attestedTimestamp,
    responseHeadersHash,
    payload: body.slice(79, 79 + payloadLen),
  };
}

export function formatHyperlaneMessage(msg: HyperlanePackedMessage): Uint8Array {
  const senderBytes = hexToBytes(msg.sender);
  const recipientBytes = hexToBytes(msg.recipient);
  if (senderBytes.length !== 32 || recipientBytes.length !== 32) {
    throw new Error('Hyperlane Message: sender/recipient must be 32 bytes');
  }
  const out = new Uint8Array(77 + msg.body.length);
  const view = new DataView(out.buffer);
  out[0] = msg.version & 0xff;
  view.setUint32(1, msg.nonce >>> 0, false);
  view.setUint32(5, msg.originDomain >>> 0, false);
  out.set(senderBytes, 9);
  view.setUint32(41, msg.destinationDomain >>> 0, false);
  out.set(recipientBytes, 45);
  out.set(msg.body, 77);
  return out;
}

export function parseHyperlaneMessage(raw: Uint8Array): HyperlanePackedMessage {
  if (raw.length < 77) {
    throw new Error(`Hyperlane Message too short: ${raw.length}`);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  return {
    version: raw[0] ?? HYPERLANE_MESSAGE_VERSION,
    nonce: view.getUint32(1, false),
    originDomain: view.getUint32(5, false),
    sender: bytesToHex(raw.subarray(9, 41)),
    destinationDomain: view.getUint32(41, false),
    recipient: bytesToHex(raw.subarray(45, 77)),
    body: raw.slice(77),
  };
}

export function computeMessageId(rawMessage: Uint8Array): string {
  return bytesToHex(keccak256Bytes(rawMessage));
}

export function computeWeb2AttestationDigest(params: {
  messageId: string;
  originDomain: number;
  endpointId: string;
  statusCode: number;
  attestedTimestamp: bigint;
}): string {
  const tag = new TextEncoder().encode('HYPERLANE_WEB2_ISM_V1');
  const msgId = hexToBytes(params.messageId);
  const epId = hexToBytes(params.endpointId);
  const buf = new Uint8Array(tag.length + 32 + 4 + 32 + 2 + 8);
  const view = new DataView(buf.buffer);
  let pos = 0;
  buf.set(tag, pos);
  pos += tag.length;
  buf.set(msgId, pos);
  pos += 32;
  view.setUint32(pos, params.originDomain >>> 0, false);
  pos += 4;
  buf.set(epId, pos);
  pos += 32;
  view.setUint16(pos, params.statusCode & 0xffff, false);
  pos += 2;
  view.setBigUint64(pos, params.attestedTimestamp, false);
  const structHash = keccak256Bytes(buf);

  const prefix = new TextEncoder().encode('\x19Ethereum Signed Message:\n32');
  const ethMsg = new Uint8Array(prefix.length + 32);
  ethMsg.set(prefix, 0);
  ethMsg.set(structHash, prefix.length);
  return bytesToHex(keccak256Bytes(ethMsg));
}
