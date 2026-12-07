/**
 * Crypto primitives WebCrypto lacks: AES-ECB (emulated with AES-CBC) and
 * RSA PKCS#1 v1.5 encryption (BigInt modPow).
 */
import { fromBase64 } from "@cf-pan/sdk";

const ZERO_IV = new Uint8Array(16);

const importAes = (key: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey("raw", key, "AES-CBC", false, ["encrypt", "decrypt"]);

/** Encrypt one 16-byte block (CBC with a zero IV, first output block = raw AES). */
async function encryptBlock(k: CryptoKey, block: Uint8Array<ArrayBuffer>): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-CBC", iv: ZERO_IV }, k, block)).subarray(0, 16);
}

/** AES-ECB with PKCS#7 padding. */
export async function aesEcbEncrypt(key: Uint8Array<ArrayBuffer>, data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const k = await importAes(key);
  const pad = 16 - (data.length % 16);
  const padded = new Uint8Array(data.length + pad);
  padded.set(data);
  padded.fill(pad, data.length);
  const out = new Uint8Array(padded.length);
  for (let i = 0; i < padded.length; i += 16) out.set(await encryptBlock(k, padded.slice(i, i + 16)), i);
  return out;
}

/**
 * AES-ECB decrypt + PKCS#7 unpad in two WebCrypto calls: decrypting the ciphertext as CBC
 * with a zero IV yields D(Cᵢ) ⊕ Cᵢ₋₁, so XOR-ing Cᵢ₋₁ back gives the ECB plaintext. An extra
 * block E(0x10…⊕Cₙ) makes the CBC padding check pass.
 */
export async function aesEcbDecrypt(key: Uint8Array<ArrayBuffer>, data: Uint8Array): Promise<Uint8Array> {
  if (data.length === 0 || data.length % 16) throw new Error("invalid ciphertext length");
  const k = await importAes(key);
  const last = data.subarray(data.length - 16);
  const padBlock = new Uint8Array(16);
  for (let i = 0; i < 16; i++) padBlock[i] = 16 ^ last[i];
  const ct = new Uint8Array(data.length + 16);
  ct.set(data);
  ct.set(await encryptBlock(k, padBlock), data.length);
  const pt = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-CBC", iv: ZERO_IV }, k, ct));
  for (let i = 16; i < pt.length; i++) pt[i] ^= data[i - 16];
  const n = pt[pt.length - 1];
  return pt.subarray(0, pt.length - (n >= 1 && n <= 16 ? n : 0));
}

function bytesToBig(b: Uint8Array): bigint {
  let r = 0n;
  for (const x of b) r = (r << 8n) | BigInt(x);
  return r;
}

function bigToBytes(n: bigint, len: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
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

const keyCache = new Map<string, Promise<{ n: bigint; e: bigint; len: number }>>();

/** Extract (n, e) from a base64 SPKI public key via a JWK export. */
function publicKey(spkiB64: string) {
  let p = keyCache.get(spkiB64);
  if (!p) {
    p = (async () => {
      const k = await crypto.subtle.importKey("spki", fromBase64(spkiB64), { name: "RSA-OAEP", hash: "SHA-256" }, true, ["encrypt"]);
      const jwk = (await crypto.subtle.exportKey("jwk", k)) as JsonWebKey;
      const nb = fromBase64(jwk.n!);
      return { n: bytesToBig(nb), e: bytesToBig(fromBase64(jwk.e!)), len: nb[0] === 0 ? nb.length - 1 : nb.length };
    })();
    keyCache.set(spkiB64, p);
  }
  return p;
}

/** RSAES-PKCS1-v1_5 encryption. */
export async function rsaEncryptPkcs1(spkiB64: string, msg: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const { n, e, len } = await publicKey(spkiB64);
  if (msg.length > len - 11) throw new Error("message too long for RSA key");
  const em = new Uint8Array(len);
  em[1] = 2;
  const ps = em.subarray(2, len - msg.length - 1);
  crypto.getRandomValues(ps);
  for (let i = 0; i < ps.length; i++) while (ps[i] === 0) ps[i] = crypto.getRandomValues(new Uint8Array(1))[0];
  em.set(msg, len - msg.length);
  return bigToBytes(modPow(bytesToBig(em), e, n), len);
}
