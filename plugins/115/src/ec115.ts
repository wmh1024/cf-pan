/**
 * Port of github.com/SheltonZhu/115driver/pkg/crypto/ec115 (v1.3.5): ECDH (P-224) + AES
 * used to encrypt the 115 `initupload` request and decrypt its LZ4-compressed response.
 *
 * P-224 is not available in WebCrypto, so the curve arithmetic is done with BigInt.
 * AES runs on WebCrypto: the "ECB + XOR chain" in the Go code is exactly AES-CBC.
 */

const REMOTE_PUB_KEY = new Uint8Array([
  0x57, 0xa2, 0x92, 0x57, 0xcd, 0x23, 0x20, 0xe5, 0xd6, 0xd1, 0x43, 0x32, 0x2f, 0xa4, 0xbb, 0x8a, 0x3c, 0xf9, 0xd3, 0xcc, 0x62, 0x3e, 0xf5,
  0xed, 0xac, 0x62, 0xb7, 0x67, 0x8a, 0x89, 0xc9, 0x1a, 0x83, 0xba, 0x80, 0x0d, 0x61, 0x29, 0xf5, 0x22, 0xd0, 0x34, 0xc8, 0x95, 0xdd, 0x24,
  0x65, 0x24, 0x3a, 0xdd, 0xc2, 0x50, 0x95, 0x3b, 0xee, 0xba,
]);
const P224_BASE_LEN = 28;
const CRC_SALT = "^j>WD3Kr?J2gLFjD4W2y@";

// NIST P-224 (secp224r1)
const P = 0xffffffffffffffffffffffffffffffff000000000000000000000001n;
const N = 0xffffffffffffffffffffffffffff16a2e0b8f03e13dd29455c5c2a3dn;
const GX = 0xb70e0cbd6bb4bf7f321390b94a03c1d356c21122343280d6115c1d21n;
const GY = 0xbd376388b5f723fb4c22dfe6cd4375a05a07476444d5819985007e34n;

type Jac = [bigint, bigint, bigint]; // Jacobian (X, Y, Z); Z = 0 is the point at infinity

const mod = (a: bigint) => {
  const r = a % P;
  return r < 0n ? r + P : r;
};

function inv(a: bigint): bigint {
  let [t, newT, r, newR] = [0n, 1n, P, mod(a)];
  while (newR !== 0n) {
    const q = r / newR;
    [t, newT] = [newT, t - q * newT];
    [r, newR] = [newR, r - q * newR];
  }
  return mod(t);
}

function double([x, y, z]: Jac): Jac {
  if (z === 0n || y === 0n) return [0n, 1n, 0n];
  // a = -3: M = 3(X - Z²)(X + Z²)
  const zz = mod(z * z);
  const m = mod(3n * (x - zz) * (x + zz));
  const yy = mod(y * y);
  const s = mod(4n * x * yy);
  const x3 = mod(m * m - 2n * s);
  const y3 = mod(m * (s - x3) - 8n * yy * yy);
  const z3 = mod(2n * y * z);
  return [x3, y3, z3];
}

function add(p1: Jac, p2: Jac): Jac {
  if (p1[2] === 0n) return p2;
  if (p2[2] === 0n) return p1;
  const [x1, y1, z1] = p1;
  const [x2, y2, z2] = p2;
  const z1z1 = mod(z1 * z1);
  const z2z2 = mod(z2 * z2);
  const u1 = mod(x1 * z2z2);
  const u2 = mod(x2 * z1z1);
  const s1 = mod(y1 * z2 * z2z2);
  const s2 = mod(y2 * z1 * z1z1);
  if (u1 === u2) return s1 === s2 ? double(p1) : [0n, 1n, 0n];
  const h = mod(u2 - u1);
  const r = mod(s2 - s1);
  const hh = mod(h * h);
  const hhh = mod(h * hh);
  const v = mod(u1 * hh);
  const x3 = mod(r * r - hhh - 2n * v);
  const y3 = mod(r * (v - x3) - s1 * hhh);
  const z3 = mod(z1 * z2 * h);
  return [x3, y3, z3];
}

function scalarMult(k: bigint, x: bigint, y: bigint): [bigint, bigint] {
  let acc: Jac = [0n, 1n, 0n];
  const base: Jac = [x, y, 1n];
  for (let i = BigInt(k.toString(2).length) - 1n; i >= 0n; i--) {
    acc = double(acc);
    if ((k >> i) & 1n) acc = add(acc, base);
  }
  const zi = inv(acc[2]);
  const zi2 = mod(zi * zi);
  return [mod(acc[0] * zi2), mod(acc[1] * zi2 * zi)];
}

const bytesToBig = (b: Uint8Array) => {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
};

/** big.Int.FillBytes(len) */
function fillBytes(n: bigint, len: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** LZ4 block-format decompression (lz4.UncompressBlock). */
function lz4UncompressBlock(src: Uint8Array, maxLen: number): Uint8Array {
  const dst = new Uint8Array(maxLen);
  let si = 0;
  let di = 0;
  const fail = () => {
    throw new Error("lz4: invalid source or destination buffer too short");
  };
  while (si < src.length) {
    const token = src[si++];
    let lit = token >> 4;
    if (lit === 15) {
      for (;;) {
        if (si >= src.length) fail();
        const b = src[si++];
        lit += b;
        if (b !== 255) break;
      }
    }
    if (si + lit > src.length || di + lit > dst.length) fail();
    dst.set(src.subarray(si, si + lit), di);
    si += lit;
    di += lit;
    if (si >= src.length) break; // last sequence has literals only
    if (si + 2 > src.length) fail();
    const offset = src[si] | (src[si + 1] << 8);
    si += 2;
    if (offset === 0 || offset > di) fail();
    let len = token & 15;
    if (len === 15) {
      for (;;) {
        if (si >= src.length) fail();
        const b = src[si++];
        len += b;
        if (b !== 255) break;
      }
    }
    len += 4;
    if (di + len > dst.length) fail();
    for (let k = 0; k < len; k++, di++) dst[di] = dst[di - offset];
  }
  return dst.subarray(0, di);
}

const PAD_BLOCK = new Uint8Array(16).fill(16);

export class EcdhCipher {
  private constructor(
    private readonly key: CryptoKey,
    private readonly iv: Uint8Array<ArrayBuffer>,
    private readonly pubKey: Uint8Array,
  ) {}

  static async create(): Promise<EcdhCipher> {
    // Private scalar in [1, n-1].
    let d = 0n;
    while (d === 0n || d >= N) d = bytesToBig(crypto.getRandomValues(new Uint8Array(P224_BASE_LEN)));
    const [px, py] = scalarMult(d, GX, GY);
    const pub = new Uint8Array(P224_BASE_LEN + 2);
    pub[0] = P224_BASE_LEN + 1;
    pub[1] = py & 1n ? 0x03 : 0x02;
    pub.set(fillBytes(px, P224_BASE_LEN), 2);

    const [sx] = scalarMult(d, bytesToBig(REMOTE_PUB_KEY.subarray(0, P224_BASE_LEN)), bytesToBig(REMOTE_PUB_KEY.subarray(P224_BASE_LEN)));
    // ecdh.Generic().ComputeSecret returns sX.Bytes() (no leading zeros).
    let secret = fillBytes(sx, P224_BASE_LEN);
    while (secret.length > 0 && secret[0] === 0) secret = secret.subarray(1);
    const key = await crypto.subtle.importKey("raw", secret.slice(0, 16), "AES-CBC", false, ["encrypt", "decrypt"]);
    return new EcdhCipher(key, secret.slice(secret.length - 16), pub);
  }

  /** AES-CBC with PKCS#7 padding. */
  async encrypt(plain: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
    return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: this.iv }, this.key, plain));
  }

  /** AES-CBC decryption without padding, then LZ4 block decompression. */
  async decrypt(cipherText: Uint8Array): Promise<Uint8Array> {
    const ct = cipherText.subarray(0, cipherText.length - (cipherText.length % 16));
    if (ct.length === 0) throw new Error("empty cipher text");
    // WebCrypto insists on PKCS#7: append one block that decrypts to a full padding block.
    const last = ct.subarray(ct.length - 16);
    const x = new Uint8Array(16);
    for (let i = 0; i < 16; i++) x[i] = PAD_BLOCK[i] ^ last[i];
    const extra = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: new Uint8Array(16) }, this.key, x)).subarray(0, 16);
    const full = new Uint8Array(ct.length + 16);
    full.set(ct);
    full.set(extra, ct.length);
    const block = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: this.iv }, this.key, full));
    const length = block[0] + (block[1] << 8);
    if (length + 2 > block.length) throw new Error("bad lz4 block length");
    return lz4UncompressBlock(block.subarray(2, length + 2), 0x2000);
  }

  encodeToken(timestamp: number): string {
    const [r1, r2] = crypto.getRandomValues(new Uint8Array(2));
    const time = new Uint8Array(4);
    new DataView(time.buffer).setUint32(0, timestamp >>> 0);
    const tmp: number[] = [];
    for (let i = 0; i < 15; i++) tmp.push(this.pubKey[i] ^ r1);
    tmp.push(r1, 0x73 ^ r1, r1, r1, r1);
    for (let i = 0; i < 4; i++) tmp.push(r1 ^ time[3 - i]);
    for (let i = 15; i < this.pubKey.length; i++) tmp.push(this.pubKey[i] ^ r2);
    tmp.push(r2, 0x01 ^ r2, r2, r2, r2);
    const salt = new TextEncoder().encode(CRC_SALT);
    const withSalt = new Uint8Array(salt.length + tmp.length);
    withSalt.set(salt);
    withSalt.set(tmp, salt.length);
    const crc = crc32(withSalt);
    // Little-endian order of the big-endian CRC bytes.
    tmp.push(crc & 0xff, (crc >>> 8) & 0xff, (crc >>> 16) & 0xff, (crc >>> 24) & 0xff);
    return btoa(String.fromCharCode(...tmp));
  }
}
