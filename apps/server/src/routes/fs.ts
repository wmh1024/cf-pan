import { basename, normalizePath } from "@cf-pan/sdk";
import { Hono } from "hono";
import type { AppEnv, Env, User } from "../env";
import { currentUser, requirePerm, signedUrl, toReal, toUserPath } from "../lib/auth";
import { signToken, verifyToken } from "../lib/crypto";
import { ApiError, badRequest, forbidden, ok, readJson } from "../lib/http";
import { getSecret } from "../lib/settings";
import { VFS, type Entry } from "../fs/vfs";

export interface FileItem {
  name: string;
  path: string;
  size: number;
  isDir: boolean;
  modified?: number;
  mime?: string;
  thumb?: string;
  mountPoint?: boolean;
  url?: string;
}

/** Convert a VFS entry for a client. `view` maps real paths to what the client sees. */
export async function toItem(env: Env, e: Entry, view: (real: string) => string): Promise<FileItem> {
  return {
    name: e.name,
    path: view(e.path),
    size: e.size,
    isDir: e.isDir,
    modified: e.modified,
    mime: e.mime,
    thumb: e.thumb,
    mountPoint: e.mountPoint,
    url: e.isDir ? undefined : await signedUrl(env, e.path),
  };
}

function paths(user: User, list: unknown): string[] {
  if (!Array.isArray(list) || !list.length || !list.every((p) => typeof p === "string")) throw badRequest("paths must be a non-empty string array");
  return list.map((p) => {
    const real = toReal(user, p);
    if (real === normalizePath(user.basePath)) throw forbidden("cannot modify your root folder");
    return real;
  });
}

interface MultipartToken {
  t: "mp";
  p: string;
  u: string;
  uid: number;
}

async function readMultipartToken(env: Env, user: User, token: string | undefined): Promise<MultipartToken> {
  const t = token ? await verifyToken<MultipartToken>(await getSecret(env), token) : null;
  if (!t || t.t !== "mp" || t.uid !== user.id) throw new ApiError(400, "BAD_UPLOAD_TOKEN", "invalid or expired upload token");
  return t;
}

export const fsRoutes = new Hono<AppEnv>()
  .get("/list", async (c) => {
    const user = currentUser(c);
    const path = toReal(user, c.req.query("path"));
    const { items, capabilities } = await new VFS(c.env).list(path, c.req.query("refresh") === "1");
    const view = (r: string) => toUserPath(user, r);
    return ok(c, { path: view(path), items: await Promise.all(items.map((e) => toItem(c.env, e, view))), capabilities });
  })

  .get("/get", async (c) => {
    const user = currentUser(c);
    const entry = await new VFS(c.env).stat(toReal(user, c.req.query("path")));
    return ok(c, { item: await toItem(c.env, entry, (r) => toUserPath(user, r)) });
  })

  .post("/mkdir", async (c) => {
    const user = requirePerm(c, "write");
    const { path } = await readJson<{ path?: string }>(c);
    if (!path) throw badRequest("path is required");
    await new VFS(c.env).mkdir(toReal(user, path));
    return ok(c, {});
  })

  .post("/rename", async (c) => {
    const user = requirePerm(c, "write");
    const { path, name } = await readJson<{ path?: unknown; name?: string }>(c);
    const [real] = paths(user, [path]);
    await new VFS(c.env).rename(real, (name ?? "").trim());
    return ok(c, {});
  })

  .post("/move", async (c) => {
    const user = requirePerm(c, "write");
    const body = await readJson<{ paths?: unknown; dst?: string }>(c);
    const vfs = new VFS(c.env);
    for (const p of paths(user, body.paths)) await vfs.move(p, toReal(user, body.dst));
    return ok(c, {});
  })

  .post("/copy", async (c) => {
    const user = requirePerm(c, "write");
    const body = await readJson<{ paths?: unknown; dst?: string }>(c);
    const vfs = new VFS(c.env);
    for (const p of paths(user, body.paths)) await vfs.copy(p, toReal(user, body.dst));
    return ok(c, {});
  })

  .post("/remove", async (c) => {
    const user = requirePerm(c, "delete");
    const body = await readJson<{ paths?: unknown }>(c);
    const vfs = new VFS(c.env);
    for (const p of paths(user, body.paths)) await vfs.remove(p);
    return ok(c, {});
  })

  .put("/put", async (c) => {
    const user = requirePerm(c, "write");
    const raw = c.req.header("x-path");
    if (!raw) throw badRequest("X-Path header is required");
    const real = toReal(user, decodeURIComponent(raw));
    if (!basename(real)) throw badRequest("invalid file path");
    const body = c.req.raw.body ?? new Blob([]).stream();
    const len = c.req.header("content-length");
    await new VFS(c.env).put(real, {
      size: len ? Number(len) : -1,
      mime: c.req.header("content-type") || undefined,
      stream: body,
    });
    return ok(c, {});
  })

  .post("/multipart/init", async (c) => {
    const user = requirePerm(c, "write");
    const { path, size, mime } = await readJson<{ path?: string; size?: number; mime?: string }>(c);
    if (!path || typeof size !== "number" || size < 0) throw badRequest("path and size are required");
    const real = toReal(user, path);
    const r = await new VFS(c.env).multipartInit(real, size, mime);
    const token = await signToken(await getSecret(c.env), { t: "mp", p: real, u: r.uploadId, uid: user.id }, 24 * 3600);
    return ok(c, { token, partSize: r.partSize });
  })

  .put("/multipart/part", async (c) => {
    const user = requirePerm(c, "write");
    const t = await readMultipartToken(c.env, user, c.req.query("token"));
    const part = Number(c.req.query("part"));
    const len = Number(c.req.header("content-length"));
    if (!Number.isInteger(part) || part < 1) throw badRequest("part must be a positive integer");
    if (!c.req.raw.body || !len) throw badRequest("part body with Content-Length is required");
    const r = await new VFS(c.env).multipartPart(t.p, t.u, part, c.req.raw.body, len);
    return ok(c, { etag: r.etag });
  })

  .post("/multipart/complete", async (c) => {
    const user = requirePerm(c, "write");
    const body = await readJson<{ token?: string; parts?: { partNumber: number; etag: string }[] }>(c);
    const t = await readMultipartToken(c.env, user, body.token);
    if (!Array.isArray(body.parts) || !body.parts.length) throw badRequest("parts are required");
    const parts = [...body.parts].sort((a, b) => a.partNumber - b.partNumber);
    await new VFS(c.env).multipartComplete(t.p, t.u, parts);
    return ok(c, {});
  })

  .post("/multipart/abort", async (c) => {
    const user = requirePerm(c, "write");
    const body = await readJson<{ token?: string }>(c);
    const t = await readMultipartToken(c.env, user, body.token);
    await new VFS(c.env).multipartAbort(t.p, t.u);
    return ok(c, {});
  });
