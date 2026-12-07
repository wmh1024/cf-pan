/**
 * Minimal Aliyun OSS client (V1 signatures, HMAC-SHA1) covering PutObject and
 * multipart upload, equivalent to what OpenList does with aliyun-oss-go-sdk.
 */
import { DriverError, hmac, toBase64 } from "@cf-pan/sdk";

export interface OssTarget {
  /** Endpoint as given to oss.New (scheme optional); the bucket is prefixed to its host. */
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  accessKeySecret: string;
  securityToken?: string;
  userAgent?: string;
}

const enc = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

async function oss(
  f: typeof fetch,
  t: OssTarget,
  method: string,
  key: string,
  sub: Record<string, string | null>,
  body: BodyInit | null,
  contentType = "",
): Promise<Response> {
  const u = new URL(/^https?:\/\//.test(t.endpoint) ? t.endpoint : "https://" + t.endpoint);
  const host = `${t.bucket}.${u.host}`;
  const names = Object.keys(sub).sort();
  const query = names.map((k) => (sub[k] === null ? k : `${k}=${enc(sub[k]!)}`)).join("&");
  const resource = `/${t.bucket}/${key}` + (names.length ? "?" + names.map((k) => (sub[k] === null ? k : `${k}=${sub[k]}`)).join("&") : "");
  const date = new Date().toUTCString();
  const ossHeaders: Record<string, string> = t.securityToken ? { "x-oss-security-token": t.securityToken } : {};
  const canonHeaders = Object.keys(ossHeaders)
    .sort()
    .map((k) => `${k}:${ossHeaders[k]}\n`)
    .join("");
  const toSign = `${method}\n\n${contentType}\n${date}\n${canonHeaders}${resource}`;
  const sig = toBase64(await hmac("SHA-1", t.accessKeySecret, toSign));
  const headers: Record<string, string> = { date, authorization: `OSS ${t.accessKeyId}:${sig}`, ...ossHeaders };
  if (contentType) headers["content-type"] = contentType;
  if (t.userAgent) headers["user-agent"] = t.userAgent;
  const url = `${u.protocol}//${host}/${key.split("/").map(enc).join("/")}${query ? "?" + query : ""}`;
  const res = await f(url, { method, headers, body });
  if (!res.ok) throw new DriverError("UPSTREAM", `OSS ${method} failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res;
}

const CT = "application/octet-stream";

export async function ossPutObject(f: typeof fetch, t: OssTarget, key: string, body: BodyInit): Promise<void> {
  await (await oss(f, t, "PUT", key, {}, body, CT)).body?.cancel();
}

export async function ossInitMultipart(f: typeof fetch, t: OssTarget, key: string, sequential = false): Promise<string> {
  const sub: Record<string, string | null> = sequential ? { uploads: null, sequential: null } : { uploads: null };
  const xml = await (await oss(f, t, "POST", key, sub, null, CT)).text();
  const id = /<UploadId>([^<]+)<\/UploadId>/.exec(xml)?.[1];
  if (!id) throw new DriverError("UPSTREAM", "OSS returned no UploadId");
  return id;
}

export async function ossUploadPart(f: typeof fetch, t: OssTarget, key: string, uploadId: string, partNumber: number, body: BodyInit): Promise<string> {
  const res = await oss(f, t, "PUT", key, { partNumber: String(partNumber), uploadId }, body, CT);
  await res.body?.cancel();
  const etag = res.headers.get("etag");
  if (!etag) throw new DriverError("UPSTREAM", `OSS returned no ETag for part ${partNumber}`);
  return etag;
}

/** The response body is ignored: some upstreams answer with a JSON callback result instead of XML. */
export async function ossCompleteMultipart(f: typeof fetch, t: OssTarget, key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void> {
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const xml =
    "<CompleteMultipartUpload>" +
    [...parts]
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${esc(p.etag)}</ETag></Part>`)
      .join("") +
    "</CompleteMultipartUpload>";
  await (await oss(f, t, "POST", key, { uploadId }, xml, "application/xml")).body?.cancel();
}

export async function ossAbortMultipart(f: typeof fetch, t: OssTarget, key: string, uploadId: string): Promise<void> {
  await (await oss(f, t, "DELETE", key, { uploadId }, null)).body?.cancel();
}
