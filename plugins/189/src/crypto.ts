/** Crypto helpers not provided by WebCrypto: RSA PKCS#1 v1.5 encryption, AES-ECB, resumable MD5. */
import { fromBase64, toHex } from "@cf-pan/sdk";

const bytesToBig = (b: Uint8Array): bigint => (b.length ? BigInt("0x" + toHex(b)) : 0n);

function bigToBytes(n: bigint, len: number): Uint8Array<ArrayBuffer> {
  const hex = n.toString(16).padStart(len * 2, "0");
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n;
  let b = base % mod;
  while (exp > 0n) {
    if (exp & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
    exp >>= 1n;
  }
  return r;
}

/** RSA PKCS#1 v1.5 encryption with a base64 SPKI public key (PEM armour optional). */
export async function rsaEncrypt(pubKey: string, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const der = fromBase64(pubKey.replace(/-----[^-]+-----/g, "").replace(/\s+/g, ""));
  // Import only to let WebCrypto parse the ASN.1; the modulus/exponent come back via JWK.
  const key = await crypto.subtle.importKey("spki", der, { name: "RSA-OAEP", hash: "SHA-1" }, true, ["encrypt"]);
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
  const n = bytesToBig(fromBase64(jwk.n!));
  const e = bytesToBig(fromBase64(jwk.e!));
  const k = Math.ceil(n.toString(16).length / 2);
  if (data.length > k - 11) throw new Error("RSA message too long");
  const em = new Uint8Array(k);
  em[1] = 2;
  const ps = em.subarray(2, k - data.length - 1);
  crypto.getRandomValues(ps);
  for (let i = 0; i < ps.length; i++) while (ps[i] === 0) ps[i] = crypto.getRandomValues(new Uint8Array(1))[0];
  em.set(data, k - data.length);
  return bigToBytes(modPow(bytesToBig(em), e, n), k);
}

/** AES-ECB with PKCS#7 padding, emulated block by block with AES-CBC and a zero IV. */
export async function aesEcbEncrypt(data: Uint8Array, keyBytes: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey("raw", new Uint8Array(keyBytes), { name: "AES-CBC" }, false, ["encrypt"]);
  const pad = 16 - (data.length % 16);
  const padded = new Uint8Array(data.length + pad);
  padded.set(data);
  padded.fill(pad, data.length);
  const out = new Uint8Array(padded.length);
  const iv = new Uint8Array(16);
  for (let i = 0; i < padded.length; i += 16) {
    const c = await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, padded.subarray(i, i + 16));
    out.set(new Uint8Array(c, 0, 16), i);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Resumable MD5 (state is JSON-serialisable so it can live in ctx.state between multipart calls).
// ---------------------------------------------------------------------------

const S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
const K = Array.from({ length: 64 }, (_, i) => (Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);

export interface Md5State {
  h: number[];
  tail: string; // hex of unprocessed bytes (< 64)
  len: number;
}

export class Md5 {
  private h: number[];
  private buf = new Uint8Array(64);
  private bufLen = 0;
  private len: number;
  private m = new Int32Array(16);

  constructor(state?: Md5State) {
    this.h = state ? [...state.h] : [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
    this.len = state?.len ?? 0;
    if (state?.tail) {
      for (let i = 0; i < state.tail.length / 2; i++) this.buf[i] = parseInt(state.tail.substr(i * 2, 2), 16);
      this.bufLen = state.tail.length / 2;
    }
  }

  state(): Md5State {
    return { h: [...this.h], tail: toHex(this.buf.subarray(0, this.bufLen)), len: this.len };
  }

  private block(b: Uint8Array, off: number) {
    const m = this.m;
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      m[i] = b[j] | (b[j + 1] << 8) | (b[j + 2] << 16) | (b[j + 3] << 24);
    }
    let [a, bb, c, d] = this.h;
    for (let i = 0; i < 64; i++) {
      let f: number;
      let g: number;
      if (i < 16) {
        f = (bb & c) | (~bb & d);
        g = i;
      } else if (i < 32) {
        f = (d & bb) | (~d & c);
        g = (5 * i + 1) & 15;
      } else if (i < 48) {
        f = bb ^ c ^ d;
        g = (3 * i + 5) & 15;
      } else {
        f = c ^ (bb | ~d);
        g = (7 * i) & 15;
      }
      f = (f + a + K[i] + m[g]) | 0;
      a = d;
      d = c;
      c = bb;
      const s = S[(i >> 4) * 4 + (i & 3)];
      bb = (bb + ((f << s) | (f >>> (32 - s)))) | 0;
    }
    this.h[0] = (this.h[0] + a) | 0;
    this.h[1] = (this.h[1] + bb) | 0;
    this.h[2] = (this.h[2] + c) | 0;
    this.h[3] = (this.h[3] + d) | 0;
  }

  update(data: Uint8Array): this {
    this.len += data.length;
    let i = 0;
    if (this.bufLen) {
      const take = Math.min(64 - this.bufLen, data.length);
      this.buf.set(data.subarray(0, take), this.bufLen);
      this.bufLen += take;
      i = take;
      if (this.bufLen < 64) return this;
      this.block(this.buf, 0);
      this.bufLen = 0;
    }
    for (; i + 64 <= data.length; i += 64) this.block(data, i);
    if (i < data.length) {
      this.buf.set(data.subarray(i), 0);
      this.bufLen = data.length - i;
    }
    return this;
  }

  hex(): string {
    const bits = this.len * 8;
    const padLen = this.bufLen < 56 ? 56 - this.bufLen : 120 - this.bufLen;
    const pad = new Uint8Array(padLen + 8);
    pad[0] = 0x80;
    const lo = bits >>> 0;
    const hi = Math.floor(bits / 2 ** 32) >>> 0;
    for (let i = 0; i < 4; i++) {
      pad[padLen + i] = (lo >>> (8 * i)) & 0xff;
      pad[padLen + 4 + i] = (hi >>> (8 * i)) & 0xff;
    }
    const len = this.len;
    this.update(pad);
    this.len = len;
    const out = new Uint8Array(16);
    for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) out[i * 4 + j] = (this.h[i] >>> (8 * j)) & 0xff;
    return toHex(out);
  }
}
