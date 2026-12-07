/**
 * Minimal secp256k1 (BigInt) for the Aliyun Drive device-session signature.
 * WebCrypto has no secp256k1, so this implements only what is needed:
 * public key derivation and ECDSA signing with RFC 6979 deterministic nonces,
 * low-S normalisation and a recovery id (same output as dustinxie/ecc `SignBytes(RecID|LowerS)`).
 */
import { fromHex, hmac, toHex } from "@cf-pan/sdk";

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

const mod = (a: bigint, m: bigint) => {
  const r = a % m;
  return r >= 0n ? r : r + m;
};

function inv(a: bigint, m: bigint): bigint {
  let [lo, hi] = [mod(a, m), m];
  let [x0, x1] = [1n, 0n];
  while (lo > 1n) {
    const q = hi / lo;
    [lo, hi] = [hi - q * lo, lo];
    [x0, x1] = [x1 - q * x0, x0];
  }
  return mod(x0, m);
}

/** Jacobian point (X, Y, Z); Z = 0 is the point at infinity. */
type J = [bigint, bigint, bigint];

function dbl([x, y, z]: J): J {
  if (z === 0n || y === 0n) return [0n, 1n, 0n];
  const yy = mod(y * y, P);
  const s = mod(4n * x * yy, P);
  const m = mod(3n * x * x, P); // a = 0
  const x3 = mod(m * m - 2n * s, P);
  const y3 = mod(m * (s - x3) - 8n * yy * yy, P);
  const z3 = mod(2n * y * z, P);
  return [x3, y3, z3];
}

function add(p: J, q: J): J {
  if (p[2] === 0n) return q;
  if (q[2] === 0n) return p;
  const z1z1 = mod(p[2] * p[2], P);
  const z2z2 = mod(q[2] * q[2], P);
  const u1 = mod(p[0] * z2z2, P);
  const u2 = mod(q[0] * z1z1, P);
  const s1 = mod(p[1] * q[2] * z2z2, P);
  const s2 = mod(q[1] * p[2] * z1z1, P);
  if (u1 === u2) return s1 === s2 ? dbl(p) : [0n, 1n, 0n];
  const h = mod(u2 - u1, P);
  const r = mod(s2 - s1, P);
  const hh = mod(h * h, P);
  const hhh = mod(h * hh, P);
  const v = mod(u1 * hh, P);
  const x3 = mod(r * r - hhh - 2n * v, P);
  const y3 = mod(r * (v - x3) - s1 * hhh, P);
  const z3 = mod(h * p[2] * q[2], P);
  return [x3, y3, z3];
}

/** k·G in affine coordinates. */
function mulG(k: bigint): [bigint, bigint] {
  let acc: J = [0n, 1n, 0n];
  let base: J = [GX, GY, 1n];
  while (k > 0n) {
    if (k & 1n) acc = add(acc, base);
    base = dbl(base);
    k >>= 1n;
  }
  const zi = inv(acc[2], P);
  const zi2 = mod(zi * zi, P);
  return [mod(acc[0] * zi2, P), mod(acc[1] * zi2 * zi, P)];
}

const toBig = (b: Uint8Array) => (b.length ? BigInt("0x" + toHex(b)) : 0n);
const to32 = (x: bigint) => fromHex(x.toString(16).padStart(64, "0"));

/** Uncompressed public key without prefix: hex(X || Y), 128 hex chars. */
export function publicKeyHex(privHex: string): string {
  const [x, y] = mulG(toBig(fromHex(privHex)));
  return x.toString(16).padStart(64, "0") + y.toString(16).padStart(64, "0");
}

const concat = (...parts: ArrayLike<number>[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** ECDSA-sign a 32-byte digest. Returns hex(r || s || recoveryId), 130 hex chars. */
export async function signHex(privHex: string, digest: Uint8Array): Promise<string> {
  const d = toBig(fromHex(privHex));
  const z = mod(toBig(digest), N);
  // RFC 6979 (HMAC-SHA256)
  const x = to32(d);
  const h1 = to32(z);
  let v: Uint8Array = new Uint8Array(32).fill(1);
  let k: Uint8Array = new Uint8Array(32);
  k = await hmac("SHA-256", k, concat(v, [0], x, h1));
  v = await hmac("SHA-256", k, v);
  k = await hmac("SHA-256", k, concat(v, [1], x, h1));
  v = await hmac("SHA-256", k, v);
  for (;;) {
    v = await hmac("SHA-256", k, v);
    const kk = toBig(v);
    if (kk > 0n && kk < N) {
      const [rx, ry] = mulG(kk);
      const r = mod(rx, N);
      if (r !== 0n) {
        let s = mod(inv(kk, N) * (z + r * d), N);
        if (s !== 0n) {
          let rec = (ry & 1n ? 1 : 0) | (rx >= N ? 2 : 0);
          if (s > N >> 1n) {
            s = N - s;
            rec ^= 1;
          }
          return toHex(to32(r)) + toHex(to32(s)) + rec.toString(16).padStart(2, "0");
        }
      }
    }
    k = await hmac("SHA-256", k, concat(v, [0]));
    v = await hmac("SHA-256", k, v);
  }
}
