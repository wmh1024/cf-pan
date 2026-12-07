/**
 * Hash/encoding helpers. Workers' WebCrypto additionally supports MD5 (non-standard)
 * and `crypto.DigestStream` for hashing streams without buffering.
 */
export type HashAlgo = "MD5" | "SHA-1" | "SHA-256" | "SHA-384" | "SHA-512";
type Data = string | ArrayBuffer | ArrayBufferView;

const enc = new TextEncoder();
// Workers-specific; the WebWorker lib's `Crypto` type doesn't declare it.
const Digest = (crypto as unknown as { DigestStream: typeof DigestStream }).DigestStream;
const bytes = (d: Data): Uint8Array<ArrayBuffer> =>
  typeof d === "string"
    ? enc.encode(d)
    : d instanceof ArrayBuffer
      ? new Uint8Array(d)
      : new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer);

export function toHex(buf: ArrayBuffer | Uint8Array): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
}

export function fromHex(hex: string): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function toBase64(buf: ArrayBuffer | Uint8Array, url = false): string {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  const r = btoa(s);
  return url ? r.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : r;
}

export function fromBase64(s: string): Uint8Array<ArrayBuffer> {
  const n = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(n + "===".slice((n.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function digest(algo: HashAlgo, data: Data): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.digest(algo, bytes(data)));
}

export const md5Hex = async (d: Data) => toHex(await digest("MD5", d));
export const sha1Hex = async (d: Data) => toHex(await digest("SHA-1", d));
export const sha256Hex = async (d: Data) => toHex(await digest("SHA-256", d));

export async function hmac(algo: Exclude<HashAlgo, "MD5">, key: Data, data: Data): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", bytes(key), { name: "HMAC", hash: algo }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, bytes(data)));
}

export const hmacHex = async (algo: Exclude<HashAlgo, "MD5">, key: Data, data: Data) => toHex(await hmac(algo, key, data));

/**
 * Hash a stream while passing it through. Returns the pass-through stream and a promise
 * of the digest that resolves once the stream has been fully consumed.
 */
export function hashThrough(algo: HashAlgo, stream: ReadableStream<Uint8Array>): {
  stream: ReadableStream<Uint8Array>;
  digest: Promise<Uint8Array<ArrayBuffer>>;
} {
  const [a, b] = stream.tee();
  const ds = new Digest(algo);
  const digestP = b.pipeTo(ds).then(() => ds.digest).then((d) => new Uint8Array(d));
  return { stream: a, digest: digestP };
}

/** Hash a whole stream (consumes it) without buffering. */
export async function hashStream(algo: HashAlgo, stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const ds = new Digest(algo);
  await stream.pipeTo(ds);
  return new Uint8Array(await ds.digest);
}
