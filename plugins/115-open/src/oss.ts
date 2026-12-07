/**
 * Minimal Aliyun OSS client (header signature v1 with STS token), replacing the
 * aliyun-oss-go-sdk calls used by OpenList for 115 Open uploads.
 */
import { DriverError, hmac, toBase64 } from "@cf-pan/sdk";

export interface OssCreds {
  accessKeyId: string;
  accessKeySecret: string;
  securityToken: string;
}

const encodeKey = (k: string) => k.split("/").map(encodeURIComponent).join("/");

/**
 * Send a signed request to `https://<bucket>.<endpoint>/<object>[?sub]`.
 * `sub` holds the signed sub-resources (e.g. `uploadId`, `partNumber`), in any order.
 */
export async function ossRequest(
  f: typeof fetch,
  opts: {
    endpoint: string;
    bucket: string;
    object: string;
    method: string;
    creds: OssCreds;
    sub?: Record<string, string>;
    headers?: Record<string, string>;
    body?: BodyInit;
  },
): Promise<Response> {
  const host = opts.endpoint.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  const scheme = /^http:\/\//i.test(opts.endpoint) ? "http" : "https";
  const date = new Date().toUTCString();
  const headers: Record<string, string> = { date, "x-oss-security-token": opts.creds.securityToken };
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers[k.toLowerCase()] = v;
  const contentType = headers["content-type"] ?? "";
  const contentMd5 = headers["content-md5"] ?? "";
  const ossHeaders = Object.keys(headers)
    .filter((k) => k.startsWith("x-oss-"))
    .sort()
    .map((k) => `${k}:${headers[k]}\n`)
    .join("");
  const subKeys = Object.keys(opts.sub ?? {}).sort();
  const subStr = subKeys.map((k) => (opts.sub![k] === "" ? k : `${k}=${opts.sub![k]}`)).join("&");
  const resource = `/${opts.bucket}/${opts.object}${subStr ? "?" + subStr : ""}`;
  const toSign = `${opts.method}\n${contentMd5}\n${contentType}\n${date}\n${ossHeaders}${resource}`;
  const signature = toBase64(await hmac("SHA-1", opts.creds.accessKeySecret, toSign));
  headers.authorization = `OSS ${opts.creds.accessKeyId}:${signature}`;
  const query = subKeys.map((k) => (opts.sub![k] === "" ? encodeURIComponent(k) : `${encodeURIComponent(k)}=${encodeURIComponent(opts.sub![k])}`)).join("&");
  const url = `${scheme}://${opts.bucket}.${host}/${encodeKey(opts.object)}${query ? "?" + query : ""}`;
  const res = await f(url, { method: opts.method, headers, body: opts.body });
  // 203 = object stored but the upload callback failed.
  if (res.status >= 300 || res.status === 203) {
    const text = await res.text();
    const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1] ?? "";
    const msg = /<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? text.slice(0, 300);
    throw new DriverError("UPSTREAM", `OSS ${opts.method} failed: HTTP ${res.status} ${code} ${msg}`.trim());
  }
  return res;
}
