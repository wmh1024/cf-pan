/**
 * WebDAV server (RFC 4918 class 1 + fake class 2 locks) at /dav.
 *
 * Mount https://<host>/dav in Finder, Windows Explorer, rclone, Infuse, nPlayer…
 * Auth is HTTP Basic with cf-pan credentials; each user sees their own base path
 * and keeps their write/delete permissions. LOCK is answered with a dummy lock because
 * macOS Finder and Windows refuse to write to servers without it.
 */
import { DriverError, basename, dirname, encodePath, normalizePath } from "@cf-pan/sdk";
import type { Context } from "hono";
import type { AppEnv, Env, Perms, User } from "../env";
import { NO_PERMS, rowToUser, toReal, toUserPath, type UserRow } from "../lib/auth";
import { sha256, verifyPassword } from "../lib/crypto";
import { toApiError } from "../lib/http";
import { getSettings } from "../lib/settings";
import { VFS, type Entry } from "../fs/vfs";
import { serveFile } from "./download";

const PREFIX = "/dav";
const ALLOW = "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, COPY, MOVE, PROPFIND, PROPPATCH, LOCK, UNLOCK";
const READ_METHODS = new Set(["OPTIONS", "GET", "HEAD", "PROPFIND"]);

// ---------------------------------------------------------------------------
// Auth: PBKDF2 is deliberately slow, so verified credentials are cached per isolate.
// The cache key includes the password, and token_version is re-checked on every
// request, so password changes and disabling take effect immediately.
// ---------------------------------------------------------------------------

const authCache = new Map<string, { exp: number; id: number; version: number }>();
const AUTH_TTL = 10 * 60_000;

async function basicUser(env: Env, header: string | undefined): Promise<User | null> {
  if (!header?.startsWith("Basic ")) return null;
  let decoded: string;
  try {
    decoded = new TextDecoder().decode(Uint8Array.from(atob(header.slice(6)), (ch) => ch.charCodeAt(0)));
  } catch {
    return null;
  }
  const i = decoded.indexOf(":");
  if (i < 0) return null;
  const username = decoded.slice(0, i);
  const password = decoded.slice(i + 1);
  const key = await sha256(`dav:${username}:${password}`);

  const hit = authCache.get(key);
  if (hit && hit.exp > Date.now()) {
    const row = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(hit.id).first<UserRow>();
    if (row && !row.disabled && row.token_version === hit.version) return rowToUser(row);
    authCache.delete(key);
  }
  const row = await env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first<UserRow>();
  if (!row || row.disabled || !(await verifyPassword(password, row.password))) return null;
  if (authCache.size > 1000) authCache.clear();
  authCache.set(key, { exp: Date.now() + AUTH_TTL, id: row.id, version: row.token_version });
  return rowToUser(row);
}

const challenge = () =>
  new Response("Authentication required", {
    status: 401,
    headers: { "www-authenticate": 'Basic realm="cf-pan", charset="UTF-8"' },
  });

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const xmlEscape = (s: string) => s.replace(/[<>&"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Request URL path → user-visible path, decoding each segment exactly once. */
function davPath(pathname: string): string {
  const rest = pathname.slice(PREFIX.length);
  return normalizePath(rest.split("/").map((seg) => decodeURIComponent(seg)).join("/"));
}

function href(userPath: string, isDir: boolean): string {
  const p = PREFIX + (userPath === "/" ? "" : encodePath(userPath));
  return isDir ? p + "/" : p;
}

const etag = (e: Entry) => `"${(e.modified ?? 0).toString(36)}-${e.size.toString(36)}"`;

function propResponse(e: Entry, userPath: string): string {
  const props = [
    `<D:displayname>${xmlEscape(e.name || "cf-pan")}</D:displayname>`,
    e.isDir ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>",
    e.modified ? `<D:getlastmodified>${new Date(e.modified).toUTCString()}</D:getlastmodified>` : "",
    e.created ? `<D:creationdate>${new Date(e.created).toISOString()}</D:creationdate>` : "",
    e.isDir ? "" : `<D:getcontentlength>${e.size}</D:getcontentlength>`,
    e.isDir ? "" : `<D:getcontenttype>${xmlEscape(e.mime ?? "application/octet-stream")}</D:getcontenttype>`,
    e.isDir ? "" : `<D:getetag>${etag(e)}</D:getetag>`,
    "<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>",
  ].join("");
  return `<D:response><D:href>${xmlEscape(href(userPath, e.isDir))}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

const multistatus = (body: string) =>
  new Response(`<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`, {
    status: 207,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });

const status = (code: number, text = "") => new Response(text || null, { status: code });

/** stat() that returns null for "not found" instead of throwing. */
async function tryStat(vfs: VFS, real: string): Promise<Entry | null> {
  try {
    return await vfs.stat(real);
  } catch (err) {
    if (DriverError.from(err).code === "NOT_FOUND") return null;
    throw err;
  }
}

function can(user: User, perm: keyof Perms) {
  return user.role === "admin" || user.perms[perm];
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

export async function webdav(c: Context<AppEnv>): Promise<Response> {
  const settings = await getSettings(c.env);
  if (!settings.webdavEnabled) return status(404, "WebDAV is disabled");
  const method = c.req.method.toUpperCase();
  const url = new URL(c.req.url);

  // Bare /dav: most clients want the trailing slash on collections.
  if (url.pathname === PREFIX && method === "GET") return Response.redirect(`${url.origin}${PREFIX}/`, 301);

  if (method === "OPTIONS") {
    return new Response(null, { headers: { dav: "1, 2", allow: ALLOW, "ms-author-via": "DAV" } });
  }

  let user = await basicUser(c.env, c.req.header("authorization"));
  if (!user) {
    // Anonymous read access only when guest mode is on; writes always prompt for login.
    if (c.req.header("authorization") || !settings.guestEnabled || !READ_METHODS.has(method)) return challenge();
    user = { id: 0, username: "guest", role: "guest", basePath: normalizePath(settings.guestBasePath), perms: NO_PERMS };
  }

  let userPath: string;
  try {
    userPath = davPath(url.pathname);
  } catch {
    return status(400, "bad path encoding");
  }
  const real = toReal(user, userPath);
  const vfs = new VFS(c.env);

  try {
    switch (method) {
      case "PROPFIND": {
        const self = await tryStat(vfs, real);
        if (!self) return status(404);
        const parts = [propResponse(self, userPath)];
        // Depth: infinity is treated as 1 (walking whole remote drives is not an option).
        if (self.isDir && c.req.header("depth") !== "0") {
          const { items } = await vfs.list(real);
          for (const e of items) parts.push(propResponse(e, toUserPath(user, e.path)));
        }
        return multistatus(parts.join(""));
      }

      case "HEAD":
      case "GET": {
        const e = await tryStat(vfs, real);
        if (!e) return status(404);
        if (e.isDir) {
          if (method === "HEAD") return new Response(null, { headers: { "content-type": "text/html; charset=utf-8" } });
          const { items } = await vfs.list(real);
          const rows = items
            .map((i) => `<li><a href="${xmlEscape(href(toUserPath(user, i.path), i.isDir))}">${xmlEscape(i.name)}${i.isDir ? "/" : ""}</a></li>`)
            .join("");
          return new Response(`<!doctype html><meta charset="utf-8"><title>${xmlEscape(userPath)}</title><h1>${xmlEscape(userPath)}</h1><ul>${rows}</ul>`, {
            headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": "default-src 'none'" },
          });
        }
        if (method === "HEAD") {
          const h = new Headers({ "content-type": e.mime ?? "application/octet-stream", "accept-ranges": "bytes", etag: etag(e) });
          h.set("content-length", String(e.size));
          if (e.modified) h.set("last-modified", new Date(e.modified).toUTCString());
          return new Response(null, { headers: h });
        }
        return serveFile(c.req.raw, c.env, real, { forceProxy: !settings.webdavRedirect });
      }

      case "PUT": {
        if (!can(user, "write")) return status(403);
        const existing = await tryStat(vfs, real);
        if (existing?.isDir) return status(405, "a collection exists at this path");
        // Finder streams with chunked encoding and announces the size in X-Expected-Entity-Length.
        const len = c.req.header("content-length") ?? c.req.header("x-expected-entity-length");
        await vfs.put(real, {
          size: len !== undefined ? Number(len) : -1,
          mime: c.req.header("content-type") || undefined,
          stream: c.req.raw.body ?? new Blob([]).stream(),
        });
        return status(existing ? 204 : 201);
      }

      case "MKCOL": {
        if (!can(user, "write")) return status(403);
        if (c.req.raw.body && c.req.header("content-length") !== "0") return status(415);
        if (await tryStat(vfs, real)) return status(405, "already exists");
        if (!(await tryStat(vfs, dirname(real)))) return status(409, "parent does not exist");
        await vfs.mkdir(real);
        return status(201);
      }

      case "DELETE": {
        if (!can(user, "delete")) return status(403);
        if (real === normalizePath(user.basePath)) return status(403);
        if (!(await tryStat(vfs, real))) return status(404);
        await vfs.remove(real);
        return status(204);
      }

      case "COPY":
      case "MOVE":
        return await copyOrMove(c, vfs, user, real, method === "MOVE");

      case "PROPPATCH": {
        if (!can(user, "write")) return status(403);
        // Properties are not stored; acknowledge (Windows sets Win32 timestamps after uploads).
        if (!(await tryStat(vfs, real))) return status(404);
        return multistatus(
          `<D:response><D:href>${xmlEscape(href(userPath, false))}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`,
        );
      }

      case "LOCK": {
        const token = `opaquelocktoken:${crypto.randomUUID()}`;
        const timeout = "Second-3600";
        const body = `<?xml version="1.0" encoding="utf-8"?>\n<D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>${c.req.header("depth") === "0" ? "0" : "infinity"}</D:depth><D:timeout>${timeout}</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken><D:lockroot><D:href>${xmlEscape(href(userPath, false))}</D:href></D:lockroot></D:activelock></D:lockdiscovery></D:prop>`;
        return new Response(body, { status: 200, headers: { "content-type": "application/xml; charset=utf-8", "lock-token": `<${token}>` } });
      }

      case "UNLOCK":
        return status(204);

      default:
        return new Response(null, { status: 405, headers: { allow: ALLOW } });
    }
  } catch (err) {
    const e = toApiError(err);
    const code = e.code === "ALREADY_EXISTS" ? 412 : e.code === "NOT_SUPPORTED" ? 403 : e.status;
    return status(code, e.message);
  }
}

async function copyOrMove(c: Context<AppEnv>, vfs: VFS, user: User, src: string, isMove: boolean): Promise<Response> {
  if (!can(user, "write") || (isMove && !can(user, "delete"))) return status(403);
  const destHeader = c.req.header("destination");
  if (!destHeader) return status(400, "Destination header required");
  let dstUrl: URL;
  try {
    dstUrl = new URL(destHeader, c.req.url);
  } catch {
    return status(400, "bad Destination");
  }
  if (!dstUrl.pathname.startsWith(PREFIX + "/")) return status(502, "Destination is on another server");
  const dst = toReal(user, davPath(dstUrl.pathname));
  if (src === normalizePath(user.basePath)) return status(403);
  if (dst === src) return status(403, "source and destination are the same");
  if (dst.startsWith(src + "/")) return status(409, "cannot copy or move a collection into itself");

  const entry = await tryStat(vfs, src);
  if (!entry) return status(404);
  if (!(await tryStat(vfs, dirname(dst)))) return status(409, "destination parent does not exist");

  const existing = await tryStat(vfs, dst);
  if (existing) {
    if ((c.req.header("overwrite") ?? "T").toUpperCase() === "F") return status(412);
    if (!can(user, "delete")) return status(403);
    await vfs.remove(dst);
  }

  const sameName = basename(src) === basename(dst);
  const sameDir = dirname(src) === dirname(dst);
  if (isMove) {
    if (sameDir) await vfs.rename(src, basename(dst));
    else {
      await vfs.move(src, dirname(dst));
      if (!sameName) await vfs.rename(normalizePath(`${dirname(dst)}/${basename(src)}`), basename(dst));
    }
  } else if (!entry.isDir && (sameDir || !sameName)) {
    await vfs.copyFileAs(src, dst);
  } else if (sameDir) {
    return status(403, "duplicating a folder in place is not supported");
  } else {
    await vfs.copy(src, dirname(dst));
    if (!sameName) await vfs.rename(normalizePath(`${dirname(dst)}/${basename(src)}`), basename(dst));
  }
  return status(existing ? 204 : 201);
}
