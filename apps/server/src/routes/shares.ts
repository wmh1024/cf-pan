import { normalizePath, joinPath } from "@cf-pan/sdk";
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { currentUser, requirePerm, toReal, toUserPath } from "../lib/auth";
import { randomId, safeEqual, sha256 } from "../lib/crypto";
import { ApiError, badRequest, notFound, ok, readJson } from "../lib/http";
import { VFS } from "../fs/vfs";
import { toItem } from "./fs";

interface ShareRow {
  id: string;
  path: string;
  name: string;
  is_dir: number;
  password: string | null;
  expires_at: number | null;
  user_id: number;
  views: number;
  created_at: number;
  username?: string;
}

const hashSharePassword = (id: string, pw: string) => sha256(`share:${id}:${pw}`);

export const shareRoutes = new Hono<AppEnv>()
  .get("/", async (c) => {
    const user = currentUser(c);
    const sql = "SELECT s.*, u.username FROM shares s LEFT JOIN users u ON u.id = s.user_id";
    const q =
      user.role === "admin"
        ? c.env.DB.prepare(`${sql} ORDER BY s.created_at DESC`)
        : c.env.DB.prepare(`${sql} WHERE s.user_id = ? ORDER BY s.created_at DESC`).bind(user.id);
    const { results } = await q.all<ShareRow>();
    return ok(
      c,
      results.map((r) => ({
        id: r.id,
        path: toUserPath(user, r.path),
        name: r.name,
        isDir: !!r.is_dir,
        hasPassword: !!r.password,
        expiresAt: r.expires_at,
        createdAt: r.created_at,
        views: r.views,
        creator: r.username ?? "",
      })),
    );
  })

  .post("/", async (c) => {
    const user = requirePerm(c, "share");
    if (user.role === "guest") throw new ApiError(403, "FORBIDDEN", "guests cannot share");
    const body = await readJson<{ path?: string; password?: string; expiresIn?: number }>(c);
    if (!body.path) throw badRequest("path is required");
    const real = toReal(user, body.path);
    const entry = await new VFS(c.env).stat(real);
    const id = randomId(10);
    const now = Date.now();
    const expiresAt = body.expiresIn && body.expiresIn > 0 ? now + body.expiresIn * 1000 : null;
    const pw = body.password ? await hashSharePassword(id, body.password) : null;
    const name = entry.name || "root";
    await c.env.DB.prepare(
      "INSERT INTO shares (id, path, name, is_dir, password, expires_at, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(id, real, name, entry.isDir ? 1 : 0, pw, expiresAt, user.id, now)
      .run();
    return ok(c, { id, path: toUserPath(user, real), name, isDir: entry.isDir, hasPassword: !!pw, expiresAt, createdAt: now, views: 0, creator: user.username }, 201);
  })

  .delete("/:id", async (c) => {
    const user = currentUser(c);
    const q =
      user.role === "admin"
        ? c.env.DB.prepare("DELETE FROM shares WHERE id = ?").bind(c.req.param("id"))
        : c.env.DB.prepare("DELETE FROM shares WHERE id = ? AND user_id = ?").bind(c.req.param("id"), user.id);
    const r = await q.run();
    if (!r.meta.changes) throw notFound("share not found");
    return ok(c, {});
  });

/** Public share access: GET /api/s/:id?path=&password= */
export const publicShareRoutes = new Hono<AppEnv>().get("/:id", async (c) => {
  const id = c.req.param("id");
  const share = await c.env.DB.prepare("SELECT * FROM shares WHERE id = ?").bind(id).first<ShareRow>();
  if (!share) throw notFound("share not found");
  if (share.expires_at && share.expires_at < Date.now()) throw new ApiError(410, "EXPIRED", "this share has expired");
  if (share.password) {
    const pw = c.req.query("password");
    if (!pw) throw new ApiError(401, "PASSWORD_REQUIRED", "password required");
    if (!safeEqual(await hashSharePassword(id, pw), share.password)) throw new ApiError(403, "WRONG_PASSWORD", "wrong password");
  }
  // The owner may have been disabled or deleted since.
  const owner = await c.env.DB.prepare("SELECT disabled FROM users WHERE id = ?").bind(share.user_id).first<{ disabled: number }>();
  if (!owner || owner.disabled) throw notFound("share not found");

  const sub = normalizePath(c.req.query("path") ?? "/");
  const meta = { id: share.id, name: share.name, isDir: !!share.is_dir, expiresAt: share.expires_at };
  const vfs = new VFS(c.env);
  const view = (r: string) => toUserPath({ basePath: share.path }, r);
  if (sub === "/") c.executionCtx.waitUntil(c.env.DB.prepare("UPDATE shares SET views = views + 1 WHERE id = ?").bind(id).run());

  if (!share.is_dir) {
    if (sub !== "/") throw notFound();
    const item = await toItem(c.env, await vfs.stat(share.path), () => "/");
    return ok(c, { share: meta, path: "/", item });
  }
  const real = joinPath(share.path, sub);
  const { items } = await vfs.list(real);
  return ok(c, { share: meta, path: sub, items: await Promise.all(items.map((e) => toItem(c.env, e, view))) });
});
