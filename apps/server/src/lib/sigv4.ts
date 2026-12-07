/**
 * AWS Signature Version 4 verification for the S3-compatible API.
 *
 * Supports header auth (`Authorization: AWS4-HMAC-SHA256 …`) and presigned URLs
 * (`?X-Amz-Algorithm=AWS4-HMAC-SHA256&…`). The payload hash is taken from
 * `x-amz-content-sha256` as signed by the client; bodies are streamed, so a hex
 * payload hash is trusted rather than recomputed (the signature still covers it).
 */

const enc = new TextEncoder();

/** RFC 3986 encoding as S3 does it: everything but A–Z a–z 0–9 - . _ ~ (and optionally "/"). */
export function s3Encode(s: string, keepSlash = false): string {
  let out = "";
  for (const b of enc.encode(s)) {
    if (
      (b >= 0x30 && b <= 0x39) ||
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      b === 0x2d ||
      b === 0x2e ||
      b === 0x5f ||
      b === 0x7e ||
      (keepSlash && b === 0x2f)
    ) {
      out += String.fromCharCode(b);
    } else {
      out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
    }
  }
  return out;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(key: ArrayBuffer | Uint8Array<ArrayBuffer>, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

const sha256Hex = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

/** Raw query string → decoded [key, value] pairs, in order. */
export function queryPairs(search: string): [string, string][] {
  const out: [string, string][] = [];
  for (const part of search.replace(/^\?/, "").split("&")) {
    if (!part) continue;
    const i = part.indexOf("=");
    const k = i < 0 ? part : part.slice(0, i);
    const v = i < 0 ? "" : part.slice(i + 1);
    try {
      out.push([decodeURIComponent(k), decodeURIComponent(v)]);
    } catch {
      out.push([k, v]);
    }
  }
  return out;
}

function canonicalQuery(pairs: [string, string][]): string {
  return pairs
    .map(([k, v]) => [s3Encode(k), s3Encode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
}

export interface SigV4Request {
  accessKey: string;
  /** Verifies the signature with the secret belonging to `accessKey`. */
  verify(secret: string): Promise<boolean>;
}

export class SigV4Error extends Error {
  constructor(
    public code: "AccessDenied" | "SignatureDoesNotMatch" | "RequestTimeTooSkewed" | "AuthorizationQueryParametersError" | "InvalidAccessKeyId",
    message: string,
  ) {
    super(message);
  }
}

const MAX_SKEW = 15 * 60_000;

function parseAmzDate(s: string): number {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) : NaN;
}

/**
 * Parse the signature from a request. Returns null for anonymous requests.
 * Throws SigV4Error for malformed or expired credentials (not for a bad signature: that is `verify`).
 */
export function parseSigV4(req: Request): SigV4Request | null {
  const url = new URL(req.url);
  const pairs = queryPairs(url.search);
  const q = new Map(pairs);
  const auth = req.headers.get("authorization");

  let credential: string, signedHeaders: string, signature: string, amzDate: string, payloadHash: string;
  let presigned = false;

  if (auth) {
    if (!auth.startsWith("AWS4-HMAC-SHA256 ")) {
      throw new SigV4Error("AccessDenied", "only AWS Signature Version 4 (AWS4-HMAC-SHA256) is supported");
    }
    const fields = new Map<string, string>();
    for (const part of auth.slice(17).split(",")) {
      const i = part.indexOf("=");
      if (i > 0) fields.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
    }
    credential = fields.get("Credential") ?? "";
    signedHeaders = fields.get("SignedHeaders") ?? "";
    signature = fields.get("Signature") ?? "";
    amzDate = req.headers.get("x-amz-date") ?? "";
    if (!amzDate) {
      const d = req.headers.get("date");
      if (d) amzDate = new Date(d).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    }
    payloadHash = req.headers.get("x-amz-content-sha256") ?? "UNSIGNED-PAYLOAD";
  } else if (q.get("X-Amz-Algorithm")) {
    if (q.get("X-Amz-Algorithm") !== "AWS4-HMAC-SHA256") {
      throw new SigV4Error("AuthorizationQueryParametersError", "X-Amz-Algorithm must be AWS4-HMAC-SHA256");
    }
    presigned = true;
    credential = q.get("X-Amz-Credential") ?? "";
    signedHeaders = q.get("X-Amz-SignedHeaders") ?? "";
    signature = q.get("X-Amz-Signature") ?? "";
    amzDate = q.get("X-Amz-Date") ?? "";
    payloadHash = "UNSIGNED-PAYLOAD";
  } else if (q.has("AWSAccessKeyId") || q.has("Signature")) {
    throw new SigV4Error("AccessDenied", "Signature Version 2 is not supported; configure the client for SigV4 (e.g. boto3 signature_version='s3v4')");
  } else {
    return null;
  }

  const scope = credential.split("/");
  if (scope.length !== 5 || scope[4] !== "aws4_request" || !signedHeaders || !/^[0-9a-f]{64}$/.test(signature)) {
    throw new SigV4Error("AuthorizationQueryParametersError", "malformed credential or signature");
  }
  const [accessKey, date, region, service] = scope;
  const t = parseAmzDate(amzDate);
  if (!Number.isFinite(t) || amzDate.slice(0, 8) !== date) throw new SigV4Error("AccessDenied", "missing or invalid X-Amz-Date");
  if (presigned) {
    const expires = Number(q.get("X-Amz-Expires") ?? "");
    if (!Number.isInteger(expires) || expires < 1 || expires > 7 * 86400) {
      throw new SigV4Error("AuthorizationQueryParametersError", "X-Amz-Expires must be between 1 and 604800 seconds");
    }
    if (Date.now() > t + expires * 1000) throw new SigV4Error("AccessDenied", "request has expired");
    if (t - Date.now() > MAX_SKEW) throw new SigV4Error("RequestTimeTooSkewed", "the request time is too far in the future");
  } else if (Math.abs(Date.now() - t) > MAX_SKEW) {
    throw new SigV4Error("RequestTimeTooSkewed", "the difference between the request time and the server's time is too large");
  }

  const headerNames = signedHeaders.split(";");
  const canonicalHeadersFor = (host: string | null) =>
    headerNames
      .map((h) => `${h}:${((h === "host" ? host : req.headers.get(h)) ?? "").trim().replace(/\s+/g, " ")}\n`)
      .join("");
  // Behind a dev proxy (vite) the Host the client signed arrives as X-Forwarded-Host.
  // Trying it as well is harmless: a valid signature still requires the secret key.
  const hosts = [req.headers.get("host")];
  const fwd = req.headers.get("x-forwarded-host");
  if (fwd && fwd !== hosts[0]) hosts.push(fwd);
  const query = canonicalQuery(presigned ? pairs.filter(([k]) => k !== "X-Amz-Signature") : pairs);

  // Clients sign the path as they encoded it. Accept the path exactly as received, and the
  // strictly re-encoded form, since the runtime may normalise some characters in transit.
  const rawPath = url.pathname;
  let strictPath = rawPath;
  try {
    strictPath = rawPath
      .split("/")
      .map((seg) => s3Encode(decodeURIComponent(seg)))
      .join("/");
  } catch {
    /* keep raw */
  }
  const paths = strictPath === rawPath ? [rawPath] : [rawPath, strictPath];

  return {
    accessKey,
    async verify(secret: string) {
      let key: ArrayBuffer = await hmac(enc.encode("AWS4" + secret), date);
      key = await hmac(key, region);
      key = await hmac(key, service);
      key = await hmac(key, "aws4_request");
      for (const host of hosts) {
        const canonicalHeaders = canonicalHeadersFor(host);
        for (const path of paths) {
          const canonical = [req.method.toUpperCase(), path, query, canonicalHeaders, signedHeaders, payloadHash].join("\n");
          const toSign = ["AWS4-HMAC-SHA256", amzDate, `${date}/${region}/${service}/aws4_request`, await sha256Hex(canonical)].join("\n");
          if (timingSafeEqualHex(hex(await hmac(key, toSign)), signature)) return true;
        }
      }
      return false;
    },
  };
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

/**
 * Decode an `aws-chunked` body (`<hex size>;chunk-signature=…\r\n<data>\r\n … 0;…\r\n<trailers>\r\n`).
 * Chunk signatures and trailing checksums are not verified; the seed signature authenticates the request.
 */
export function awsChunkedDecoder(): TransformStream<Uint8Array, Uint8Array> {
  const dec = new TextDecoder();
  let buf: Uint8Array = new Uint8Array(0);
  // >0: bytes of chunk data left; -1: expecting a chunk header; -2: expecting CRLF after data; -3: done
  let state = -1;
  return new TransformStream({
    transform(chunk, ctl) {
      if (state === -3) return;
      if (buf.length) {
        const merged = new Uint8Array(buf.length + chunk.length);
        merged.set(buf);
        merged.set(chunk, buf.length);
        buf = merged;
      } else {
        buf = chunk;
      }
      let pos = 0;
      while (pos <= buf.length) {
        if (state > 0) {
          const n = Math.min(state, buf.length - pos);
          if (n === 0) break;
          ctl.enqueue(buf.slice(pos, pos + n));
          pos += n;
          state -= n;
          if (state === 0) state = -2;
        } else if (state === -2) {
          if (buf.length - pos < 2) break;
          pos += 2;
          state = -1;
        } else if (state === -1) {
          let end = -1;
          for (let i = pos; i + 1 < buf.length; i++) {
            if (buf[i] === 13 && buf[i + 1] === 10) {
              end = i;
              break;
            }
          }
          if (end < 0) {
            if (buf.length - pos > 8192) ctl.error(new Error("malformed aws-chunked body"));
            break;
          }
          const line = dec.decode(buf.subarray(pos, end));
          pos = end + 2;
          const size = parseInt(line.split(";")[0], 16);
          if (!Number.isFinite(size) || size < 0) {
            ctl.error(new Error("malformed aws-chunked body"));
            return;
          }
          if (size === 0) {
            state = -3;
            break;
          }
          state = size;
        } else {
          break;
        }
      }
      buf = state === -3 ? new Uint8Array(0) : buf.slice(pos);
    },
    flush(ctl) {
      if (state !== -3) ctl.error(new Error("truncated aws-chunked body"));
    },
  });
}
