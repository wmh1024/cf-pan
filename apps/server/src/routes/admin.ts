import { normalizePath, type ConfigField } from "@cf-pan/sdk";
import { Hono } from "hono";
import type { AppEnv, Perms, Role } from "../env";
import { listManifests, getRegistry } from "../drivers/registry";
import { applyDefaults, getMounts, invalidateMounts, rowToMount, testMount, validateConfig, type Mount } from "../fs/mounts";
import { ALL_PERMS, NO_PERMS, requireAdmin, rowToUser, type UserRow } from "../lib/auth";
import { hashPassword, randomId } from "../lib/crypto";
import { ApiError, badRequest, notFound, ok, readJson } from "../lib/http";
import { getSettings, updateSettings, type Settings } from "../lib/settings";

const MASK = "******";
const isSecret = (f: ConfigField) => f.type === "password" || !!f.secret;

async function fieldsOf(env: AppEnv["Bindings"], driver: string): Promise<ConfigField[]> {
  const d = (await getRegistry(env)).get(driver);
  if (!d) throw badRequest(`unknown driver "${driver}"`);
  return d.plugin.manifest.config;
}

async function masked(env: AppEnv["Bindings"], m: Mount): Promise<Mount> {
  const fields = (await getRegistry(env)).get(m.driver)?.plugin.manifest.config ?? [];
  const config = { ...m.config };
  for (const f of fields) if (isSecret(f) && config[f.key]) config[f.key] = MASK;
  return { ...m, config };
}

interface MountBody {
  path?: string;
  driver?: string;
  config?: Record<string, unknown>;
  downloadMode?: "redirect" | "proxy" | null;
  disabled?: boolean;
  order?: number;
  remark?: string;
}

async function mountRow(c: { env: AppEnv["Bindings"] }, id: string) {
  const row = await c.env.DB.prepare("SELECT * FROM mounts WHERE id = ?").bind(id).first<any>();
  if (!row) throw notFound("mount not found");
  return rowToMount(row);
}

function checkMountBody(b: MountBody) {
  if (!b.path || !b.driver) throw badRequest("path and driver are required");
  if (b.downloadMode != null && b.downloadMode !== "redirect" && b.downloadMode !== "proxy") throw badRequest("invalid downloadMode");
  return normalizePath(b.path);
}

function uniqueViolation(err: unknown) {
  if (String(err).includes("UNIQUE")) throw new ApiError(409, "ALREADY_EXISTS", "another mount already uses this path");
  throw err;
}

const userPerms = (role: Role, p?: Partial<Perms>): Perms => (role === "admin" ? ALL_PERMS : { ...NO_PERMS, ...p });

export const adminRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    requireAdmin(c);
    await next();
  })

  .get("/drivers", async (c) => ok(c, await listManifests(c.env)))

  // ---- mounts ---------------------------------------------------------------
  .get("/mounts", async (c) => {
    const mounts = await getMounts(c.env, true);
    return ok(c, await Promise.all(mounts.map((m) => masked(c.env, m))));
  })

  .post("/mounts", async (c) => {
    const b = await readJson<MountBody>(c);
    const path = checkMountBody(b);
    const fields = await fieldsOf(c.env, b.driver!);
    const config = b.config ?? {};
    validateConfig(fields, applyDefaults(fields, config));
    const id = randomId(12);
    await c.env.DB.prepare(
      "INSERT INTO mounts (id, path, driver, config, download_mode, disabled, sort, remark, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
      .bind(id, path, b.driver, JSON.stringify(config), b.downloadMode ?? null, b.disabled ? 1 : 0, b.order ?? 0, b.remark ?? "", Date.now())
      .run()
      .catch(uniqueViolation);
    invalidateMounts(id);
    const mount = await mountRow(c, id);
    if (!mount.disabled) await testMount(c.env, mount);
    return ok(c, await masked(c.env, mount), 201);
  })

  .put("/mounts/:id", async (c) => {
    const old = await mountRow(c, c.req.param("id"));
    const b = await readJson<MountBody>(c);
    const path = checkMountBody(b);
    const fields = await fieldsOf(c.env, b.driver!);
    const config = { ...(b.config ?? {}) };
    // Untouched secrets come back masked: keep the stored value (only if the driver is unchanged).
    for (const f of fields) {
      if (isSecret(f) && config[f.key] === MASK) config[f.key] = b.driver === old.driver ? old.config[f.key] : "";
    }
    validateConfig(fields, applyDefaults(fields, config));
    await c.env.DB.prepare(
      "UPDATE mounts SET path = ?, driver = ?, config = ?, download_mode = ?, disabled = ?, sort = ?, remark = ?, status = 'unknown', error = NULL, updated_at = ? WHERE id = ?",
    )
      .bind(path, b.driver, JSON.stringify(config), b.downloadMode ?? null, b.disabled ? 1 : 0, b.order ?? 0, b.remark ?? "", Math.max(Date.now(), old.updatedAt + 1), old.id)
      .run()
      .catch(uniqueViolation);
    if (b.driver !== old.driver) await c.env.DB.prepare("DELETE FROM mount_state WHERE mount_id = ?").bind(old.id).run();
    invalidateMounts(old.id);
    const mount = await mountRow(c, old.id);
    if (!mount.disabled) await testMount(c.env, mount);
    return ok(c, await masked(c.env, mount));
  })

  .delete("/mounts/:id", async (c) => {
    const id = c.req.param("id");
    const r = await c.env.DB.prepare("DELETE FROM mounts WHERE id = ?").bind(id).run();
    if (!r.meta.changes) throw notFound("mount not found");
    await c.env.DB.prepare("DELETE FROM mount_state WHERE mount_id = ?").bind(id).run();
    invalidateMounts(id);
    return ok(c, {});
  })

  .post("/mounts/:id/test", async (c) => {
    const mount = await mountRow(c, c.req.param("id"));
    return ok(c, await testMount(c.env, mount));
  })

  // ---- users ----------------------------------------------------------------
  .get("/users", async (c) => {
    const { results } = await c.env.DB.prepare("SELECT * FROM users ORDER BY id").all<UserRow>();
    return ok(c, results.map(rowToUser));
  })

  .post("/users", async (c) => {
    const b = await readJson<{ username?: string; password?: string; role?: Role; basePath?: string; perms?: Partial<Perms>; disabled?: boolean }>(c);
    const username = b.username?.trim();
    if (!username || !/^[\w.@-]{2,32}$/.test(username)) throw badRequest("invalid username");
    if (!b.password || b.password.length < 6) throw badRequest("password must be at least 6 characters");
    const role: Role = b.role === "admin" ? "admin" : "user";
    const r = await c.env.DB.prepare(
      "INSERT INTO users (username, password, role, base_path, perms, disabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *",
    )
      .bind(username, await hashPassword(b.password), role, normalizePath(b.basePath ?? "/"), JSON.stringify(userPerms(role, b.perms)), b.disabled ? 1 : 0, Date.now())
      .first<UserRow>()
      .catch((err) => {
        if (String(err).includes("UNIQUE")) throw new ApiError(409, "ALREADY_EXISTS", "username already taken");
        throw err;
      });
    return ok(c, rowToUser(r!), 201);
  })

  .put("/users/:id", async (c) => {
    const me = requireAdmin(c);
    const id = Number(c.req.param("id"));
    const old = await c.env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first<UserRow>();
    if (!old) throw notFound("user not found");
    const b = await readJson<{ username?: string; password?: string; role?: Role; basePath?: string; perms?: Partial<Perms>; disabled?: boolean }>(c);
    const role: Role = b.role === "admin" ? "admin" : b.role === "user" ? "user" : old.role;
    if (id === me.id && (role !== "admin" || b.disabled)) throw badRequest("you cannot demote or disable yourself");
    const username = b.username?.trim() || old.username;
    if (!/^[\w.@-]{2,32}$/.test(username)) throw badRequest("invalid username");
    if (b.password && b.password.length < 6) throw badRequest("password must be at least 6 characters");
    const password = b.password ? await hashPassword(b.password) : old.password;
    // Credential, role or status changes sign the user out everywhere.
    const bump = b.password || role !== old.role || !!b.disabled !== !!old.disabled ? 1 : 0;
    const r = await c.env.DB.prepare(
      "UPDATE users SET username = ?, password = ?, role = ?, base_path = ?, perms = ?, disabled = ?, token_version = token_version + ? WHERE id = ? RETURNING *",
    )
      .bind(username, password, role, normalizePath(b.basePath ?? old.base_path), JSON.stringify(userPerms(role, b.perms ?? JSON.parse(old.perms))), b.disabled ? 1 : 0, bump, id)
      .first<UserRow>()
      .catch((err) => {
        if (String(err).includes("UNIQUE")) throw new ApiError(409, "ALREADY_EXISTS", "username already taken");
        throw err;
      });
    return ok(c, rowToUser(r!));
  })

  .delete("/users/:id", async (c) => {
    const me = requireAdmin(c);
    const id = Number(c.req.param("id"));
    if (id === me.id) throw badRequest("you cannot delete yourself");
    const r = await c.env.DB.prepare("DELETE FROM users WHERE id = ?").bind(id).run();
    if (!r.meta.changes) throw notFound("user not found");
    await c.env.DB.batch([
      c.env.DB.prepare("DELETE FROM shares WHERE user_id = ?").bind(id),
      c.env.DB.prepare("DELETE FROM s3_keys WHERE user_id = ?").bind(id),
      c.env.DB.prepare("DELETE FROM s3_uploads WHERE user_id = ?").bind(id),
    ]);
    return ok(c, {});
  })

  // ---- settings -------------------------------------------------------------
  .get("/settings", async (c) => ok(c, await getSettings(c.env)))
  .put("/settings", async (c) => {
    const patch = await readJson<Partial<Settings>>(c);
    if (patch.guestBasePath !== undefined) patch.guestBasePath = normalizePath(String(patch.guestBasePath));
    if (patch.linkExpiry !== undefined && (!Number.isInteger(patch.linkExpiry) || patch.linkExpiry < 0)) throw badRequest("linkExpiry must be a non-negative integer");
    return ok(c, await updateSettings(c.env, patch));
  });
