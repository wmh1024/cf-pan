import { DriverError, normalizePath, type ByteRange } from "@cf-pan/sdk";
import type { Context } from "hono";
import type { AppEnv } from "../env";
import { verifySign } from "../lib/auth";
import { ApiError, forbidden, unauthorized } from "../lib/http";
import { VFS } from "../fs/vfs";

/** Parse a single-range `Range` header against a known size. Multi-range → ignored. */
function parseRange(header: string | undefined, size: number): ByteRange | "unsatisfiable" | undefined {
  const m = header && /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return undefined;
  if (!m[1]) {
    const suffix = Number(m[2]);
    if (!size) return undefined;
    const offset = Math.max(0, size - suffix);
    return { offset, length: size - offset };
  }
  const offset = Number(m[1]);
  if (size && offset >= size) return "unsatisfiable";
  if (!m[2]) return { offset };
  const end = size ? Math.min(Number(m[2]), size - 1) : Number(m[2]);
  return end < offset ? undefined : { offset, length: end - offset + 1 };
}

function disposition(name: string, attachment: boolean) {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${attachment ? "attachment" : "inline"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

const PASS_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"];

/** GET /d/<real path>?sign=… */
export async function download(c: Context<AppEnv>) {
  // Decode the raw URL once (c.req.path is already decodeURI'd; decoding again breaks names with "%").
  const real = normalizePath(new URL(c.req.url).pathname.slice(2).split("/").map((seg) => decodeURIComponent(seg)).join("/"));
  const sign = c.req.query("sign");
  if (sign) {
    if (!(await verifySign(c.env, real, sign))) throw new ApiError(403, "BAD_SIGNATURE", "link is invalid or has expired");
  } else {
    const user = c.get("user");
    if (!user) throw unauthorized();
    const base = normalizePath(user.basePath);
    if (base !== "/" && real !== base && !real.startsWith(base + "/")) throw forbidden();
  }
  return serveFile(c.req.raw, c.env, real, { attachment: c.req.query("dl") === "1" });
}

export interface ServeOptions {
  attachment?: boolean;
  /** Never 302 to the upstream, even if the mount is in redirect mode (e.g. for WebDAV clients). */
  forceProxy?: boolean;
}

/** Stream (or redirect to) a file at an absolute real path. Caller has done authorisation. */
export async function serveFile(req: Request, env: AppEnv["Bindings"], real: string, opts: ServeOptions = {}): Promise<Response> {
  const vfs = new VFS(env);
  const stat = await vfs.stat(real);
  if (stat.isDir) throw new DriverError("NOT_FOUND", "not a file");
  const range = parseRange(req.headers.get("range") ?? undefined, stat.size);
  if (range === "unsatisfiable") {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${stat.size}` } });
  }

  const { link, entry, mode } = await vfs.link(real, {
    range,
    ip: req.headers.get("cf-connecting-ip") ?? undefined,
    userAgent: req.headers.get("user-agent") ?? undefined,
  });

  const headers = new Headers({
    "content-disposition": disposition(entry.name, !!opts.attachment),
    "x-content-type-options": "nosniff",
    "cache-control": "private, max-age=0",
  });
  // User content is served from the app origin: never let it run script there.
  if (entry.mime !== "application/pdf") headers.set("content-security-policy", "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");

  if ("url" in link) {
    if (mode === "redirect" && !link.headers && !opts.forceProxy) {
      return new Response(null, { status: 302, headers: { location: link.url, "cache-control": "no-store" } });
    }
    const upstreamHeaders = new Headers(link.headers);
    const rh = req.headers.get("range");
    if (rh) upstreamHeaders.set("range", rh);
    const res = await fetch(link.url, { headers: upstreamHeaders, redirect: "follow" });
    if (!res.ok) throw new DriverError("UPSTREAM", `storage returned HTTP ${res.status}`);
    for (const h of PASS_HEADERS) {
      const v = res.headers.get(h);
      if (v) headers.set(h, v);
    }
    if (!res.headers.get("content-type") || res.headers.get("content-type") === "application/octet-stream") {
      headers.set("content-type", entry.mime ?? "application/octet-stream");
    }
    return new Response(res.body, { status: res.status, headers });
  }

  headers.set("content-type", link.contentType ?? entry.mime ?? "application/octet-stream");
  if (link.etag) headers.set("etag", link.etag);
  const total = link.size ?? stat.size;
  if (link.range) {
    headers.set("accept-ranges", "bytes");
    headers.set("content-range", `bytes ${link.range.offset}-${link.range.offset + link.range.length - 1}/${link.range.total}`);
    headers.set("content-length", String(link.range.length));
    return new Response(link.body, { status: 206, headers });
  }
  if (total) headers.set("content-length", String(total));
  return new Response(link.body, { status: 200, headers });
}
