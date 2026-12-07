/**
 * Port of github.com/SheltonZhu/115driver/pkg/crypto/m115 (v1.3.5): the RSA + XOR scheme
 * 115 uses to encrypt the `downurl` request and response.
 */
import { fromBase64, toBase64 } from "@cf-pan/sdk";

const N = BigInt(
  "0x" +
    "8686980c0f5a24c4b9d43020cd2c22703ff3f450756529058b1cf88f09b86021" +
    "36477198a6e2683149659bd122c33592fdb5ad47944ad1ea4d36c6b172aad633" +
    "8c3bb6ac6227502d010993ac967d1aef00f0c8e038de2e4d3bc2ec368af2e9f1" +
    "0a6f1eda4f7262f136420c07c331b871bf139f74f3010e3c4fe57df3afb71683",
);
const E = 0x10001n;
const KEY_LENGTH = 128; // N.BitLen() / 8

const XOR_KEY_SEED = new Uint8Array([
  0xf0, 0xe5, 0x69, 0xae, 0xbf, 0xdc, 0xbf, 0x8a, 0x1a, 0x45, 0xe8, 0xbe, 0x7d, 0xa6, 0x73, 0xb8, 0xde, 0x8f, 0xe7, 0xc4, 0x45, 0xda, 0x86,
  0xc4, 0x9b, 0x64, 0x8b, 0x14, 0x6a, 0xb4, 0xf1, 0xaa, 0x38, 0x01, 0x35, 0x9e, 0x26, 0x69, 0x2c, 0x86, 0x00, 0x6b, 0x4f, 0xa5, 0x36, 0x34,
  0x62, 0xa6, 0x2a, 0x96, 0x68, 0x18, 0xf2, 0x4a, 0xfd, 0xbd, 0x6b, 0x97, 0x8f, 0x4d, 0x8f, 0x89, 0x13, 0xb7, 0x6c, 0x8e, 0x93, 0xed, 0x0e,
  0x0d, 0x48, 0x3e, 0xd7, 0x2f, 0x88, 0xd8, 0xfe, 0xfe, 0x7e, 0x86, 0x50, 0x95, 0x4f, 0xd1, 0xeb, 0x83, 0x26, 0x34, 0xdb, 0x66, 0x7b, 0x9c,
  0x7e, 0x9d, 0x7a, 0x81, 0x32, 0xea, 0xb6, 0x33, 0xde, 0x3a, 0xa9, 0x59, 0x34, 0x66, 0x3b, 0xaa, 0xba, 0x81, 0x60, 0x48, 0xb9, 0xd5, 0x81,
  0x9c, 0xf8, 0x6c, 0x84, 0x77, 0xff, 0x54, 0x78, 0x26, 0x5f, 0xbe, 0xe8, 0x1e, 0x36, 0x9f, 0x34, 0x80, 0x5c, 0x45, 0x2c, 0x9b, 0x76, 0xd5,
  0x1b, 0x8f, 0xcc, 0xc3, 0xb8, 0xf5,
]);
const XOR_CLIENT_KEY = new Uint8Array([0x78, 0x06, 0xad, 0x4c, 0x33, 0x86, 0x5d, 0x18, 0x4c, 0x01, 0x3f, 0x46]);

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return result;
}

const bytesToBig = (b: Uint8Array) => {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
};

/** big.Int.Bytes(): big-endian without leading zeros. */
function bigToBytes(n: bigint): Uint8Array {
  if (n === 0n) return new Uint8Array(0);
  let hex = n.toString(16);
  if (hex.length % 2) hex = "0" + hex;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function rsaEncryptSlice(input: Uint8Array): Uint8Array {
  const padSize = KEY_LENGTH - input.length - 3;
  const pad = crypto.getRandomValues(new Uint8Array(padSize));
  const buf = new Uint8Array(KEY_LENGTH);
  buf[0] = 0;
  buf[1] = 2;
  for (let i = 0; i < padSize; i++) buf[2 + i] = (pad[i] % 0xff) + 0x01;
  buf[padSize + 2] = 0;
  buf.set(input, padSize + 3);
  const ret = bigToBytes(modPow(bytesToBig(buf), E, N));
  const out = new Uint8Array(KEY_LENGTH);
  out.set(ret, KEY_LENGTH - ret.length);
  return out;
}

function rsaEncrypt(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (let off = 0; off < input.length; off += KEY_LENGTH - 11) parts.push(rsaEncryptSlice(input.subarray(off, off + KEY_LENGTH - 11)));
  return concat(parts);
}

function rsaDecrypt(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const parts: Uint8Array[] = [];
  for (let off = 0; off < input.length; off += KEY_LENGTH) {
    const ret = bigToBytes(modPow(bytesToBig(input.subarray(off, off + KEY_LENGTH)), E, N));
    // Un-padding: plaintext starts after the first zero byte past index 0.
    for (let i = 1; i < ret.length; i++) {
      if (ret[i] === 0) {
        parts.push(ret.subarray(i + 1));
        break;
      }
    }
  }
  return concat(parts);
}

function xorDeriveKey(seed: Uint8Array, size: number): Uint8Array {
  const key = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    key[i] = (seed[i] + XOR_KEY_SEED[size * i]) & 0xff;
    key[i] ^= XOR_KEY_SEED[size * (size - i - 1)];
  }
  return key;
}

function xorTransform(data: Uint8Array, key: Uint8Array) {
  const mod = data.length % 4;
  for (let i = 0; i < mod; i++) data[i] ^= key[i % key.length];
  for (let i = mod; i < data.length; i++) data[i] ^= key[(i - mod) % key.length];
}

export const generateKey = () => crypto.getRandomValues(new Uint8Array(16));

export function encode(input: Uint8Array, key: Uint8Array): string {
  const buf = new Uint8Array(16 + input.length);
  buf.set(key, 0);
  buf.set(input, 16);
  const data = buf.subarray(16);
  xorTransform(data, xorDeriveKey(key, 4));
  data.reverse();
  xorTransform(data, XOR_CLIENT_KEY);
  return toBase64(rsaEncrypt(buf));
}

export function decode(input: string, key: Uint8Array): Uint8Array {
  const data = rsaDecrypt(fromBase64(input));
  const output = data.slice(16);
  xorTransform(output, xorDeriveKey(data.subarray(0, 16), 12));
  output.reverse();
  xorTransform(output, xorDeriveKey(key, 4));
  return output;
}
