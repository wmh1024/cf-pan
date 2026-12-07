/**
 * DPoP (RFC 9449-style ES256 proofs) helpers for 豆包 (Feishu-backed) cloud drive,
 * ported from OpenList drivers/doubao_new/auth.go.
 */
import { fromBase64, toBase64 } from "@cf-pan/sdk";

const enc = new TextEncoder();
const b64url = (b: Uint8Array | string) => toBase64(typeof b === "string" ? enc.encode(b) : b, true);

export interface DPoPKey {
  privateKey: CryptoKey;
  x: string;
  y: string;
}

export interface JWTPayload {
  exp?: number;
}

/** Cookie helpers (`a=b; c=d`). */
export function getCookie(cookie: string, name: string): string {
  for (const part of cookie.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return "";
}

export function setCookie(cookie: string, name: string, value: string): string {
  const parts = cookie
    .split(";")
    .map((p) => p.trim())
    .filter(Boolean);
  let found = false;
  const out = parts.map((p) => {
    const i = p.indexOf("=");
    if (i >= 0 && p.slice(0, i).trim() === name) {
      found = true;
      return `${name}=${value}`;
    }
    return p;
  });
  if (!found) out.push(`${name}=${value}`);
  return out.join("; ");
}

export function trimTokenScheme(token: string): string {
  const t = token.trim();
  const i = t.indexOf(" ");
  if (i > 0) {
    const scheme = t.slice(0, i).trim().toLowerCase();
    if (scheme === "bearer" || scheme === "dpop") return t.slice(i + 1).trim();
  }
  return t;
}

export function parseJWTPayload(token: string): JWTPayload | null {
  const parts = trimTokenScheme(token).split(".");
  if (parts.length < 2) return null;
  try {
    return JSON.parse(new TextDecoder().decode(fromBase64(parts[1]))) as JWTPayload;
  } catch {
    return null;
  }
}

/** Mirrors `shouldRefreshJWT`: refresh when missing, unparsable, or within `aheadSec` of `exp`. */
export function jwtNeedsRefresh(token: string, aheadSec: number): boolean {
  if (!token) return true;
  const p = parseJWTPayload(token);
  if (!p) return true;
  if (!p.exp || p.exp <= 0) return false;
  return p.exp <= Math.floor(Date.now() / 1000) + aheadSec;
}

const pad32 = (b: Uint8Array): Uint8Array => {
  if (b.length >= 32) return b.subarray(b.length - 32);
  const out = new Uint8Array(32);
  out.set(b, 32 - b.length);
  return out;
};

interface JwkEC {
  kty?: string;
  crv?: string;
  x?: string;
  y?: string;
  d?: string;
}

async function importJwk(jwk: JwkEC): Promise<DPoPKey> {
  if (jwk.kty && jwk.kty !== "EC") throw new Error("unsupported JWK kty");
  if (jwk.crv && jwk.crv !== "P-256") throw new Error("unsupported JWK curve");
  if (!jwk.d || !jwk.x || !jwk.y) throw new Error("incomplete JWK");
  const x = b64url(pad32(fromBase64(jwk.x)));
  const y = b64url(pad32(fromBase64(jwk.y)));
  const d = b64url(pad32(fromBase64(jwk.d)));
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "EC", crv: "P-256", x, y, d, ext: true },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  return { privateKey, x, y };
}

function parseKeyJwk(raw: string): JwkEC {
  const v = JSON.parse(raw) as JwkEC & { privateKey?: JwkEC; keyPair?: JwkEC; jwk?: JwkEC };
  if (v.d && v.x && v.y) return v;
  const inner = v.privateKey ?? v.keyPair ?? v.jwk;
  if (!inner) throw new Error("missing private key JWK");
  return inner;
}

/** Decrypt the `feishu_dpop_keypair` cookie (AES-256-GCM, key = PBKDF2-SHA256(secret, "fixed-salt", 100000)). */
export async function parseEncryptedDPoPKeyPair(raw: string, secret: string): Promise<DPoPKey> {
  let ciphertext = raw.trim();
  if (!ciphertext) throw new Error("empty encrypted key pair");
  if (ciphertext.startsWith("{")) {
    const p = JSON.parse(ciphertext) as { data?: string; ciphertext?: string; encrypted?: string };
    ciphertext = (p.data?.trim() || p.ciphertext?.trim() || p.encrypted?.trim()) ?? "";
    if (!ciphertext) throw new Error("missing encrypted dpop payload");
  }
  let decoded: Uint8Array<ArrayBuffer>;
  try {
    decoded = fromBase64(decodeURIComponent(ciphertext).replace(/\s+/g, ""));
  } catch {
    throw new Error("invalid base64 in encrypted key pair");
  }
  if (decoded.length <= 12) throw new Error("encrypted dpop payload too short");
  const base = await crypto.subtle.importKey("raw", enc.encode(secret), "PBKDF2", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: enc.encode("fixed-salt"), iterations: 100000 },
    base,
    { name: "AES-GCM", length: 256 },
    false,
    ["decrypt"],
  );
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decoded.subarray(0, 12) }, key, decoded.subarray(12));
  return importJwk(parseKeyJwk(new TextDecoder().decode(plain)));
}

export async function generateDPoPKey(): Promise<DPoPKey> {
  const kp = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
  return { privateKey: kp.privateKey, x: pub.x!, y: pub.y! };
}

/** ES256 DPoP proof (Go's map marshalling sorts keys, reproduced here). */
export async function generateDPoPToken(key: DPoPKey, htm = "", htu = "", expiresIn = 15): Promise<string> {
  const iat = Math.floor(Date.now() / 1000);
  const header = { alg: "ES256", jwk: { crv: "P-256", kty: "EC", x: key.x, y: key.y }, typ: "dpop+jwt" };
  const payload = { exp: iat + expiresIn, htm, htu, iat, jti: crypto.randomUUID(), nonce: crypto.randomUUID() };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  // WebCrypto ECDSA signatures are already raw r||s (32 bytes each).
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, enc.encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}

/** Strip the fragment, as Go's `normalizeDPoPURL` does. */
export function normalizeDPoPURL(raw: string): string {
  const i = raw.indexOf("#");
  return i < 0 ? raw : raw.slice(0, i);
}
