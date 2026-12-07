/** Crypto / encoding helpers for the 139 driver (WebCrypto + BigInt only). */
import { fromBase64, md5Hex, toBase64 } from "@cf-pan/sdk";

const enc = new TextEncoder();
const dec = new TextDecoder();

export const utf8 = (s: string) => enc.encode(s);
export const fromUtf8 = (b: Uint8Array) => dec.decode(b);
export const b64 = (s: string) => toBase64(utf8(s));

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
export function randomString(n: number): string {
  const r = crypto.getRandomValues(new Uint8Array(n));
  let s = "";
  for (const x of r) s += ALNUM[x % ALNUM.length];
  return s;
}

/**
 * mcloud-sign: md5(md5(base64(sorted chars of encodeURIComponent(body))) + md5(ts:rand)), upper-case.
 * Go's QueryEscape + the replacements in OpenList produce exactly JS encodeURIComponent output.
 */
export async function calSign(body: string, ts: string, rand: string): Promise<string> {
  const sorted = encodeURIComponent(body).split("").sort().join("");
  const res = (await md5Hex(b64(sorted))) + (await md5Hex(`${ts}:${rand}`));
  return (await md5Hex(res)).toUpperCase();
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const aesKey = (raw: Uint8Array<ArrayBuffer>, usages: KeyUsage[]) => crypto.subtle.importKey("raw", raw, { name: "AES-CBC" }, false, usages);

/** AES-CBC + PKCS#7 (WebCrypto pads/unpads itself). */
export async function aesCbcEncrypt(plain: Uint8Array<ArrayBuffer>, key: Uint8Array<ArrayBuffer>, iv: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv }, await aesKey(key, ["encrypt"]), plain));
}

export async function aesCbcDecrypt(ct: Uint8Array<ArrayBuffer>, key: Uint8Array<ArrayBuffer>, iv: Uint8Array<ArrayBuffer>) {
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv }, await aesKey(key, ["decrypt"]), ct));
}

/**
 * AES-ECB/PKCS#7 decrypt emulated with one AES-CBC (zero IV) call:
 * a forged trailing block decrypting to a full padding block keeps WebCrypto's padding
 * check happy, then each block is un-chained by XOR with the previous ciphertext block.
 */
export async function aesEcbDecrypt(ct: Uint8Array<ArrayBuffer>, keyRaw: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  if (ct.length === 0 || ct.length % 16 !== 0) throw new Error("AES ECB decrypt: ciphertext is not a multiple of the block size");
  const key = await aesKey(keyRaw, ["encrypt", "decrypt"]);
  const zero = new Uint8Array(16);
  const last = ct.subarray(ct.length - 16);
  const pad = new Uint8Array(16).map((_, i) => 0x10 ^ last[i]);
  const forged = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: zero }, key, pad)).subarray(0, 16);
  const p = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: zero }, key, concat(ct, forged)));
  for (let i = p.length - 1; i >= 16; i--) p[i] ^= ct[i - 16];
  const n = p[p.length - 1];
  if (n === 0 || n > 16 || n > p.length) throw new Error("pkcs7: invalid padding");
  return p.subarray(0, p.length - n);
}

/** base64(iv || AES-CBC(json)) request body, as used by the 139 encrypted endpoints. */
export async function encryptPayload(json: string, key: Uint8Array<ArrayBuffer>): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(16));
  return toBase64(concat(iv, await aesCbcEncrypt(utf8(json), key, iv)));
}

/** Inverse of `encryptPayload`; plain JSON responses are passed through. */
export async function decryptPayload(text: string, key: Uint8Array<ArrayBuffer>): Promise<string> {
  if (text.startsWith("{")) return text;
  const raw = fromBase64(text.trim());
  if (raw.length < 16) throw new Error(`decoded response is too short to be encrypted (${raw.length} bytes)`);
  return fromUtf8(await aesCbcDecrypt(raw.slice(16), key, raw.slice(0, 16)));
}

const bytesToBig = (b: Uint8Array) => {
  let n = 0n;
  for (const x of b) n = (n << 8n) | BigInt(x);
  return n;
};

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

/** RSA PKCS#1 v1.5 encryption with an SPKI (base64 DER) public key; returns base64. */
export async function rsaEncryptPkcs1(spkiB64: string, data: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("spki", fromBase64(spkiB64), { name: "RSA-OAEP", hash: "SHA-1" }, true, ["encrypt"]);
  const jwk = (await crypto.subtle.exportKey("jwk", key)) as JsonWebKey;
  const nBytes = fromBase64(jwk.n!);
  const n = bytesToBig(nBytes);
  const e = bytesToBig(fromBase64(jwk.e!));
  const k = nBytes[0] === 0 ? nBytes.length - 1 : nBytes.length;
  if (data.length > k - 11) throw new Error("RSA: message too long");
  const ps = new Uint8Array(k - 3 - data.length);
  for (let i = 0; i < ps.length; i++) {
    let v = 0;
    while (v === 0) v = crypto.getRandomValues(new Uint8Array(1))[0];
    ps[i] = v;
  }
  const em = concat(new Uint8Array([0, 2]), ps, new Uint8Array([0]), data);
  let c = modPow(bytesToBig(em), e, n);
  const out = new Uint8Array(k);
  for (let i = k - 1; i >= 0; i--) {
    out[i] = Number(c & 0xffn);
    c >>= 8n;
  }
  return toBase64(out);
}

/** Go strconv.QuoteToASCII without the surrounding quotes. */
export function quoteToAscii(s: string): string {
  const esc: Record<number, string> = { 7: "\\a", 8: "\\b", 12: "\\f", 10: "\\n", 13: "\\r", 9: "\\t", 11: "\\v", 34: '\\"', 92: "\\\\" };
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (esc[cp]) out += esc[cp];
    else if (cp >= 0x20 && cp < 0x7f) out += ch;
    else if (cp < 0x20 || cp === 0x7f) out += "\\x" + cp.toString(16).padStart(2, "0");
    else if (cp < 0x10000) out += "\\u" + cp.toString(16).padStart(4, "0");
    else out += "\\U" + cp.toString(16).padStart(8, "0");
  }
  return out;
}

/** "20060102150405" in China time → epoch ms. */
export function cnTime(t: string | undefined): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(t ?? "");
  if (!m) return undefined;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 8 * 3600_000;
}

/** Current China time as "2006-01-02 15:04:05". */
export function cnNow(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ");
}

/** Go path.Clean. */
export function pathClean(p: string): string {
  if (!p) return ".";
  const rooted = p.startsWith("/");
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (out.length && out[out.length - 1] !== "..") out.pop();
      else if (!rooted) out.push("..");
    } else out.push(seg);
  }
  const r = (rooted ? "/" : "") + out.join("/");
  return r || (rooted ? "/" : ".");
}

/** Go path.Join. */
export function pathJoin(...els: string[]): string {
  const nz = els.filter(Boolean);
  return nz.length ? pathClean(nz.join("/")) : "";
}

/** Go path.Base. */
export function pathBase(p: string): string {
  if (!p) return ".";
  p = p.replace(/\/+$/, "");
  if (!p) return "/";
  return p.slice(p.lastIndexOf("/") + 1);
}
