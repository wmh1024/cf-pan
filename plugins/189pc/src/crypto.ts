/** Crypto helpers WebCrypto lacks: RSA PKCS#1 v1.5 encryption, AES-ECB, and a resumable MD5. */
import { fromBase64, toBase64, toHex } from "@cf-pan/sdk";

const enc = new TextEncoder();

function bytesToBigInt(b: Uint8Array): bigint {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return r;
}

/** RSA PKCS#1 v1.5 encrypt `text` with a base64 SPKI public key; returns upper-case hex (like Go's RsaEncrypt). */
export async function rsaEncryptHex(spkiBase64: string, text: string): Promise<string> {
  const der = fromBase64(spkiBase64.replace(/-----[^-]+-----|\s+/g, ""));
  // Import as RSA-OAEP only to let WebCrypto parse the SPKI structure; we just need n and e.
  const key = await crypto.subtle.importKey("spki", der, { name: "RSA-OAEP", hash: "SHA-256" }, true, ["encrypt"]);
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
  const nBytes = fromBase64(jwk.n!);
  const n = bytesToBigInt(nBytes);
  const e = bytesToBigInt(fromBase64(jwk.e!));
  let k = nBytes.length;
  if (nBytes[0] === 0) k--;
  const m = enc.encode(text);
  if (m.length > k - 11) throw new Error("RSA message too long");
  const em = new Uint8Array(k);
  em[1] = 2;
  const ps = em.subarray(2, k - m.length - 1);
  crypto.getRandomValues(ps);
  for (let i = 0; i < ps.length; i++) {
    while (ps[i] === 0) ps[i] = crypto.getRandomValues(new Uint8Array(1))[0];
  }
  em.set(m, k - m.length);
  const c = modPow(bytesToBigInt(em), e, n);
  return c.toString(16).padStart(k * 2, "0").toUpperCase();
}

/** AES-ECB with PKCS#7 padding, emulated with one AES-CBC (zero IV) call per block. Returns upper-case hex. */
export async function aesEcbEncryptHex(data: string, key: string): Promise<string> {
  const raw = enc.encode(data);
  const pad = 16 - (raw.length % 16);
  const buf = new Uint8Array(raw.length + pad);
  buf.set(raw);
  buf.fill(pad, raw.length);
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "AES-CBC" }, false, ["encrypt"]);
  const iv = new Uint8Array(16);
  const blocks = await Promise.all(
    Array.from({ length: buf.length / 16 }, (_, i) =>
      crypto.subtle.encrypt({ name: "AES-CBC", iv }, k, buf.slice(i * 16, i * 16 + 16)),
    ),
  );
  const out = new Uint8Array(buf.length);
  blocks.forEach((b, i) => out.set(new Uint8Array(b, 0, 16), i * 16));
  return toHex(out).toUpperCase();
}

// ---------------------------------------------------------------------------
// Resumable MD5 (pure JS). Used for multipart uploads, where the whole-file MD5
// must be carried across separate requests; WebCrypto digests cannot be serialized.
// ---------------------------------------------------------------------------

const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);

export interface Md5State {
  h: number[];
  len: number;
  tail: string;
}

export class Md5 {
  private h: Int32Array;
  private len: number;
  private buf = new Uint8Array(64);
  private bufLen = 0;
  private w = new Int32Array(16);

  constructor(state?: Md5State) {
    this.h = Int32Array.from(state?.h ?? [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]);
    this.len = state?.len ?? 0;
    if (state?.tail) {
      const t = fromBase64(state.tail);
      this.buf.set(t);
      this.bufLen = t.length;
    }
  }

  state(): Md5State {
    return { h: Array.from(this.h), len: this.len, tail: this.bufLen ? toBase64(this.buf.subarray(0, this.bufLen)) : "" };
  }

  private block(b: Uint8Array, o: number) {
    const w = this.w;
    for (let i = 0; i < 16; i++) w[i] = b[o + i * 4] | (b[o + i * 4 + 1] << 8) | (b[o + i * 4 + 2] << 16) | (b[o + i * 4 + 3] << 24);
    let [a, bb, c, d] = this.h;
    for (let i = 0; i < 64; i++) {
      let f: number, g: number;
      if (i < 16) (f = (bb & c) | (~bb & d)), (g = i);
      else if (i < 32) (f = (d & bb) | (~d & c)), (g = (5 * i + 1) & 15);
      else if (i < 48) (f = bb ^ c ^ d), (g = (3 * i + 5) & 15);
      else (f = c ^ (bb | ~d)), (g = (7 * i) & 15);
      const t = d;
      d = c;
      c = bb;
      const x = (a + f + K[i] + w[g]) | 0;
      const s = S[(i >> 4) * 4 + (i & 3)];
      bb = (bb + ((x << s) | (x >>> (32 - s)))) | 0;
      a = t;
    }
    this.h[0] += a;
    this.h[1] += bb;
    this.h[2] += c;
    this.h[3] += d;
  }

  update(data: Uint8Array): this {
    this.len += data.length;
    let off = 0;
    if (this.bufLen) {
      const take = Math.min(64 - this.bufLen, data.length);
      this.buf.set(data.subarray(0, take), this.bufLen);
      this.bufLen += take;
      off = take;
      if (this.bufLen < 64) return this;
      this.block(this.buf, 0);
      this.bufLen = 0;
    }
    for (; off + 64 <= data.length; off += 64) this.block(data, off);
    if (off < data.length) {
      this.buf.set(data.subarray(off));
      this.bufLen = data.length - off;
    }
    return this;
  }

  hex(): string {
    const bits = this.len * 8;
    const padLen = this.bufLen < 56 ? 56 - this.bufLen : 120 - this.bufLen;
    const pad = new Uint8Array(padLen + 8);
    pad[0] = 0x80;
    const dv = new DataView(pad.buffer);
    dv.setUint32(padLen, bits >>> 0, true);
    dv.setUint32(padLen + 4, Math.floor(bits / 2 ** 32) >>> 0, true);
    const len = this.len;
    this.update(pad);
    this.len = len;
    const out = new Uint8Array(16);
    const ov = new DataView(out.buffer);
    for (let i = 0; i < 4; i++) ov.setInt32(i * 4, this.h[i], true);
    return toHex(out);
  }
}
