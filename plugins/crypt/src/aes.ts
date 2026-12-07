/**
 * Minimal synchronous AES block cipher (encrypt + decrypt of single 16-byte blocks).
 *
 * rclone's file name encryption (EME) needs raw AES block decryption, which WebCrypto
 * does not expose, and it runs on every listed name, so a small synchronous
 * implementation is both simpler and much faster than per-block WebCrypto calls.
 */

const SBOX = new Uint8Array(256);
const INV_SBOX = new Uint8Array(256);
const xtime = (b: number) => ((b << 1) ^ (b & 0x80 ? 0x1b : 0)) & 0xff;

function gmul(a: number, b: number): number {
  let p = 0;
  while (b) {
    if (b & 1) p ^= a;
    a = xtime(a);
    b >>= 1;
  }
  return p;
}

{
  // Build the S-box from the multiplicative inverse in GF(2^8) plus the affine transform.
  let p = 1;
  let q = 1;
  const rotl = (x: number, s: number) => ((x << s) | (x >> (8 - s))) & 0xff;
  do {
    p = p ^ xtime(p); // multiply by 3
    q ^= q << 1;
    q ^= q << 2;
    q ^= q << 4;
    q &= 0xff;
    if (q & 0x80) q ^= 0x09; // divide by 3
    SBOX[p] = q ^ rotl(q, 1) ^ rotl(q, 2) ^ rotl(q, 3) ^ rotl(q, 4) ^ 0x63;
  } while (p !== 1);
  SBOX[0] = 0x63;
  for (let i = 0; i < 256; i++) INV_SBOX[SBOX[i]] = i;
}

const MUL9 = new Uint8Array(256);
const MUL11 = new Uint8Array(256);
const MUL13 = new Uint8Array(256);
const MUL14 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  MUL9[i] = gmul(i, 9);
  MUL11[i] = gmul(i, 11);
  MUL13[i] = gmul(i, 13);
  MUL14[i] = gmul(i, 14);
}

export class AES {
  private readonly rk: Uint8Array;
  private readonly rounds: number;

  constructor(key: Uint8Array) {
    const nk = key.length / 4;
    if (![4, 6, 8].includes(nk)) throw new Error("AES key must be 16, 24 or 32 bytes");
    this.rounds = nk + 6;
    const words = 4 * (this.rounds + 1);
    const rk = new Uint8Array(words * 4);
    rk.set(key);
    let rcon = 1;
    for (let i = nk; i < words; i++) {
      let t0 = rk[(i - 1) * 4];
      let t1 = rk[(i - 1) * 4 + 1];
      let t2 = rk[(i - 1) * 4 + 2];
      let t3 = rk[(i - 1) * 4 + 3];
      if (i % nk === 0) {
        const tmp = t0;
        t0 = SBOX[t1] ^ rcon;
        t1 = SBOX[t2];
        t2 = SBOX[t3];
        t3 = SBOX[tmp];
        rcon = xtime(rcon);
      } else if (nk > 6 && i % nk === 4) {
        t0 = SBOX[t0];
        t1 = SBOX[t1];
        t2 = SBOX[t2];
        t3 = SBOX[t3];
      }
      const o = i * 4;
      const b = (i - nk) * 4;
      rk[o] = rk[b] ^ t0;
      rk[o + 1] = rk[b + 1] ^ t1;
      rk[o + 2] = rk[b + 2] ^ t2;
      rk[o + 3] = rk[b + 3] ^ t3;
    }
    this.rk = rk;
  }

  private addRoundKey(s: Uint8Array, round: number) {
    const o = round * 16;
    for (let i = 0; i < 16; i++) s[i] ^= this.rk[o + i];
  }

  /** Encrypt one 16-byte block from `src` into `dst` (may alias). */
  encrypt(dst: Uint8Array, src: Uint8Array): void {
    const s = Uint8Array.from(src.subarray(0, 16));
    const t = new Uint8Array(16);
    this.addRoundKey(s, 0);
    for (let round = 1; round <= this.rounds; round++) {
      // SubBytes + ShiftRows
      for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[r + 4 * c] = SBOX[s[r + 4 * ((c + r) & 3)]];
      if (round !== this.rounds) {
        // MixColumns
        for (let c = 0; c < 4; c++) {
          const a0 = t[4 * c], a1 = t[4 * c + 1], a2 = t[4 * c + 2], a3 = t[4 * c + 3];
          const all = a0 ^ a1 ^ a2 ^ a3;
          s[4 * c] = a0 ^ all ^ xtime(a0 ^ a1);
          s[4 * c + 1] = a1 ^ all ^ xtime(a1 ^ a2);
          s[4 * c + 2] = a2 ^ all ^ xtime(a2 ^ a3);
          s[4 * c + 3] = a3 ^ all ^ xtime(a3 ^ a0);
        }
      } else {
        s.set(t);
      }
      this.addRoundKey(s, round);
    }
    dst.set(s);
  }

  /** Decrypt one 16-byte block from `src` into `dst` (may alias). */
  decrypt(dst: Uint8Array, src: Uint8Array): void {
    const s = Uint8Array.from(src.subarray(0, 16));
    const t = new Uint8Array(16);
    this.addRoundKey(s, this.rounds);
    for (let round = this.rounds - 1; round >= 0; round--) {
      // InvShiftRows + InvSubBytes
      for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) t[r + 4 * ((c + r) & 3)] = INV_SBOX[s[r + 4 * c]];
      s.set(t);
      this.addRoundKey(s, round);
      if (round !== 0) {
        // InvMixColumns
        for (let c = 0; c < 4; c++) {
          const a0 = s[4 * c], a1 = s[4 * c + 1], a2 = s[4 * c + 2], a3 = s[4 * c + 3];
          s[4 * c] = MUL14[a0] ^ MUL11[a1] ^ MUL13[a2] ^ MUL9[a3];
          s[4 * c + 1] = MUL9[a0] ^ MUL14[a1] ^ MUL11[a2] ^ MUL13[a3];
          s[4 * c + 2] = MUL13[a0] ^ MUL9[a1] ^ MUL14[a2] ^ MUL11[a3];
          s[4 * c + 3] = MUL11[a0] ^ MUL13[a1] ^ MUL9[a2] ^ MUL14[a3];
        }
      }
    }
    dst.set(s);
  }
}
