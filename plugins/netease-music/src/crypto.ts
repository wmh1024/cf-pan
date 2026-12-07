/** NetEase Cloud Music request encryption (weapi / linuxapi), ported from OpenList's crypto.go. */
import { toBase64, toHex } from "@cf-pan/sdk";

const enc = new TextEncoder();
const LINUXAPI_KEY = "rFgB&h#%2?^eDg:Q";
const IV = "0102030405060708";
const PRESET_KEY = "0CoJUm6Qyw8W8jud";
const RSA_E = 65537n;
const RSA_N = BigInt(
  "0xE0B509F6259DF8642DBC35662901477DF22677EC152B5FF68ACE615BB7B725152B3AB17A876AEA8A5AA76D2E417629EC4EE341F56135FCCF695280104E0312ECBDA92557C93870114AF6C9D05C4F7F0C3685B7A46BEE255932575CCE10B424D813CFE4875D3E82047B97DDEF52741D546B8E289DC6935B3ECE0462DB0A22B8E7",
);
const STD_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** JSON with sorted object keys, like Go's encoding of maps. */
export function goJson(v: unknown): string {
  return JSON.stringify(v, (_k, val) =>
    val && typeof val === "object" && !Array.isArray(val) ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, val[k]])) : val,
  );
}

const aesKey = (key: string, mode: "AES-CBC") => crypto.subtle.importKey("raw", enc.encode(key), { name: mode }, false, ["encrypt"]);

/** AES-128-CBC with PKCS#7 padding (WebCrypto pads automatically). */
async function aesCbc(data: Uint8Array<ArrayBuffer>, key: string, iv: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: enc.encode(iv) }, await aesKey(key, "AES-CBC"), data));
}

/** AES-128-ECB with PKCS#7 padding, emulated block by block with CBC and a zero IV. */
async function aesEcb(data: Uint8Array, key: string): Promise<Uint8Array> {
  const k = await aesKey(key, "AES-CBC");
  const pad = 16 - (data.length % 16);
  const src = new Uint8Array(data.length + pad);
  src.set(data);
  src.fill(pad, data.length);
  const out = new Uint8Array(src.length);
  const zero = new Uint8Array(16);
  for (let i = 0; i < src.length; i += 16) {
    const block = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: zero }, k, src.slice(i, i + 16)));
    out.set(block.subarray(0, 16), i);
  }
  return out;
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

/** Textbook RSA (no padding) of the 16-byte key, as NetEase expects. Hex without leading zero bytes. */
function rsaEncrypt(key: string): string {
  const m = BigInt("0x" + toHex(enc.encode(key)));
  const h = modPow(m, RSA_E, RSA_N).toString(16);
  return h.length % 2 ? "0" + h : h;
}

export async function weapi(data: Record<string, string>): Promise<Record<string, string>> {
  const rnd = crypto.getRandomValues(new Uint8Array(16));
  const secret = Array.from(rnd, (b) => STD_CHARS[b % 62]).join("");
  const reversed = [...secret].reverse().join("");
  const first = toBase64(await aesCbc(enc.encode(goJson(data)), PRESET_KEY, IV));
  return {
    params: toBase64(await aesCbc(enc.encode(first), reversed, IV)),
    encSecKey: rsaEncrypt(secret),
  };
}

export async function linuxapi(data: Record<string, unknown>): Promise<Record<string, string>> {
  return { eparams: toHex(await aesEcb(enc.encode(goJson(data)), LINUXAPI_KEY)).toUpperCase() };
}
