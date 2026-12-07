/** Minimal AWS SigV4 signer for S3 requests with an unsigned payload. */
import { hmac, sha256Hex, toHex } from "@cf-pan/sdk";

export interface S3Creds {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
}

const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());

/** Encode an object key per segment (S3 canonical form). */
export const encodeKey = (k: string) => k.split("/").map(rfc3986).join("/");

/** Returns the headers to send (including Authorization) for `method url`. `url` must already have an encoded path. */
export async function signS3(method: string, url: string, headers: Record<string, string>, c: S3Creds): Promise<Record<string, string>> {
  const u = new URL(url);
  const now = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = now.slice(0, 8);
  const h: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = String(v).trim();
  h.host = u.host;
  h["x-amz-date"] = now;
  h["x-amz-content-sha256"] = "UNSIGNED-PAYLOAD";
  if (c.sessionToken) h["x-amz-security-token"] = c.sessionToken;
  const names = Object.keys(h).filter((k) => k !== "content-length").sort();
  const query = Array.from(u.searchParams as unknown as Iterable<[string, string]>)
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [method, u.pathname || "/", query, names.map((k) => `${k}:${h[k]}\n`).join(""), names.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
  const scope = `${date}/${c.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", now, scope, await sha256Hex(canonical)].join("\n");
  let key = await hmac("SHA-256", "AWS4" + c.secretAccessKey, date);
  key = await hmac("SHA-256", key, c.region);
  key = await hmac("SHA-256", key, "s3");
  key = await hmac("SHA-256", key, "aws4_request");
  const sig = toHex(await hmac("SHA-256", key, toSign));
  const out: Record<string, string> = { ...h };
  delete out.host;
  out.authorization = `AWS4-HMAC-SHA256 Credential=${c.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}`;
  return out;
}
