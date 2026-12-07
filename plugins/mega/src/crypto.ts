/** MEGA key derivation, RSA session decryption, attributes, TOTP and hashcash. */
import { fromBase64, hmac, toBase64 } from "@cf-pan/sdk";
import { Aes, fromWords, toWords } from "./aes";

const enc = new TextEncoder();
const dec = new TextDecoder();

export const b64 = (b: Uint8Array) => toBase64(b, true);
export const unb64 = (s: string) => fromBase64(s);

function padNull(b: Uint8Array, q: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(Math.ceil(b.length / q) * q);
  out.set(b);
  return out;
}

/** v1 account: password_key(). */
export function passwordKey(password: string): Uint8Array<ArrayBuffer> {
  const a = toWords(padNull(enc.encode(password), 4));
  const ciphers: Aes[] = [];
  for (let j = 0; j < a.length; j += 4) {
    ciphers.push(new Aes(fromWords([a[j] ?? 0, a[j + 1] ?? 0, a[j + 2] ?? 0, a[j + 3] ?? 0])));
  }
  let pkey = [0x93c467e3, 0x7db0c7a4, 0xd1be3f81, 0x0152cb56];
  for (let i = 65536; i > 0; i--) for (const c of ciphers) pkey = c.encryptWords(pkey);
  return fromWords(pkey);
}

/** v1 account: stringhash(email, passkey). */
export function stringHash(s: string, key: Uint8Array): string {
  const a = toWords(padNull(enc.encode(s), 4));
  let h = [0, 0, 0, 0];
  a.forEach((v, i) => (h[i & 3] ^= v));
  const c = new Aes(key);
  for (let i = 16384; i > 0; i--) h = c.encryptWords(h);
  return b64(fromWords([h[0], h[2]]));
}

/** v2 account: PBKDF2-SHA512(password, salt, 100000) → [passkey(16) | authKey(16)]. */
export async function pbkdf2(password: string, salt: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 100000, hash: "SHA-512" }, k, 256));
}

function bigFrom(b: Uint8Array): bigint {
  let s = "0x0";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return BigInt(s);
}

function bigBytes(n: bigint): Uint8Array {
  let h = n.toString(16);
  if (h.length & 1) h = "0" + h;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
  return out;
}

function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

/** Read a MEGA MPI (16-bit bit length + big-endian bytes). */
function mpi(b: Uint8Array, off: number): [bigint, number] {
  const len = (b[off] * 256 + b[off + 1] + 7) >> 3;
  return [bigFrom(b.subarray(off + 2, off + 2 + len)), off + 2 + len];
}

/** decryptSessionId(): RSA-decrypt `csid` with the master-key-encrypted private key. */
export function decryptSessionId(privk: string, csid: string, master: Uint8Array): string {
  const pk = new Aes(master).ecbDecrypt(unb64(privk));
  const [p, o1] = mpi(pk, 0);
  const [q, o2] = mpi(pk, o1);
  const [d] = mpi(pk, o2);
  const [m] = mpi(unb64(csid), 0);
  // CRT: same result as m^d mod pq, about 4x faster.
  const m1 = modPow(m, d % (p - 1n), p);
  const m2 = modPow(m, d % (q - 1n), q);
  const qInv = modPow(q, p - 2n, p);
  const h = (((m1 - m2) % p) + p) % p;
  const r = m2 + ((h * qInv) % p) * q;
  return b64(bigBytes(r).subarray(0, 43));
}

export type Attr = Record<string, unknown> & { n?: string };

export function decryptAttr(key: Uint8Array, data: string): Attr | null {
  const raw = unb64(data);
  if (raw.length % 16) return null;
  const buf = new Aes(key).cbcDecrypt(raw);
  if (dec.decode(buf.subarray(0, 4)) !== "MEGA") return null;
  let s = dec.decode(buf.subarray(4)).replace(/\0+$/, "");
  const m = /{".*"}/s.exec(s);
  if (m) s = m[0];
  try {
    return JSON.parse(s) as Attr;
  } catch {
    return null;
  }
}

export function encryptAttr(key: Uint8Array, attr: Attr): string {
  const body = enc.encode("MEGA" + JSON.stringify(attr));
  return b64(new Aes(key).cbcEncrypt(padNull(body, 16)));
}

export function randomWords(n: number): number[] {
  return [...crypto.getRandomValues(new Uint32Array(n))];
}

export function randString(n: number): string {
  const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return [...crypto.getRandomValues(new Uint8Array(n))].map((x) => abc[x % abc.length]).join("");
}

/** RFC 6238 TOTP (SHA-1, 6 digits, 30 s) from a base32 secret. */
export async function totp(secret: string): Promise<string> {
  const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let val = 0;
  const key: number[] = [];
  for (const ch of secret.toUpperCase().replace(/[\s=-]/g, "")) {
    const i = alpha.indexOf(ch);
    if (i < 0) throw new Error("invalid 2FA secret");
    val = (val << 5) | i;
    bits += 5;
    if (bits >= 8) {
      key.push((val >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const counter = Math.floor(Date.now() / 30000);
  const msg = new Uint8Array(8);
  new DataView(msg.buffer).setUint32(0, Math.floor(counter / 2 ** 32));
  new DataView(msg.buffer).setUint32(4, counter >>> 0);
  const h = await hmac("SHA-1", new Uint8Array(key), msg);
  const o = h[19] & 15;
  const code = (((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1e6;
  return String(code).padStart(6, "0");
}

/**
 * Solve a MEGA hashcash challenge (`X-Hashcash: 1:<easiness>:<ts>:<token>`), as in go-mega's
 * gencash(): find a 4-byte prefix so that SHA-256(prefix | token×262144) ≤ threshold.
 * Returns the header value to send back, or null when unsolvable within `deadline`.
 */
export async function solveHashcash(header: string, deadline: number): Promise<string | null> {
  const parts = header.split(":");
  if (parts.length !== 4 || parts[0] !== "1") return null;
  const easiness = Number(parts[1]);
  if (!Number.isInteger(easiness) || easiness < 0 || easiness > 255) return null;
  const token = parts[3];
  const threshold = ((((easiness & 63) << 1) + 1) << (((easiness >> 6) * 7) + 3)) >>> 0;
  const tok = padNull(unb64(token), 16);
  const SLOT = 48;
  const REPS = 262144;
  const buf = new Uint8Array(4 + REPS * SLOT);
  for (let i = 0; i < REPS; i++) buf.set(tok, 4 + i * SLOT);
  for (;;) {
    for (let j = 0; j < 4; j++) {
      buf[j] = (buf[j] + 1) & 255;
      if (buf[j] !== 0) break;
      if (j === 3) return null;
    }
    const h = new DataView(await crypto.subtle.digest("SHA-256", buf));
    if (h.getUint32(0) <= threshold) return `1:${token}:${b64(buf.subarray(0, 4))}`;
    if (Date.now() > deadline) return null;
  }
}
