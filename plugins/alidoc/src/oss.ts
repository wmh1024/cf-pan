/**
 * Minimal Aliyun OSS client (V1 HMAC-SHA1 signature with STS token), covering exactly what
 * the aliyun-oss-go-sdk calls in OpenList's alidoc upload do: PutObject and sequential multipart upload.
 */
import { DriverError, hmac, toBase64 } from "@cf-pan/sdk";

export interface OssCreds {
  /** Full origin, e.g. https://bucket.oss-cn-hangzhou.aliyuncs.com or https://cname.example.com */
  origin: string;
  bucket: string;
  objectKey: string;
  accessKeyId: string;
  accessKeySecret: string;
  securityToken: string;
}

/** Build the request origin the way the OSS SDK does (bucket subdomain unless a CNAME is used). */
export function ossOrigin(endpoint: string, bucket: string, cname: boolean): string {
  const u = new URL(/^https?:\/\//.test(endpoint) ? endpoint : `https://${endpoint}`);
  return cname ? `${u.protocol}//${u.host}` : `${u.protocol}//${bucket}.${u.host}`;
}

const encodeKey = (k: string) => k.split("/").map(encodeURIComponent).join("/");

async function ossFetch(
  f: typeof fetch,
  c: OssCreds,
  method: string,
  sub: [string, string | null][],
  init: { body?: BodyInit; contentType?: string; length?: number } = {},
): Promise<Response> {
  const date = new Date().toUTCString();
  const ct = init.contentType ?? "";
  const ossHeaders = `x-oss-security-token:${c.securityToken}\n`;
  const sorted = [...sub].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const subStr = sorted.map(([k, v]) => (v === null ? k : `${k}=${v}`)).join("&");
  const resource = `/${c.bucket}/${c.objectKey}${subStr ? `?${subStr}` : ""}`;
  const toSign = `${method}\n\n${ct}\n${date}\n${ossHeaders}${resource}`;
  const sig = toBase64(await hmac("SHA-1", c.accessKeySecret, toSign));
  const headers: Record<string, string> = {
    authorization: `OSS ${c.accessKeyId}:${sig}`,
    date,
    "x-oss-security-token": c.securityToken,
  };
  if (ct) headers["content-type"] = ct;
  if (init.length !== undefined) headers["content-length"] = String(init.length);
  const qs = sorted.map(([k, v]) => (v === null ? encodeURIComponent(k) : `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)).join("&");
  const res = await f(`${c.origin}/${encodeKey(c.objectKey)}${qs ? `?${qs}` : ""}`, { method, headers, body: init.body });
  if (!res.ok) {
    const text = (await res.text()).slice(0, 300);
    const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? "";
    throw new DriverError(res.status === 403 ? "FORBIDDEN" : "UPSTREAM", `OSS ${method} failed: HTTP ${res.status} ${code || text}`);
  }
  return res;
}

export async function putObject(f: typeof fetch, c: OssCreds, body: BodyInit, length: number): Promise<void> {
  await (await ossFetch(f, c, "PUT", [], { body, length })).body?.cancel();
}

export async function initMultipart(f: typeof fetch, c: OssCreds): Promise<string> {
  const text = await (await ossFetch(f, c, "POST", [["sequential", null], ["uploads", null]])).text();
  const id = /<UploadId>([^<]*)<\/UploadId>/.exec(text)?.[1];
  if (!id) throw new DriverError("UPSTREAM", "OSS did not return an upload id");
  return id;
}

export async function uploadPart(
  f: typeof fetch,
  c: OssCreds,
  uploadId: string,
  partNumber: number,
  body: BodyInit,
  length: number,
): Promise<string> {
  const res = await ossFetch(f, c, "PUT", [["partNumber", String(partNumber)], ["uploadId", uploadId]], { body, length });
  await res.body?.cancel();
  const etag = res.headers.get("etag");
  if (!etag) throw new DriverError("UPSTREAM", "OSS did not return a part ETag");
  return etag;
}

const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export async function completeMultipart(
  f: typeof fetch,
  c: OssCreds,
  uploadId: string,
  parts: { partNumber: number; etag: string }[],
): Promise<void> {
  const xml =
    "<CompleteMultipartUpload>" +
    [...parts]
      .sort((a, b) => a.partNumber - b.partNumber)
      .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`)
      .join("") +
    "</CompleteMultipartUpload>";
  const body = new TextEncoder().encode(xml);
  await (await ossFetch(f, c, "POST", [["uploadId", uploadId]], { body, contentType: "application/xml", length: body.length })).body?.cancel();
}

export async function abortMultipart(f: typeof fetch, c: OssCreds, uploadId: string): Promise<void> {
  await (await ossFetch(f, c, "DELETE", [["uploadId", uploadId]])).body?.cancel();
}
