/** Minimal AWS Signature V4 (header signing, UNSIGNED-PAYLOAD) for the S3-compatible COS upload API. */
import { hmac, sha256Hex, toHex } from "@cf-pan/sdk";

export interface Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
}

export const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

export async function signedHeaders(
  method: string,
  url: string,
  cred: Credentials,
  extra: Record<string, string> = {},
): Promise<Record<string, string>> {
  const u = new URL(url);
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k.toLowerCase(), v.trim()])),
    host: u.host,
    "x-amz-date": amzDate,
    "x-amz-content-sha256": "UNSIGNED-PAYLOAD",
  };
  if (cred.sessionToken) headers["x-amz-security-token"] = cred.sessionToken;
  const names = Object.keys(headers).sort();
  const pairs: string[][] = [];
  u.searchParams.forEach((v, k) => pairs.push([rfc3986(k), rfc3986(v)]));
  const query = pairs
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonical = [method, u.pathname, query, names.map((n) => `${n}:${headers[n]}\n`).join(""), names.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
  const scope = `${day}/${cred.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonical)].join("\n");
  let key = await hmac("SHA-256", "AWS4" + cred.secretAccessKey, day);
  for (const part of [cred.region, "s3", "aws4_request"]) key = await hmac("SHA-256", key, part);
  const signature = toHex(await hmac("SHA-256", key, toSign));
  delete headers.host;
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${cred.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
  return headers;
}
