const RC: readonly bigint[] = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an,
  0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an,
  0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n,
  0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n,
  0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];

const ROT: readonly (readonly number[])[] = [
  [0, 36, 3, 41, 18],
  [1, 44, 10, 45, 2],
  [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56],
  [27, 20, 39, 8, 14],
];

const MASK_64 = (1n << 64n) - 1n;
const rotl64 = (x: bigint, n: number): bigint =>
  n === 0 ? x : ((x << BigInt(n)) | (x >> BigInt(64 - n))) & MASK_64;

/** Pure Ethereum Keccak-256 (0x01 padding, matching Solidity `keccak256`). */
export function keccak256Bytes(input: Uint8Array): Uint8Array {
  const rate = 136;
  const rem = (input.length + 1) % rate;
  const padZeroes = rem === 0 ? 0 : rate - rem;
  const buf = new Uint8Array(input.length + 1 + padZeroes);
  buf.set(input, 0);
  buf[input.length] ^= 0x01;
  buf[buf.length - 1] ^= 0x80;

  const s = Array.from({ length: 5 }, () => new BigUint64Array(5));
  const view = new DataView(buf.buffer);

  for (let off = 0; off < buf.length; off += rate) {
    for (let i = 0; i < 17; i++) {
      s[i % 5][Math.trunc(i / 5)] ^= view.getBigUint64(off + i * 8, true);
    }
    for (const rc of RC) {
      const c = new BigUint64Array(5);
      for (let x = 0; x < 5; x++) {
        c[x] = s[x][0] ^ s[x][1] ^ s[x][2] ^ s[x][3] ^ s[x][4];
      }
      for (let x = 0; x < 5; x++) {
        const d = c[(x + 4) % 5] ^ rotl64(c[(x + 1) % 5], 1);
        for (let y = 0; y < 5; y++) s[x][y] ^= d;
      }
      const b = Array.from({ length: 5 }, () => new BigUint64Array(5));
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          b[y][(2 * x + 3 * y) % 5] = rotl64(s[x][y], ROT[x][y]);
        }
      }
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 5; y++) {
          s[x][y] = b[x][y] ^ (~b[(x + 1) % 5][y] & b[(x + 2) % 5][y] & MASK_64);
        }
      }
      s[0][0] ^= rc;
    }
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) {
    outView.setBigUint64(i * 8, s[i % 5][Math.trunc(i / 5)], true);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = '0x';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`Invalid hex string: "${hex}"`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function keccak256Hex(input: Uint8Array | string): string {
  const data =
    typeof input === 'string' ? new TextEncoder().encode(input) : input;
  return bytesToHex(keccak256Bytes(data));
}
