import { errorFromStatus } from "./errors";
import type { DriverContext, FileStream } from "./types";

/** Normalise to `/a/b` form (no trailing slash, no `.`/`..`, root = `/`). */
export function normalizePath(p: string): string {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return "/" + out.join("/");
}

export function joinPath(...parts: string[]): string {
  return normalizePath(parts.join("/"));
}

export function dirname(p: string): string {
  const n = normalizePath(p);
  const i = n.lastIndexOf("/");
  return i <= 0 ? "/" : n.slice(0, i);
}

export function basename(p: string): string {
  const n = normalizePath(p);
  return n.slice(n.lastIndexOf("/") + 1);
}

/** Encode each path segment for use in a URL, keeping the slashes. */
export function encodePath(p: string): string {
  return p
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
}

const MIME: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", html: "text/html", htm: "text/html", css: "text/css",
  js: "text/javascript", mjs: "text/javascript", json: "application/json", xml: "application/xml",
  csv: "text/csv", yaml: "text/yaml", yml: "text/yaml", log: "text/plain", ts: "text/plain",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  svg: "image/svg+xml", ico: "image/x-icon", bmp: "image/bmp", avif: "image/avif", heic: "image/heic",
  mp4: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime", m3u8: "application/vnd.apple.mpegurl",
  mp3: "audio/mpeg", flac: "audio/flac", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac",
  pdf: "application/pdf", zip: "application/zip", gz: "application/gzip", tar: "application/x-tar",
  "7z": "application/x-7z-compressed", rar: "application/vnd.rar", apk: "application/vnd.android.package-archive",
  doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  wasm: "application/wasm",
};

export function mimeFromName(name: string): string {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return MIME[ext] ?? "application/octet-stream";
}

export interface FetchJsonInit extends RequestInit {
  /** JSON body; sets Content-Type automatically. */
  json?: unknown;
  /** Query string params; undefined values are skipped. */
  query?: Record<string, string | number | boolean | undefined>;
}

/** fetch + JSON parse + HTTP status → DriverError mapping. */
export async function fetchJson<T = any>(
  f: typeof fetch,
  url: string,
  init: FetchJsonInit = {},
): Promise<T> {
  const { json, query, ...rest } = init;
  let u = url;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined) qs.set(k, String(v));
    const s = qs.toString();
    if (s) u += (u.includes("?") ? "&" : "?") + s;
  }
  const headers = new Headers(rest.headers);
  if (json !== undefined) {
    headers.set("content-type", "application/json");
    rest.body = JSON.stringify(json);
  }
  if (!headers.has("accept")) headers.set("accept", "application/json");
  const res = await f(u, { ...rest, headers });
  const text = await res.text();
  if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 500) || res.statusText);
  return (text ? JSON.parse(text) : undefined) as T;
}

/**
 * OAuth2 refresh-token helper. Caches the access token in `ctx.state` and
 * persists rotated refresh tokens via `ctx.saveConfig`.
 */
export function oauthTokenManager(
  ctx: DriverContext<any>,
  opts: {
    tokenUrl?: string;
    /** Config key holding the refresh token. Default `refreshToken`. */
    refreshTokenKey?: string;
    /** Build the form body; defaults to standard refresh_token grant with clientId/clientSecret from config. */
    body?: (refreshToken: string) => Record<string, string>;
    /** Send body as JSON instead of form-urlencoded. */
    json?: boolean;
    /**
     * Fully custom refresh (non-standard endpoints, GET-based renew APIs…).
     * When given, `tokenUrl`/`body`/`json` are ignored.
     */
    refresh?: (refreshToken: string) => Promise<{ accessToken: string; refreshToken?: string; expiresIn?: number }>;
  },
) {
  const key = opts.refreshTokenKey ?? "refreshToken";
  let inflight: Promise<string> | null = null;

  async function refresh(): Promise<string> {
    const rt = ctx.config[key] as string;
    if (!rt) throw errorFromStatus(401, "missing refresh token");
    if (opts.refresh) {
      const r = await opts.refresh(rt);
      await ctx.state.set("access_token", r.accessToken, Math.max(60, (r.expiresIn ?? 3600) - 120));
      if (r.refreshToken && r.refreshToken !== rt) await ctx.saveConfig({ [key]: r.refreshToken });
      return r.accessToken;
    }
    const body =
      opts.body?.(rt) ?? {
        grant_type: "refresh_token",
        refresh_token: rt,
        client_id: ctx.config.clientId,
        client_secret: ctx.config.clientSecret,
      };
    const res = await ctx.fetch(opts.tokenUrl!, {
      method: "POST",
      headers: { "content-type": opts.json ? "application/json" : "application/x-www-form-urlencoded" },
      body: opts.json ? JSON.stringify(body) : new URLSearchParams(body).toString(),
    });
    const text = await res.text();
    if (!res.ok) throw errorFromStatus(res.status === 400 ? 401 : res.status, `token refresh failed: ${text.slice(0, 300)}`);
    const data = JSON.parse(text);
    const access = data.access_token as string;
    const ttl = Math.max(60, Number(data.expires_in ?? 3600) - 120);
    await ctx.state.set("access_token", access, ttl);
    if (data.refresh_token && data.refresh_token !== rt) await ctx.saveConfig({ [key]: data.refresh_token });
    return access;
  }

  return {
    async token(force = false): Promise<string> {
      if (!force) {
        const cached = await ctx.state.get<string>("access_token");
        if (cached) return cached;
      }
      inflight ??= refresh().finally(() => (inflight = null));
      return inflight;
    },
  };
}

/**
 * Re-chunk a stream into `size`-byte pieces (the last one may be shorter).
 * Used for chunked/resumable upload APIs that require fixed part sizes.
 */
export async function* chunkStream(stream: ReadableStream<Uint8Array>, size: number): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  let buf = new Uint8Array(size);
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let off = 0;
    while (off < value.length) {
      const take = Math.min(size - n, value.length - off);
      buf.set(value.subarray(off, off + take), n);
      n += take;
      off += take;
      if (n === size) {
        yield buf;
        buf = new Uint8Array(size);
        n = 0;
      }
    }
  }
  if (n > 0) yield buf.subarray(0, n);
}

/**
 * A request body with a known length, as required by `fetch` uploads and R2:
 * streams through a FixedLengthStream when the size is known, otherwise buffers in memory.
 */
export async function sizedBody(
  stream: ReadableStream<Uint8Array>,
  size: number,
): Promise<{ body: ReadableStream<Uint8Array> | ArrayBuffer; size: number }> {
  if (size < 0) {
    const buf = await new Response(stream).arrayBuffer();
    return { body: buf, size: buf.byteLength };
  }
  const fl = new FixedLengthStream(size);
  stream.pipeTo(fl.writable).catch(() => {});
  return { body: fl.readable, size };
}

/** `sizedBody` for a FileStream. */
export const fileBody = (file: FileStream) => sizedBody(file.stream, file.size);
