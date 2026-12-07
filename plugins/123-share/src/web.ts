/**
 * Helpers for the 123Pan web API (yun.123pan.com): request signing, object mapping and
 * download URL resolution. Mirrors OpenList drivers/123_share/{util,types,driver}.go.
 */
import { DriverError, mimeFromName, type Obj } from "@cf-pan/sdk";

export const WEB_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) openlist-client";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const enc = new TextEncoder();
const TABLE = "adefghlmyijnopkqrstubcvwsz";

/** The `<timeSign>=<timestamp>-<random>-<dataSign>` query parameter of the web client. */
function signPath(path: string, os: string, version: string): [string, string] {
  const random = String(Math.round(1e7 * Math.random()));
  const nowMs = Date.now();
  const timestamp = String(Math.floor(nowMs / 1000));
  // Format "200601021504" in UTC+8, then map every digit through the table.
  const d = new Date(nowMs + 8 * 3600_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  const nowStr = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
  const mapped = [...nowStr].map((ch) => TABLE[ch.charCodeAt(0) - 48]).join("");
  const timeSign = String(crc32(enc.encode(mapped)));
  const data = [timestamp, random, path, os, version, timeSign].join("|");
  const dataSign = String(crc32(enc.encode(data)));
  return [timeSign, [timestamp, random, dataSign].join("-")];
}

/** Absolute API URL with the signature and extra query parameters. */
export function getApi(rawUrl: string, query?: Record<string, string>): string {
  const u = new URL(rawUrl);
  for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);
  const [k, v] = signPath(u.pathname, "web", "3");
  u.searchParams.append(k, v);
  return u.toString();
}

export interface WebFile {
  FileName: string;
  Size: number;
  UpdateAt: string;
  FileId: number;
  Type: number;
  Etag: string;
  S3KeyFlag: string;
  DownloadUrl: string;
}

function thumb(f: WebFile): string | undefined {
  if (!f.DownloadUrl) return undefined;
  let du: URL;
  try {
    du = new URL(f.DownloadUrl);
  } catch {
    return undefined;
  }
  du.pathname = du.pathname.replace(/_24_24$/, "") + "_70_70";
  du.searchParams.set("w", "70");
  du.searchParams.set("h", "70");
  if (!du.searchParams.has("type")) {
    const base = f.FileName.slice(f.FileName.lastIndexOf("/") + 1);
    du.searchParams.set("type", base.replace(/^\./, ""));
  }
  if (!du.searchParams.has("trade_key")) du.searchParams.set("trade_key", "123pan-thumbnail");
  return du.toString();
}

export function toObj(f: WebFile): Obj {
  const isDir = f.Type === 1;
  const t = f.UpdateAt ? Date.parse(f.UpdateAt) : NaN;
  return {
    id: String(f.FileId),
    name: f.FileName,
    size: f.Size ?? 0,
    isDir,
    modified: Number.isNaN(t) ? undefined : t,
    created: Number.isNaN(t) ? undefined : t,
    mime: isDir ? undefined : mimeFromName(f.FileName),
    thumb: thumb(f),
    hash: f.Etag ? { md5: f.Etag } : undefined,
    extra: { file: f },
  };
}

export function fileOf(o: Obj): WebFile {
  const f = o.extra?.file as WebFile | undefined;
  if (!f) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no 123pan metadata`);
  return f;
}

/**
 * Turn the `DownloadUrl` from the API into the final CDN URL. The URL may carry a
 * base64 `params` query holding the real URL, which then answers with a 302 or a JSON
 * `redirect_url`. The CDN requires a Referer of the original host.
 */
export async function resolveDownload(f: typeof fetch, downloadUrl: string): Promise<{ url: string; headers: Record<string, string> }> {
  let ou: URL;
  try {
    ou = new URL(downloadUrl);
  } catch {
    throw new DriverError("UPSTREAM", "invalid download url from 123pan");
  }
  let target = ou.toString();
  const nu = ou.searchParams.get("params");
  if (nu) {
    let decoded = "";
    try {
      decoded = atob(nu);
    } catch {}
    try {
      target = new URL(decoded).toString();
    } catch {
      throw new DriverError("UPSTREAM", "invalid download url from 123pan");
    }
  }
  const res = await f(target, { redirect: "manual", headers: { Referer: "https://yun.123pan.com/" } });
  let url = target;
  if (res.status === 302) {
    url = res.headers.get("location") ?? "";
    await res.body?.cancel();
  } else if (res.status < 300) {
    const body = (await res.json().catch(() => ({}))) as { data?: { redirect_url?: string } };
    url = body.data?.redirect_url ?? "";
  } else {
    await res.body?.cancel();
  }
  if (!url) throw new DriverError("UPSTREAM", "123pan returned no download url");
  return { url, headers: { Referer: `${ou.protocol}//${ou.host}/` } };
}

/** Serialise calls to one API to at most one per `intervalMs` (OpenList's per-API limiter). */
export function rateLimiter(intervalMs: number) {
  let next = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + intervalMs;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  };
}
