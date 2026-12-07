/**
 * Minimal AWS SigV4 single-request PutObject, used when 123Pan hands out temporary S3
 * credentials (OpenList uses the aws-sdk s3manager for this, region "123pan", path style).
 */
import { DriverError, hmac, sha256Hex, toHex } from "@cf-pan/sdk";

export interface S3Creds {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  endpoint: string;
  region: string;
}

const encodeSegment = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

export async function s3PutObject(f: typeof fetch, creds: S3Creds, bucket: string, key: string, body: Uint8Array<ArrayBuffer>): Promise<void> {
  const base = new URL(/^https?:\/\//i.test(creds.endpoint) ? creds.endpoint : `https://${creds.endpoint}`);
  const path = `${base.pathname.replace(/\/+$/, "")}/${encodeSegment(bucket)}/${key.split("/").map(encodeSegment).join("/")}`;
  const url = `${base.origin}${path}`;
  const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const payloadHash = "UNSIGNED-PAYLOAD";
  const headers: Record<string, string> = {
    host: base.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
    "x-amz-security-token": creds.sessionToken,
  };
  const signed = Object.keys(headers).sort();
  const canonicalHeaders = signed.map((h) => `${h}:${headers[h].trim()}\n`).join("");
  const canonical = ["PUT", path, "", canonicalHeaders, signed.join(";"), payloadHash].join("\n");
  const scope = `${day}/${creds.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonical)].join("\n");
  let k = await hmac("SHA-256", "AWS4" + creds.secretAccessKey, day);
  k = await hmac("SHA-256", k, creds.region);
  k = await hmac("SHA-256", k, "s3");
  k = await hmac("SHA-256", k, "aws4_request");
  const signature = toHex(await hmac("SHA-256", k, toSign));
  const { host: _host, ...sendHeaders } = headers;
  const res = await f(url, {
    method: "PUT",
    headers: {
      ...sendHeaders,
      authorization: `AWS4-HMAC-SHA256 Credential=${creds.accessKeyId}/${scope}, SignedHeaders=${signed.join(";")}, Signature=${signature}`,
    },
    body,
  });
  if (!res.ok) throw new DriverError("UPSTREAM", `S3 upload failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
}
