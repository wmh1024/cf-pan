/**
 * ByteDance ImageX / VOD request signing: AWS SigV4 (`AWS4-HMAC-SHA256`, region cn-north-1)
 * computed exactly as OpenList's doubao `signRequest` does.
 */
import { hmac, sha256Hex, toHex } from "@cf-pan/sdk";

export interface StsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

const REGION = "cn-north-1";
const UNSIGNABLE = new Set(["authorization", "content-type", "content-length", "user-agent", "presigned-expires", "expect", "x-amzn-trace-id"]);

/** Go `url.QueryEscape` with `+` → `%20`. */
export function awsEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

export function canonicalQuery(params: Record<string, string>): string {
  return Object.keys(params)
    .sort()
    .map((k) => `${awsEncode(k)}=${awsEncode(params[k]!)}`)
    .join("&");
}

/**
 * Returns the headers to add (`X-Amz-Date`, `X-Amz-Security-Token`, `X-Amz-Content-Sha256`, `Authorization`).
 * `headers` are the request headers already set (only signable ones end up in the signature).
 */
export async function signHeaders(
  method: string,
  url: string,
  query: Record<string, string>,
  headers: Record<string, string>,
  body: string | undefined,
  service: "imagex" | "vod",
  cred: StsCredentials,
  now = new Date(),
): Promise<Record<string, string>> {
  const iso = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const amzDate = iso; // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);
  const add: Record<string, string> = { "X-Amz-Date": amzDate };
  if (cred.sessionToken) add["X-Amz-Security-Token"] = cred.sessionToken;
  const bodyHash = await sha256Hex(body ?? "");
  if (body !== undefined) add["X-Amz-Content-Sha256"] = bodyHash;

  const all: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...headers, ...add })) {
    const lk = k.toLowerCase();
    if (lk.startsWith("x-amz-") || !UNSIGNABLE.has(lk)) all[lk] = v.trim().split(/\s+/).join(" ");
  }
  const signed = Object.keys(all).sort();
  const canonicalHeaders = signed.map((k) => `${k}:${all[k]}\n`).join("");
  const signedHeaders = signed.join(";");
  const path = new URL(url).pathname || "/";
  const canonicalRequest = [method, path, canonicalQuery(query), canonicalHeaders, signedHeaders, bodyHash].join("\n");
  const scope = `${dateStamp}/${REGION}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");
  let key: Uint8Array = await hmac("SHA-256", "AWS4" + cred.secretAccessKey, dateStamp);
  for (const part of [REGION, service, "aws4_request"]) key = await hmac("SHA-256", key, part);
  const signature = toHex(await hmac("SHA-256", key, stringToSign));
  add.Authorization = `AWS4-HMAC-SHA256 Credential=${cred.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return add;
}
