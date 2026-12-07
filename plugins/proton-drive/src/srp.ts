/**
 * Proton SRP-6a client (port of github.com/ProtonMail/go-srp, auth versions 3 and 4) and
 * the bcrypt-based key passphrase derivation (`MailboxPassword` / `SaltForKey`).
 */
import bcrypt from "bcryptjs";
import * as openpgp from "openpgp";
import { fromBase64, toBase64 } from "@cf-pan/sdk";

const MODULUS_PUBKEY = `-----BEGIN PGP PUBLIC KEY BLOCK-----

xjMEXAHLgxYJKwYBBAHaRw8BAQdAFurWXXwjTemqjD7CXjXVyKf0of7n9Ctm
L8v9enkzggHNEnByb3RvbkBzcnAubW9kdWx1c8J3BBAWCgApBQJcAcuDBgsJ
BwgDAgkQNQWFxOlRjyYEFQgKAgMWAgECGQECGwMCHgEAAPGRAP9sauJsW12U
MnTQUZpsbJb53d0Wv55mZIIiJL2XulpWPQD/V6NglBd96lZKBmInSXX/kXat
Sv+y0io+LR8i2+jV+AbOOARcAcuDEgorBgEEAZdVAQUBAQdAeJHUz1c9+KfE
kSIgcBRE3WuXC4oj5a2/U3oASExGDW4DAQgHwmEEGBYIABMFAlwBy4MJEDUF
hcTpUY8mAhsMAAD/XQD8DxNI6E78meodQI+wLsrKLeHn32iLvUqJbVDhfWSU
WO4BAMcm1u02t4VKw++ttECPt+HUgPUq5pqQWe5Q2cW4TMsE
=Y4Mw
-----END PGP PUBLIC KEY BLOCK-----`;

const BITS = 2048;
const LEN = BITS / 8;

const STD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BCRYPT = "./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** base64 with bcrypt's `./A-Za-z0-9` alphabet, unpadded. */
function bcryptBase64(b: Uint8Array): string {
  const s = toBase64(b).replace(/=+$/, "");
  let out = "";
  for (const ch of s) out += BCRYPT[STD.indexOf(ch)];
  return out;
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

async function expandHash(data: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const parts: Uint8Array[] = [];
  for (let i = 0; i < 4; i++) parts.push(new Uint8Array(await crypto.subtle.digest("SHA-512", concat(data, new Uint8Array([i])))));
  return concat(...parts);
}

/** Little-endian bytes → bigint. */
function toInt(b: Uint8Array): bigint {
  let h = "0x0";
  for (let i = b.length - 1; i >= 0; i--) h += b[i].toString(16).padStart(2, "0");
  return BigInt(h);
}

/** bigint → little-endian bytes of fixed length. */
function fromInt(n: bigint, len = LEN): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(len);
  for (let i = 0; i < len && n > 0n; i++) {
    out[i] = Number(n & 255n);
    n >>= 8n;
  }
  return out;
}

function modPow(b: bigint, e: bigint, m: bigint): bigint {
  let r = 1n;
  b %= m;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

const mod = (a: bigint, m: bigint) => ((a % m) + m) % m;

/** Verify Proton's signature on the SRP modulus and return the decoded modulus bytes. */
export async function readModulus(signed: string): Promise<Uint8Array<ArrayBuffer>> {
  const message = await openpgp.readCleartextMessage({ cleartextMessage: signed });
  const verificationKeys = await openpgp.readKey({ armoredKey: MODULUS_PUBKEY });
  const res = await openpgp.verify({ message, verificationKeys, expectSigned: true });
  return fromBase64(res.data.trim());
}

/** bcrypt("$2y$10$" + encodedSalt), returning the full 60 char hash string. */
function bcryptHash(password: string, encodedSalt: string): string {
  return bcrypt.hashSync(password, "$2y$10$" + encodedSalt);
}

/** go-srp hashPasswordVersion3 (auth versions 3 and 4). */
async function hashPassword(version: number, password: string, salt: Uint8Array, modulus: Uint8Array): Promise<Uint8Array> {
  if (version !== 3 && version !== 4) throw new Error(`unsupported auth version ${version}`);
  const encodedSalt = bcryptBase64(concat(salt, new TextEncoder().encode("proton")));
  const crypted = new TextEncoder().encode(bcryptHash(password, encodedSalt));
  return expandHash(concat(crypted, modulus));
}

/** `SaltForKey`: the last 31 characters of bcrypt(password, keySalt), used to unlock user keys. */
export function saltedKeyPass(password: string, keySalt: Uint8Array): string {
  return bcryptHash(password, bcryptBase64(keySalt)).slice(-31);
}

export interface SrpProofs {
  clientEphemeral: string;
  clientProof: string;
  expectedServerProof: string;
}

/** go-srp NewAuth + GenerateProofs(2048). */
export async function srpProofs(
  version: number,
  password: string,
  b64salt: string,
  signedModulus: string,
  serverEphemeral: string,
): Promise<SrpProofs> {
  const modulusBytes = await readModulus(signedModulus);
  const hashed = await hashPassword(version, password, fromBase64(b64salt), modulusBytes);
  const serverEph = fromBase64(serverEphemeral);

  const N = toInt(modulusBytes);
  const B = toInt(serverEph);
  const g = 2n;
  if (N.toString(2).length !== BITS) throw new Error("SRP modulus has incorrect size");
  if ((N & 7n) !== 3n) throw new Error("SRP modulus is not 3 mod 8");
  if (B <= 1n || B >= N - 1n) throw new Error("SRP server ephemeral is out of bounds");

  const k = mod(toInt(await expandHash(concat(fromInt(g), fromInt(N)))), N);
  if (k <= 1n || k >= N - 1n) throw new Error("SRP multiplier is out of bounds");

  let a: bigint;
  let Abytes: Uint8Array<ArrayBuffer>;
  let u: bigint;
  for (;;) {
    a = toInt(crypto.getRandomValues(new Uint8Array(LEN))) % (N - 1n);
    if (a <= BigInt(BITS * 2)) continue;
    Abytes = fromInt(modPow(g, a, N));
    u = toInt(await expandHash(concat(Abytes, serverEph)));
    if (u !== 0n) break;
  }

  const x = toInt(hashed);
  const base = mod(B - mod(modPow(g, x, N) * k, N), N);
  const exp = mod(u * x + a, N - 1n);
  const S = fromInt(modPow(base, exp, N));

  const clientProof = await expandHash(concat(Abytes, serverEph, S));
  const serverProof = await expandHash(concat(Abytes, clientProof, S));
  return { clientEphemeral: toBase64(Abytes), clientProof: toBase64(clientProof), expectedServerProof: toBase64(serverProof) };
}
