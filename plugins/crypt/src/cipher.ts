/**
 * rclone-compatible crypt cipher (backend/crypt/cipher.go).
 *
 * - Keys: scrypt(password, salt || built-in salt, N=16384, r=8, p=1) → 80 bytes
 *   = 32 data key (secretbox) + 32 name key (AES-256) + 16 name tweak (EME).
 * - Names: "off" (append suffix), "standard" (PKCS#7 + EME/AES-256 + base32/base64/base32768),
 *   "obfuscate" (simple rotation).
 * - Data: "RCLONE\0\0" + 24-byte nonce, then 64 KiB plaintext blocks each sealed with
 *   NaCl secretbox (16-byte Poly1305 tag), the nonce incremented per block.
 */
import nacl from "tweetnacl";
import scrypt from "scrypt-js";
import { AES } from "./aes";
import { decodeBase32768, encodeBase32768 } from "./base32768";
import { emeTransform } from "./eme";

export const FILE_MAGIC = new Uint8Array([0x52, 0x43, 0x4c, 0x4f, 0x4e, 0x45, 0x00, 0x00]); // "RCLONE\0\0"
export const FILE_NONCE_SIZE = 24;
export const FILE_HEADER_SIZE = FILE_MAGIC.length + FILE_NONCE_SIZE; // 32
export const BLOCK_HEADER_SIZE = 16; // secretbox overhead
export const BLOCK_DATA_SIZE = 64 * 1024;
export const BLOCK_SIZE = BLOCK_HEADER_SIZE + BLOCK_DATA_SIZE;

const DEFAULT_SALT = new Uint8Array([0xa8, 0x0d, 0xf4, 0x3a, 0x8f, 0xbd, 0x03, 0x08, 0xa7, 0xca, 0xb8, 0x3e, 0x58, 0x1f, 0x86, 0xb1]);
const KEY_SIZE = 32 + 32 + 16;

export type NameMode = "off" | "standard" | "obfuscate";
export type NameEncoding = "base32" | "base64" | "base32768";

export class CryptError extends Error {}

const utf8 = new TextEncoder();
const utf8d = new TextDecoder("utf-8", { fatal: true });

/** scrypt key derivation exactly as rclone's `Cipher.Key`. Empty password → all-zero keys. */
export function deriveKey(password: string, salt: string): Uint8Array {
  if (password === "") return new Uint8Array(KEY_SIZE);
  return scrypt.syncScrypt(utf8.encode(password), salt === "" ? DEFAULT_SALT : utf8.encode(salt), 16384, 8, 1, KEY_SIZE);
}

// ---------------------------------------------------------------------------
// File name encodings
// ---------------------------------------------------------------------------

const B32 = "0123456789abcdefghijklmnopqrstuv"; // base32hex, lower case, no padding

function encodeBase32(src: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of src) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function decodeBase32(s: string): Uint8Array {
  if (s.endsWith("=")) throw new CryptError("bad base32 filename encoding");
  // Same acceptance rules as Go's base32.HexEncoding with "=" padding re-added.
  const rem = s.length % 8;
  if (rem === 1 || rem === 3 || rem === 6) throw new CryptError("bad base32 filename encoding");
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of s.toLowerCase()) {
    const v = B32.indexOf(ch);
    if (v < 0) throw new CryptError("bad base32 filename encoding");
    value = ((value << 5) | v) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"; // RawURLEncoding

function encodeBase64(src: Uint8Array): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const b of src) {
    value = ((value << 8) | b) & 0xffff;
    bits += 8;
    while (bits >= 6) {
      out += B64[(value >>> (bits - 6)) & 63];
      bits -= 6;
    }
  }
  if (bits > 0) out += B64[(value << (6 - bits)) & 63];
  return out;
}

function decodeBase64(s: string): Uint8Array {
  if (s.length % 4 === 1) throw new CryptError("illegal base64 data");
  const out: number[] = [];
  let bits = 0;
  let value = 0;
  for (const ch of s) {
    const v = B64.indexOf(ch);
    if (v < 0) throw new CryptError("illegal base64 data");
    value = ((value << 6) | v) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

const ENCODINGS: Record<NameEncoding, { encode(b: Uint8Array): string; decode(s: string): Uint8Array }> = {
  base32: { encode: encodeBase32, decode: decodeBase32 },
  base64: { encode: encodeBase64, decode: decodeBase64 },
  base32768: {
    encode: encodeBase32768,
    decode: (s) => {
      try {
        return decodeBase32768(s);
      } catch (e) {
        throw new CryptError((e as Error).message);
      }
    },
  },
};

// ---------------------------------------------------------------------------
// Version suffixes (rclone lib/version): "name-v2001-02-03-040506-123.ext" keeps its
// version string in plain text when the file name is encrypted.
// ---------------------------------------------------------------------------

const VERSION_RE = /-v\d{4}-\d{2}-\d{2}-\d{6}-\d{3}$/;
const VERSION_LEN = "-v2006-01-02-150405.000".length;

function splitExt(name: string): [string, string] {
  const i = name.lastIndexOf(".");
  let ext = i >= 0 ? name.slice(i) : "";
  let base = name.slice(0, name.length - ext.length);
  if (ext && !base) [base, ext] = [ext, ""];
  return [base, ext];
}

const versionMatch = (name: string) => VERSION_RE.test(splitExt(name)[0]);

/** Returns [versionString, nameWithoutVersion]; versionString is "" if it isn't a valid time. */
function versionRemove(name: string): [string, string] {
  const [base, ext] = splitExt(name);
  if (base.length < VERSION_LEN || base[base.length - 4] !== "-") return ["", name];
  const v = base.slice(base.length - VERSION_LEN);
  const m = /^-v(\d{4})-(\d{2})-(\d{2})-(\d{2})(\d{2})(\d{2})-(\d{3})$/.exec(v);
  if (!m) return ["", name];
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map(Number);
  const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (mo < 1 || mo > 12 || d < 1 || d > dim || h > 23 || mi > 59 || s > 59) return ["", name];
  return [v, base.slice(0, base.length - VERSION_LEN) + ext];
}

function versionAdd(name: string, version: string): string {
  const [base, ext] = splitExt(name);
  return base + version + ext;
}

// ---------------------------------------------------------------------------
// PKCS#7
// ---------------------------------------------------------------------------

function pad(buf: Uint8Array): Uint8Array {
  const padding = 16 - (buf.length % 16);
  const out = new Uint8Array(buf.length + padding);
  out.set(buf);
  out.fill(padding, buf.length);
  return out;
}

function unpad(buf: Uint8Array): Uint8Array {
  if (buf.length === 0 || buf.length % 16 !== 0) throw new CryptError("bad PKCS#7 padding");
  const padding = buf[buf.length - 1];
  if (padding > 16 || padding === 0) throw new CryptError("bad PKCS#7 padding");
  for (let i = 0; i < padding; i++) if (buf[buf.length - 1 - i] !== padding) throw new CryptError("bad PKCS#7 padding");
  return buf.subarray(0, buf.length - padding);
}

const isWellFormed = (s: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);
const QUOTE = 0x21; // '!'

// ---------------------------------------------------------------------------
// Cipher
// ---------------------------------------------------------------------------

export interface CipherOptions {
  mode: NameMode;
  dirNameEncrypt: boolean;
  encoding: NameEncoding;
  suffix: string;
}

export class Cipher {
  readonly dataKey: Uint8Array;
  readonly nameKey: Uint8Array;
  readonly nameTweak: Uint8Array;
  private readonly block: AES;
  private readonly nameKeySum: number;
  private readonly opts: CipherOptions;

  constructor(key: Uint8Array, opts: CipherOptions) {
    this.opts = opts;
    this.dataKey = key.slice(0, 32);
    this.nameKey = key.slice(32, 64);
    this.nameTweak = key.slice(64, 80);
    this.block = new AES(this.nameKey);
    this.nameKeySum = this.nameKey.reduce((a, b) => a + b, 0);
  }

  // --- names ---------------------------------------------------------------

  private encryptSegment(plaintext: string): string {
    if (plaintext === "") return "";
    const ct = emeTransform(this.block, this.nameTweak, pad(utf8.encode(plaintext)), true);
    return ENCODINGS[this.opts.encoding].encode(ct);
  }

  private decryptSegment(ciphertext: string): string {
    if (ciphertext === "") return "";
    const raw = ENCODINGS[this.opts.encoding].decode(ciphertext);
    if (raw.length % 16 !== 0) throw new CryptError("not a multiple of blocksize");
    if (raw.length === 0) throw new CryptError("too short after base32 decode");
    if (raw.length > 2048) throw new CryptError("too long after base32 decode");
    const plain = unpad(emeTransform(this.block, this.nameTweak, raw, false));
    try {
      return utf8d.decode(plain);
    } catch {
      throw new CryptError("bad decryption - utf-8 invalid");
    }
  }

  private obfuscateSegment(plaintext: string): string {
    if (plaintext === "") return "";
    if (!isWellFormed(plaintext)) return "!." + plaintext;
    let dir = 0;
    for (const ch of plaintext) dir += ch.codePointAt(0)!;
    dir %= 256;
    let result = `${dir}.`;
    dir += this.nameKeySum;
    for (const ch of plaintext) {
      const r = ch.codePointAt(0)!;
      if (r === QUOTE) {
        result += "!!";
      } else if (r >= 0x30 && r <= 0x39) {
        const thisdir = (dir % 9) + 1;
        result += String.fromCodePoint(0x30 + ((r - 0x30 + thisdir) % 10));
      } else if ((r >= 0x41 && r <= 0x5a) || (r >= 0x61 && r <= 0x7a)) {
        const thisdir = (dir % 25) + 1;
        let pos = r - 0x41;
        if (pos >= 26) pos -= 6;
        pos = (pos + thisdir) % 52;
        if (pos >= 26) pos += 6;
        result += String.fromCodePoint(0x41 + pos);
      } else if (r >= 0xa0 && r <= 0xff) {
        const thisdir = (dir % 95) + 1;
        result += String.fromCodePoint(0xa0 + ((r - 0xa0 + thisdir) % 96));
      } else if (r >= 0x100) {
        const thisdir = (dir % 127) + 1;
        const base = r - (r % 256);
        const nr = base + ((r - base + thisdir) % 256);
        // Not a valid rune (surrogate range): quote the original instead.
        result += nr >= 0xd800 && nr <= 0xdfff ? "!" + ch : String.fromCodePoint(nr);
      } else {
        result += ch;
      }
    }
    return result;
  }

  private deobfuscateSegment(ciphertext: string): string {
    if (ciphertext === "") return "";
    const dot = ciphertext.indexOf(".");
    if (dot < 0) throw new CryptError("not an encrypted file - no dot");
    const num = ciphertext.slice(0, dot);
    const after = ciphertext.slice(dot + 1);
    if (num === "!") return after;
    if (!/^[+-]?\d+$/.test(num)) throw new CryptError("not an encrypted file - not a number");
    const dir = parseInt(num, 10) + this.nameKeySum;
    let result = "";
    let inQuote = false;
    for (const ch of after) {
      const r = ch.codePointAt(0)!;
      if (inQuote) {
        result += ch;
        inQuote = false;
      } else if (r === QUOTE) {
        inQuote = true;
      } else if (r >= 0x30 && r <= 0x39) {
        const thisdir = (dir % 9) + 1;
        let nr = r - thisdir;
        if (nr < 0x30) nr += 10;
        result += String.fromCodePoint(nr);
      } else if ((r >= 0x41 && r <= 0x5a) || (r >= 0x61 && r <= 0x7a)) {
        const thisdir = (dir % 25) + 1;
        let pos = r - 0x41;
        if (pos >= 26) pos -= 6;
        pos -= thisdir;
        if (pos < 0) pos += 52;
        if (pos >= 26) pos += 6;
        result += String.fromCodePoint(0x41 + pos);
      } else if (r >= 0xa0 && r <= 0xff) {
        const thisdir = (dir % 95) + 1;
        let nr = r - thisdir;
        if (nr < 0xa0) nr += 96;
        result += String.fromCodePoint(nr);
      } else if (r >= 0x100) {
        const thisdir = (dir % 127) + 1;
        const base = r - (r % 256);
        let nr = r - thisdir;
        if (nr < base) nr += 256;
        result += String.fromCodePoint(nr);
      } else {
        result += ch;
      }
    }
    return result;
  }

  private encryptName(name: string, stripVersion: boolean): string {
    let version = "";
    if (stripVersion && versionMatch(name)) {
      const [v, rest] = versionRemove(name);
      if (v) [version, name] = [v, rest];
    }
    const out = this.opts.mode === "standard" ? this.encryptSegment(name) : this.obfuscateSegment(name);
    return version ? versionAdd(out, version) : out;
  }

  private decryptName(name: string, stripVersion: boolean): string {
    let version = "";
    if (stripVersion && versionMatch(name)) {
      const [v, rest] = versionRemove(name);
      if (v) [version, name] = [v, rest];
    }
    const out = this.opts.mode === "standard" ? this.decryptSegment(name) : this.deobfuscateSegment(name);
    return version ? versionAdd(out, version) : out;
  }

  /** Encrypt a single file name (one path segment). */
  encryptFileName(name: string): string {
    if (this.opts.mode === "off") return name + this.opts.suffix;
    return this.encryptName(name, true);
  }

  /** Encrypt a single directory name (one path segment). */
  encryptDirName(name: string): string {
    if (this.opts.mode === "off" || !this.opts.dirNameEncrypt) return name;
    return this.encryptName(name, false);
  }

  /** Decrypt a single file name; throws CryptError if it isn't one of ours. */
  decryptFileName(name: string): string {
    if (this.opts.mode === "off") {
      const suffix = this.opts.suffix;
      if (name.length === suffix.length || !name.endsWith(suffix)) throw new CryptError("not an encrypted file - does not match suffix");
      const plain = name.slice(0, name.length - suffix.length);
      if (versionMatch(plain) && versionRemove(plain)[1] === "") throw new CryptError("not an encrypted file");
      return plain;
    }
    return this.decryptName(name, true);
  }

  /** Decrypt a single directory name; throws CryptError if it isn't one of ours. */
  decryptDirName(name: string): string {
    if (this.opts.mode === "off" || !this.opts.dirNameEncrypt) return name;
    try {
      return this.decryptName(name, false);
    } catch (err) {
      // Directories named by rclone < 1.76 kept a version-like suffix in plain text.
      if (versionMatch(name)) {
        try {
          return this.decryptName(name, true);
        } catch {
          /* fall through to the original error */
        }
      }
      throw err;
    }
  }

  // --- data ----------------------------------------------------------------

  static encryptedSize(size: number): number {
    const blocks = Math.floor(size / BLOCK_DATA_SIZE);
    const residue = size % BLOCK_DATA_SIZE;
    let out = FILE_HEADER_SIZE + blocks * BLOCK_SIZE;
    if (residue !== 0) out += BLOCK_HEADER_SIZE + residue;
    return out;
  }

  /** Plaintext size of an encrypted file, or throws if the size cannot be valid. */
  static decryptedSize(size: number): number {
    size -= FILE_HEADER_SIZE;
    if (size < 0) throw new CryptError("file is too short to be encrypted");
    const blocks = Math.floor(size / BLOCK_SIZE);
    let residue = size % BLOCK_SIZE;
    if (residue !== 0) {
      residue -= BLOCK_HEADER_SIZE;
      if (residue <= 0) throw new CryptError("file has truncated block header");
    }
    return blocks * BLOCK_DATA_SIZE + residue;
  }

  /** Encrypt a plaintext stream into rclone's format (header + sealed blocks). */
  encryptStream(input: ReadableStream<Uint8Array>, nonce: Uint8Array = crypto.getRandomValues(new Uint8Array(FILE_NONCE_SIZE))): ReadableStream<Uint8Array> {
    const n = Uint8Array.from(nonce);
    const key = this.dataKey;
    const reader = new ByteReader(input);
    let headerSent = false;
    return new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        if (!headerSent) {
          const header = new Uint8Array(FILE_HEADER_SIZE);
          header.set(FILE_MAGIC);
          header.set(n, FILE_MAGIC.length);
          ctrl.enqueue(header);
          headerSent = true;
          return;
        }
        const block = await reader.readFull(BLOCK_DATA_SIZE);
        if (block.length === 0) {
          ctrl.close();
          return;
        }
        ctrl.enqueue(nacl.secretbox(block, n, key));
        nonceIncrement(n);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
  }

  /**
   * Decrypt sealed blocks. `input` must start at a block boundary and `nonce` must already
   * be advanced to that block. The first `discard` plaintext bytes are dropped and at most
   * `limit` bytes are emitted (undefined = until the end).
   */
  decryptStream(input: ReadableStream<Uint8Array> | ByteReader, nonce: Uint8Array, discard: number, limit?: number): ReadableStream<Uint8Array> {
    const n = Uint8Array.from(nonce);
    const key = this.dataKey;
    const reader = input instanceof ByteReader ? input : new ByteReader(input);
    let remaining = limit ?? Infinity;
    let skip = discard;
    return new ReadableStream<Uint8Array>({
      async pull(ctrl) {
        if (remaining <= 0) {
          await reader.cancel();
          ctrl.close();
          return;
        }
        const sealed = await reader.readFull(BLOCK_SIZE);
        if (sealed.length === 0) {
          ctrl.close();
          return;
        }
        if (sealed.length <= BLOCK_HEADER_SIZE) throw new CryptError("file has truncated block header");
        const plain = nacl.secretbox.open(sealed, n, key);
        if (!plain) throw new CryptError("failed to authenticate decrypted block - bad password?");
        nonceIncrement(n);
        let out = plain.subarray(Math.min(skip, plain.length));
        skip = 0;
        if (out.length > remaining) out = out.subarray(0, remaining);
        remaining -= out.length;
        if (out.length) ctrl.enqueue(out);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
  }
}

/** Parse a file header; returns the nonce. */
export function parseHeader(header: Uint8Array): Uint8Array {
  if (header.length < FILE_HEADER_SIZE) throw new CryptError("file is too short to be encrypted");
  for (let i = 0; i < FILE_MAGIC.length; i++) {
    if (header[i] !== FILE_MAGIC[i]) throw new CryptError("not an encrypted file - bad magic string");
  }
  return header.slice(FILE_MAGIC.length, FILE_HEADER_SIZE);
}

export function nonceIncrement(n: Uint8Array, from = 0) {
  for (let i = from; i < n.length; i++) {
    n[i] = (n[i] + 1) & 0xff;
    if (n[i] !== 0) break;
  }
}

/** Add a block count to the nonce (little endian, as rclone's `nonce.add`). */
export function nonceAdd(n: Uint8Array, x: number) {
  let carry = 0;
  for (let i = 0; i < 8; i++) {
    carry += n[i] + (x % 256);
    x = Math.floor(x / 256);
    n[i] = carry & 0xff;
    carry >>= 8;
  }
  if (carry !== 0) nonceIncrement(n, 8);
}

/** Reads exact byte counts from a stream, buffering partial chunks. */
export class ByteReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private pending: Uint8Array = new Uint8Array(0);
  private done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  /** Read up to `size` bytes, fewer only at end of stream. */
  async readFull(size: number): Promise<Uint8Array> {
    if (this.pending.length >= size) {
      const out = this.pending.subarray(0, size);
      this.pending = this.pending.subarray(size);
      return out;
    }
    const buf = new Uint8Array(size);
    let len = 0;
    for (;;) {
      if (this.pending.length) {
        const take = Math.min(size - len, this.pending.length);
        buf.set(this.pending.subarray(0, take), len);
        len += take;
        this.pending = this.pending.subarray(take);
      }
      if (len === size || this.done) break;
      const r = await this.reader.read();
      if (r.done) this.done = true;
      else this.pending = r.value;
    }
    return buf.subarray(0, len);
  }

  cancel(reason?: unknown): Promise<void> {
    this.done = true;
    return this.reader.cancel(reason).catch(() => {});
  }
}
