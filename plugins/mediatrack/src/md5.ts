/**
 * Incremental MD5 whose state can be serialised to JSON, so a whole-file hash can be built
 * across multipart requests that may land on different isolates (DigestStream state cannot be saved).
 */
export interface Md5State {
  h: number[];
  /** Pending bytes (< 64) as hex. */
  tail: string;
  /** Total bytes consumed. */
  len: number;
}

const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);

export class Md5 {
  private h: Int32Array;
  private buf = new Uint8Array(64);
  private n = 0;
  private len: number;
  private w = new Int32Array(16);

  constructor(state?: Md5State) {
    this.h = Int32Array.from(state?.h ?? [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]);
    this.len = state?.len ?? 0;
    if (state?.tail) {
      for (let i = 0; i < state.tail.length; i += 2) this.buf[this.n++] = parseInt(state.tail.substr(i, 2), 16);
    }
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
      bb = (bb + ((x << S[i]) | (x >>> (32 - S[i])))) | 0;
      a = t;
    }
    this.h[0] += a;
    this.h[1] += bb;
    this.h[2] += c;
    this.h[3] += d;
  }

  update(data: Uint8Array): this {
    this.len += data.length;
    let i = 0;
    if (this.n > 0) {
      const take = Math.min(64 - this.n, data.length);
      this.buf.set(data.subarray(0, take), this.n);
      this.n += take;
      i = take;
      if (this.n < 64) return this;
      this.block(this.buf, 0);
      this.n = 0;
    }
    for (; i + 64 <= data.length; i += 64) this.block(data, i);
    if (i < data.length) {
      this.buf.set(data.subarray(i), 0);
      this.n = data.length - i;
    }
    return this;
  }

  state(): Md5State {
    let tail = "";
    for (let i = 0; i < this.n; i++) tail += this.buf[i].toString(16).padStart(2, "0");
    return { h: [...this.h], tail, len: this.len };
  }

  hex(): string {
    const bits = this.len * 8;
    const pad = new Uint8Array(((this.n < 56 ? 56 : 120) - this.n) + 8);
    pad[0] = 0x80;
    const dv = new DataView(pad.buffer);
    dv.setUint32(pad.length - 8, bits >>> 0, true);
    dv.setUint32(pad.length - 4, Math.floor(bits / 2 ** 32), true);
    const len = this.len;
    this.update(pad);
    this.len = len;
    let out = "";
    for (const v of this.h) for (let i = 0; i < 4; i++) out += ((v >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
    return out;
  }
}
