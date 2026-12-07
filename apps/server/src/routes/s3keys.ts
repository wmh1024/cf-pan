/** Per-user S3 access keys (for the S3-compatible API at /s3). */
import { Hono } from "hono";
import type { AppEnv } from "../env";
import { currentUser } from "../lib/auth";
import { randomId } from "../lib/crypto";
import { badRequest, forbidden, notFound, ok, readJson } from "../lib/http";
import { getSettings } from "../lib/settings";

interface KeyRow {
  access_key: string;
  user_id: number;
  name: string;
  created_at: number;
  last_used_at: number | null;
}

const MAX_KEYS = 20;

const toKey = (r: KeyRow) => ({ accessKey: r.access_key, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at });

export const s3KeyRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    const user = currentUser(c);
    if (user.role === "guest") throw forbidden("guests cannot create access keys");
    await next();
  })

  .get("/", async (c) => {
    const user = currentUser(c);
    const rows = await c.env.DB.prepare("SELECT access_key, user_id, name, created_at, last_used_at FROM s3_keys WHERE user_id = ? ORDER BY created_at DESC")
      .bind(user.id)
      .all<KeyRow>();
    const { s3Enabled, s3Buckets } = await getSettings(c.env);
    return ok(c, { enabled: s3Enabled, buckets: s3Buckets, keys: rows.results.map(toKey) });
  })

  /** Creates a key pair. The secret is returned only here. */
  .post("/", async (c) => {
    const user = currentUser(c);
    const { name } = await readJson<{ name?: string }>(c);
    const label = (name ?? "").trim().slice(0, 64);
    const count = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM s3_keys WHERE user_id = ?").bind(user.id).first<{ n: number }>();
    if ((count?.n ?? 0) >= MAX_KEYS) throw badRequest(`at most ${MAX_KEYS} access keys per user`);
    const accessKey = "CFP" + randomId(17).toUpperCase().replace(/[^A-Z0-9]/g, "X");
    const secret = randomId(40);
    const now = Date.now();
    await c.env.DB.prepare("INSERT INTO s3_keys (access_key, secret, user_id, name, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(accessKey, secret, user.id, label, now)
      .run();
    return ok(c, { accessKey, secretKey: secret, name: label, createdAt: now, lastUsedAt: null }, 201);
  })

  .delete("/:key", async (c) => {
    const user = currentUser(c);
    const r = await c.env.DB.prepare("DELETE FROM s3_keys WHERE access_key = ? AND user_id = ?").bind(c.req.param("key"), user.id).run();
    if (!r.meta.changes) throw notFound("access key not found");
    return ok(c, {});
  });
