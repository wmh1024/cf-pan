/**
 * Small synchronous AES block cipher (table based, after SJCL).
 *
 * MEGA needs tens of thousands of single-block AES operations (v1 password key derivation,
 * node key/attribute decryption, MACs), and AES-ECB/raw CBC without padding are not in WebCrypto.
 * Bulk file data still goes through WebCrypto AES-CTR/CBC.
 */
const ENC = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
const DEC = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
const SBOX = new Uint8Array(256);
const SINV = new Uint8Array(256);

(function precompute() {
  const d = new Uint8Array(256);
  const th = new Uint8Array(256);
  for (let i = 0; i < 256; i++) th[(d[i] = (i << 1) ^ ((i >> 7) * 283)) ^ i] = i;
  let x2 = 0;
  for (let x = 0, xInv = 0; !SBOX[x]; x ^= x2 || 1, xInv = th[xInv] || 1) {
    let s = xInv ^ (xInv << 1) ^ (xInv << 2) ^ (xInv << 3) ^ (xInv << 4);
    s = (s >> 8) ^ (s & 255) ^ 99;
    SBOX[x] = s;
    SINV[s] = x;
    x2 = d[x];
    const x4 = d[x2];
    const x8 = d[x4];
    let tDec = (x8 * 0x1010101) ^ (x4 * 0x10001) ^ (x2 * 0x101) ^ (x * 0x1010100);
    let tEnc = (d[s] * 0x101) ^ (s * 0x1010100);
    for (let i = 0; i < 4; i++) {
      ENC[i][x] = tEnc = (tEnc << 24) ^ (tEnc >>> 8);
      DEC[i][s] = tDec = (tDec << 24) ^ (tDec >>> 8);
    }
  }
})();

/** Big-endian bytes → 32-bit words. */
export function toWords(b: Uint8Array): number[] {
  const out: number[] = [];
  for (let i = 0; i < b.length; i += 4) out.push(((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0);
  return out;
}

export function fromWords(w: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(w.length * 4);
  for (let i = 0; i < w.length; i++) {
    out[i * 4] = w[i] >>> 24;
    out[i * 4 + 1] = (w[i] >>> 16) & 255;
    out[i * 4 + 2] = (w[i] >>> 8) & 255;
    out[i * 4 + 3] = w[i] & 255;
  }
  return out;
}

export class Aes {
  private ek: number[];
  private dk: number[] = [];

  constructor(key: Uint8Array) {
    if (key.length !== 16 && key.length !== 24 && key.length !== 32) throw new Error("bad AES key length");
    const k = toWords(key);
    const n = k.length;
    const ek = k.slice();
    let rcon = 1;
    let i = n;
    for (; i < 4 * n + 28; i++) {
      let t = ek[i - 1];
      if (i % n === 0 || (n === 8 && i % n === 4)) {
        t = (SBOX[t >>> 24] << 24) ^ (SBOX[(t >> 16) & 255] << 16) ^ (SBOX[(t >> 8) & 255] << 8) ^ SBOX[t & 255];
        if (i % n === 0) {
          t = (t << 8) ^ (t >>> 24) ^ (rcon << 24);
          rcon = (rcon << 1) ^ ((rcon >> 7) * 283);
        }
      }
      ek[i] = ek[i - n] ^ t;
    }
    for (let j = 0; i; j++, i--) {
      const t = ek[j & 3 ? i : i - 4];
      this.dk[j] =
        i <= 4 || j < 4
          ? t
          : DEC[0][SBOX[t >>> 24]] ^ DEC[1][SBOX[(t >> 16) & 255]] ^ DEC[2][SBOX[(t >> 8) & 255]] ^ DEC[3][SBOX[t & 255]];
    }
    this.ek = ek;
  }

  private crypt(input: ArrayLike<number>, dec: boolean): number[] {
    const key = dec ? this.dk : this.ek;
    const T = dec ? DEC : ENC;
    const S = dec ? SINV : SBOX;
    let a = input[0] ^ key[0];
    let b = input[dec ? 3 : 1] ^ key[1];
    let c = input[2] ^ key[2];
    let d = input[dec ? 1 : 3] ^ key[3];
    const rounds = key.length / 4 - 2;
    let k = 4;
    for (let r = 0; r < rounds; r++) {
      const a2 = T[0][a >>> 24] ^ T[1][(b >> 16) & 255] ^ T[2][(c >> 8) & 255] ^ T[3][d & 255] ^ key[k];
      const b2 = T[0][b >>> 24] ^ T[1][(c >> 16) & 255] ^ T[2][(d >> 8) & 255] ^ T[3][a & 255] ^ key[k + 1];
      const c2 = T[0][c >>> 24] ^ T[1][(d >> 16) & 255] ^ T[2][(a >> 8) & 255] ^ T[3][b & 255] ^ key[k + 2];
      d = T[0][d >>> 24] ^ T[1][(a >> 16) & 255] ^ T[2][(b >> 8) & 255] ^ T[3][c & 255] ^ key[k + 3];
      k += 4;
      a = a2;
      b = b2;
      c = c2;
    }
    const out = [0, 0, 0, 0];
    for (let i = 0; i < 4; i++) {
      out[dec ? 3 & -i : i] = ((S[a >>> 24] << 24) ^ (S[(b >> 16) & 255] << 16) ^ (S[(c >> 8) & 255] << 8) ^ S[d & 255] ^ key[k++]) >>> 0;
      const t = a;
      a = b;
      b = c;
      c = d;
      d = t;
    }
    return out;
  }

  /** Encrypt one block given as 4 big-endian words. */
  encryptWords(w: ArrayLike<number>): number[] {
    return this.crypt(w, false);
  }

  decryptWords(w: ArrayLike<number>): number[] {
    return this.crypt(w, true);
  }

  /** ECB over a buffer whose length is a multiple of 16. */
  ecbEncrypt(b: Uint8Array): Uint8Array<ArrayBuffer> {
    return this.ecb(b, false);
  }

  ecbDecrypt(b: Uint8Array): Uint8Array<ArrayBuffer> {
    return this.ecb(b, true);
  }

  private ecb(b: Uint8Array, dec: boolean): Uint8Array<ArrayBuffer> {
    const w = toWords(b);
    const out: number[] = [];
    for (let i = 0; i + 4 <= w.length; i += 4) out.push(...this.crypt(w.slice(i, i + 4), dec));
    return fromWords(out);
  }

  /** CBC with an all-zero IV and no padding (input length multiple of 16). */
  cbcEncrypt(b: Uint8Array): Uint8Array<ArrayBuffer> {
    const w = toWords(b);
    let prev = [0, 0, 0, 0];
    const out: number[] = [];
    for (let i = 0; i + 4 <= w.length; i += 4) {
      prev = this.crypt([w[i] ^ prev[0], w[i + 1] ^ prev[1], w[i + 2] ^ prev[2], w[i + 3] ^ prev[3]], false);
      out.push(...prev);
    }
    return fromWords(out);
  }

  cbcDecrypt(b: Uint8Array): Uint8Array<ArrayBuffer> {
    const w = toWords(b);
    let prev = [0, 0, 0, 0];
    const out: number[] = [];
    for (let i = 0; i + 4 <= w.length; i += 4) {
      const blk = w.slice(i, i + 4);
      const p = this.crypt(blk, true);
      out.push(p[0] ^ prev[0], p[1] ^ prev[1], p[2] ^ prev[2], p[3] ^ prev[3]);
      prev = blk;
    }
    return fromWords(out.map((x) => x >>> 0));
  }
}
