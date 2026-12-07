import { Hono } from "hono";
import type { AppEnv } from "../env";
import { ALL_PERMS, currentUser, rowToUser, TOKEN_TTL, type UserRow } from "../lib/auth";
import { hashPassword, randomId, signToken, verifyPassword } from "../lib/crypto";
import { ApiError, badRequest, ok, readJson, unauthorized } from "../lib/http";
import { getSecret, getSettings } from "../lib/settings";
import { invalidateMounts } from "../fs/mounts";

export const VERSION = "0.1.0";

async function isInitialized(db: D1Database) {
  return !!(await db.prepare("SELECT 1 FROM users LIMIT 1").first());
}

async function issue(env: AppEnv["Bindings"], row: UserRow) {
  const token = await signToken(await getSecret(env), { sub: row.id, v: row.token_version }, TOKEN_TTL);
  return { token, user: rowToUser(row) };
}

function checkCredentials(body: { username?: string; password?: string }) {
  const username = body.username?.trim();
  if (!username || !/^[\w.@-]{2,32}$/.test(username)) throw badRequest("username must be 2-32 letters, digits or . _ @ -");
  if (!body.password || body.password.length < 6) throw badRequest("password must be at least 6 characters");
  return { username, password: body.password };
}

export const publicRoutes = new Hono<AppEnv>().get("/info", async (c) => {
  const s = await getSettings(c.env);
  return ok(c, { siteTitle: s.siteTitle, guestEnabled: s.guestEnabled, webdavEnabled: s.webdavEnabled, s3Enabled: s.s3Enabled, initialized: await isInitialized(c.env.DB), version: VERSION });
});

export const authRoutes = new Hono<AppEnv>()
  .post("/setup", async (c) => {
    if (await isInitialized(c.env.DB)) throw new ApiError(409, "ALREADY_INITIALIZED", "setup has already been completed");
    const { username, password } = checkCredentials(await readJson(c));
    const now = Date.now();
    const stmts = [
      c.env.DB.prepare(
        "INSERT INTO users (username, password, role, base_path, perms, created_at) SELECT ?, ?, 'admin', '/', ?, ? WHERE NOT EXISTS (SELECT 1 FROM users)",
      ).bind(username, await hashPassword(password), JSON.stringify(ALL_PERMS), now),
    ];
    if (c.env.BUCKET) {
      stmts.push(
        c.env.DB.prepare(
          "INSERT OR IGNORE INTO mounts (id, path, driver, config, remark, updated_at) VALUES (?, '/', 'r2', ?, 'Default storage', ?)",
        ).bind(randomId(12), JSON.stringify({ binding: "BUCKET", prefix: "" }), now),
      );
    }
    const [res] = await c.env.DB.batch(stmts);
    if (!res.meta.changes) throw new ApiError(409, "ALREADY_INITIALIZED", "setup has already been completed");
    invalidateMounts();
    const row = await c.env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(username).first<UserRow>();
    return ok(c, await issue(c.env, row!));
  })

  .post("/login", async (c) => {
    const body = await readJson<{ username?: string; password?: string }>(c);
    const row = await c.env.DB.prepare("SELECT * FROM users WHERE username = ?").bind(body.username?.trim() ?? "").first<UserRow>();
    // Always run a hash to keep timing uniform for unknown users.
    const valid = await verifyPassword(body.password ?? "", row?.password ?? "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA$x");
    if (!row || !valid) throw new ApiError(401, "INVALID_CREDENTIALS", "wrong username or password");
    if (row.disabled) throw new ApiError(403, "DISABLED", "this account is disabled");
    return ok(c, await issue(c.env, row));
  })

  .get("/me", (c) => ok(c, { user: currentUser(c) }))

  .post("/password", async (c) => {
    const user = currentUser(c);
    if (user.role === "guest") throw unauthorized();
    const { oldPassword, newPassword } = await readJson<{ oldPassword?: string; newPassword?: string }>(c);
    const row = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first<UserRow>();
    if (!row || !(await verifyPassword(oldPassword ?? "", row.password))) throw new ApiError(403, "INVALID_CREDENTIALS", "current password is wrong");
    if (!newPassword || newPassword.length < 6) throw badRequest("password must be at least 6 characters");
    // Bumping token_version signs out every other session.
    await c.env.DB.prepare("UPDATE users SET password = ?, token_version = token_version + 1 WHERE id = ?")
      .bind(await hashPassword(newPassword), user.id)
      .run();
    // Hand the caller a fresh token so this session survives.
    const fresh = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first<UserRow>();
    return ok(c, { token: (await issue(c.env, fresh!)).token });
  });
