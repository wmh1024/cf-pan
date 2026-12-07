/**
 * Minimal S3 (SigV4, region "xunlei") client for Xunlei's resumable upload storage,
 * equivalent to the aws-sdk-go s3manager usage in OpenList (virtual-hosted style).
 */
import { DriverError, hmac, sha256Hex, toHex } from "@cf-pan/sdk";

export interface S3Params {
  access_key_id: string;
  access_key_secret: string;
  bucket: string;
  endpoint: string;
  key: string;
  security_token: string;
  expiration?: string;
}

const REGION = "xunlei";
const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

/** Go's strings.TrimLeft(endpoint, bucket+".") — strips any leading characters contained in the cutset. */
function trimLeftCutset(s: string, cutset: string): string {
  let i = 0;
  while (i < s.length && cutset.includes(s[i])) i++;
  return s.slice(i);
}

function baseUrl(p: S3Params): URL {
  const ep = trimLeftCutset(p.endpoint, p.bucket + ".");
  const u = new URL(/^https?:\/\//.test(ep) ? ep : "https://" + ep);
  u.hostname = `${p.bucket}.${u.hostname}`;
  u.pathname = "/" + p.key.split("/").map(enc).join("/");
  return u;
}

async function s3(
  f: typeof fetch,
  p: S3Params,
  method: string,
  query: Record<string, string>,
  body: Uint8Array<ArrayBuffer> | null,
  extra: Record<string, string> = {},
): Promise<Response> {
  const u = baseUrl(p);
  const qs = Object.keys(query)
    .sort()
    .map((k) => `${enc(k)}=${enc(query[k])}`)
    .join("&");
  const now = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = now.slice(0, 8);
  const payload = await sha256Hex(body ?? new Uint8Array(0));
  const headers: Record<string, string> = {
    host: u.host,
    "x-amz-content-sha256": payload,
    "x-amz-date": now,
    ...(p.security_token ? { "x-amz-security-token": p.security_token } : {}),
    ...extra,
  };
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]));
  const canonical = [method, u.pathname, qs, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), payload].join("\n");
  const scope = `${day}/${REGION}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", now, scope, await sha256Hex(canonical)].join("\n");
  let key: Uint8Array = await hmac("SHA-256", "AWS4" + p.access_key_secret, day);
  for (const part of [REGION, "s3", "aws4_request"]) key = await hmac("SHA-256", key, part);
  const sig = toHex(await hmac("SHA-256", key, toSign));
  const { host: _host, ...send } = headers;
  send.authorization = `AWS4-HMAC-SHA256 Credential=${p.access_key_id}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}`;
  const res = await f(`${u.origin}${u.pathname}${qs ? "?" + qs : ""}`, { method, headers: send, body });
  if (!res.ok) throw new DriverError("UPSTREAM", `upload storage ${method} failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res;
}

export async function s3PutObject(f: typeof fetch, p: S3Params, body: Uint8Array<ArrayBuffer>): Promise<void> {
  const res = await s3(f, p, "PUT", {}, body);
  await res.body?.cancel();
}

export async function s3CreateMultipart(f: typeof fetch, p: S3Params): Promise<string> {
  const xml = await (await s3(f, p, "POST", { uploads: "" }, null)).text();
  const id = /<UploadId>([^<]+)<\/UploadId>/.exec(xml)?.[1];
  if (!id) throw new DriverError("UPSTREAM", "upload storage returned no UploadId");
  return id;
}

export async function s3UploadPart(f: typeof fetch, p: S3Params, uploadId: string, partNumber: number, body: Uint8Array<ArrayBuffer>): Promise<string> {
  const res = await s3(f, p, "PUT", { partNumber: String(partNumber), uploadId }, body);
  await res.body?.cancel();
  return res.headers.get("etag") ?? "";
}

export async function s3CompleteMultipart(f: typeof fetch, p: S3Params, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void> {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const xml =
    `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">` +
    [...parts]
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((x) => `<Part><ETag>${esc(x.etag)}</ETag><PartNumber>${x.partNumber}</PartNumber></Part>`)
      .join("") +
    `</CompleteMultipartUpload>`;
  const body = new TextEncoder().encode(xml);
  const res = await s3(f, p, "POST", { uploadId }, body, { "content-type": "application/xml" });
  const text = await res.text();
  if (/<Error>/.test(text)) throw new DriverError("UPSTREAM", `complete multipart upload failed: ${text.slice(0, 300)}`);
}

export async function s3AbortMultipart(f: typeof fetch, p: S3Params, uploadId: string): Promise<void> {
  const res = await s3(f, p, "DELETE", { uploadId }, null);
  await res.body?.cancel();
}
