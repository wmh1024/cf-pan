import { waitUntil } from "cloudflare:workers";
import {
  DriverError,
  normalizePath,
  type ConfigField,
  type Driver,
  type DriverContext,
  type DriverManifest,
  type HostFS,
  type KVState,
} from "@cf-pan/sdk";
import type { Env } from "../env";
import { getRegistry } from "../drivers/registry";
import { VFS } from "./vfs";

export interface Mount {
  id: string;
  path: string;
  driver: string;
  config: Record<string, unknown>;
  downloadMode: "redirect" | "proxy" | null;
  disabled: boolean;
  order: number;
  remark: string;
  status: "ok" | "error" | "unknown";
  error?: string;
  updatedAt: number;
}

interface MountRow {
  id: string;
  path: string;
  driver: string;
  config: string;
  download_mode: string | null;
  disabled: number;
  sort: number;
  remark: string;
  status: string;
  error: string | null;
  updated_at: number;
}

/** DriverContext as created by this host. */
export interface HostContext extends DriverContext<Record<string, unknown>> {
  /** Changes when an admin edits the mount; used to invalidate cached instances (also remotely). */
  configVersion: string;
}

export interface Instance {
  mount: Mount;
  manifest: DriverManifest;
  driver: Driver;
  ctx: HostContext;
}

export const rowToMount = (r: MountRow): Mount => ({
  id: r.id,
  path: r.path,
  driver: r.driver,
  config: JSON.parse(r.config),
  downloadMode: (r.download_mode as Mount["downloadMode"]) ?? null,
  disabled: !!r.disabled,
  order: r.sort,
  remark: r.remark,
  status: r.status as Mount["status"],
  error: r.error ?? undefined,
  updatedAt: r.updated_at,
});

// ---------------------------------------------------------------------------
// Mount table cache (per isolate)
// ---------------------------------------------------------------------------

const MOUNTS_TTL = 15_000;
let mountsCache: { at: number; list: Mount[] } | null = null;

export async function getMounts(env: Env, fresh = false): Promise<Mount[]> {
  if (!fresh && mountsCache && Date.now() - mountsCache.at < MOUNTS_TTL) return mountsCache.list;
  const { results } = await env.DB.prepare("SELECT * FROM mounts ORDER BY sort, path").all<MountRow>();
  const list = results.map(rowToMount);
  mountsCache = { at: Date.now(), list };
  return list;
}

export function invalidateMounts(id?: string) {
  mountsCache = null;
  if (id) dropInstance(id);
}

/** Longest-prefix match of an enabled mount for an absolute real path. */
export function resolveMount(mounts: Mount[], path: string): { mount: Mount; sub: string } | null {
  let best: Mount | null = null;
  for (const m of mounts) {
    if (m.disabled) continue;
    if (path === m.path || m.path === "/" || path.startsWith(m.path + "/")) {
      if (!best || m.path.length > best.path.length) best = m;
    }
  }
  if (!best) return null;
  const sub = best.path === "/" ? path : path.slice(best.path.length) || "/";
  return { mount: best, sub: normalizePath(sub) };
}

// ---------------------------------------------------------------------------
// Driver instances (per isolate)
// ---------------------------------------------------------------------------

const instances = new Map<string, { version: number; promise: Promise<Instance> }>();

function dropInstance(id: string) {
  const e = instances.get(id);
  instances.delete(id);
  e?.promise.then((i) => i.driver.drop?.()).catch(() => {});
}

export async function getInstance(env: Env, mount: Mount): Promise<Instance> {
  const cached = instances.get(mount.id);
  if (cached && cached.version === mount.updatedAt) {
    const inst = await cached.promise;
    // Another isolate may have rotated a token via saveConfig: pick up the newer values.
    Object.assign(inst.ctx.config, applyDefaults(inst.manifest.config, mount.config));
    return inst;
  }
  if (cached) dropInstance(mount.id);
  const promise = createInstance(env, mount);
  instances.set(mount.id, { version: mount.updatedAt, promise });
  try {
    return await promise;
  } catch (err) {
    if (instances.get(mount.id)?.promise === promise) instances.delete(mount.id);
    throw err;
  }
}

/** Re-create and initialise the instance, recording the result as the mount's status. */
export async function testMount(env: Env, mount: Mount): Promise<{ ok: boolean; error?: string }> {
  dropInstance(mount.id);
  try {
    await getInstance(env, mount);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: DriverError.from(err).message };
  }
}

export function applyDefaults(fields: ConfigField[], config: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...config };
  for (const f of fields) {
    if (out[f.key] === undefined || out[f.key] === null || out[f.key] === "") {
      if (f.default !== undefined) out[f.key] = f.default;
    }
    if (f.type === "number" && typeof out[f.key] === "string" && out[f.key] !== "") out[f.key] = Number(out[f.key]);
    if (f.type === "boolean" && typeof out[f.key] === "string") out[f.key] = out[f.key] === "true";
  }
  return out;
}

export function validateConfig(fields: ConfigField[], config: Record<string, unknown>) {
  for (const f of fields) {
    const v = config[f.key];
    if (f.required && (v === undefined || v === null || v === "")) {
      throw new DriverError("INVALID_CONFIG", `"${f.label}" is required`);
    }
    if (f.type === "select" && v !== undefined && v !== "" && f.options && !f.options.some((o) => o.value === v)) {
      throw new DriverError("INVALID_CONFIG", `"${f.label}" has an invalid value`);
    }
  }
}

async function createInstance(env: Env, mount: Mount): Promise<Instance> {
  const reg = await getRegistry(env);
  const entry = reg.get(mount.driver);
  try {
    if (!entry) throw new DriverError("INVALID_CONFIG", `driver "${mount.driver}" is not installed`);
    const manifest = entry.plugin.manifest;
    const config = applyDefaults(manifest.config, mount.config);
    validateConfig(manifest.config, config);
    const ctx = makeContext(env, mount, config);
    const driver = await entry.plugin.create(ctx);
    await driver.init?.();
    if (mount.status !== "ok") setStatus(env, mount, "ok");
    return { mount, manifest, driver, ctx };
  } catch (err) {
    setStatus(env, mount, "error", DriverError.from(err).message);
    throw err;
  }
}

function setStatus(env: Env, mount: Mount, status: Mount["status"], error?: string) {
  mount.status = status;
  mount.error = error;
  waitUntil(
    env.DB.prepare("UPDATE mounts SET status = ?, error = ? WHERE id = ?").bind(status, error ?? null, mount.id).run().catch(() => {}),
  );
}

function makeContext(env: Env, mount: Mount, config: Record<string, unknown>): HostContext {
  const tag = `[mount ${mount.path} (${mount.driver})]`;
  return {
    config,
    configVersion: String(mount.updatedAt),
    mount: { id: mount.id, path: mount.path },
    state: stateStore(env, mount.id),
    async saveConfig(patch) {
      Object.assign(config, patch);
      const { results } = await env.DB.prepare("SELECT config FROM mounts WHERE id = ?").bind(mount.id).all<{ config: string }>();
      if (!results.length) return;
      const merged = { ...JSON.parse(results[0].config), ...patch };
      await env.DB.prepare("UPDATE mounts SET config = ? WHERE id = ?").bind(JSON.stringify(merged), mount.id).run();
      Object.assign(mount.config, patch);
    },
    fetch: (input, init) => fetch(input, init),
    binding: <T>(name: string) => env[name] as T | undefined,
    log: {
      debug: (...a) => console.debug(tag, ...a),
      info: (...a) => console.info(tag, ...a),
      warn: (...a) => console.warn(tag, ...a),
      error: (...a) => console.error(tag, ...a),
    },
    waitUntil,
    fs: hostFS(env, mount),
  };
}

/**
 * Whole-VFS access for wrapper drivers. Calls into the driver's own mount are refused;
 * cycles across several wrapper mounts (A → B → A) are the admin's responsibility.
 */
function hostFS(env: Env, mount: Mount): HostFS {
  const vfs = new VFS(env);
  const guard = (p: string) => {
    const n = normalizePath(p);
    if (mount.path === "/" || n === mount.path || n.startsWith(mount.path + "/")) {
      throw new DriverError("FORBIDDEN", `a driver cannot access its own mount (${mount.path})`);
    }
    return n;
  };
  return {
    list: async (p) => (await vfs.list(guard(p))).items,
    stat: (p) => vfs.stat(guard(p)),
    link: async (p, args) => (await vfs.link(guard(p), args ?? {})).link,
    put: (p, file) => vfs.put(guard(p), file),
    mkdir: (p) => vfs.mkdir(guard(p)),
    rename: (p, name) => vfs.rename(guard(p), name),
    move: (p, dst) => vfs.move(guard(p), guard(dst)),
    copy: (p, dst) => vfs.copy(guard(p), guard(dst)),
    remove: (p) => vfs.remove(guard(p)),
  };
}

// ---------------------------------------------------------------------------
// Per-mount persistent state: D1 with an in-memory read-through layer
// ---------------------------------------------------------------------------

const memState = new Map<string, { value: unknown; exp: number }>();

function stateStore(env: Env, mountId: string): KVState {
  const k = (key: string) => `${mountId}\u0000${key}`;
  return {
    async get<T>(key: string) {
      const m = memState.get(k(key));
      if (m && m.exp > Date.now()) return m.value as T;
      const row = await env.DB.prepare(
        "SELECT value, expires_at FROM mount_state WHERE mount_id = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?)",
      )
        .bind(mountId, key, Date.now())
        .first<{ value: string; expires_at: number | null }>();
      if (!row) return null;
      const value = JSON.parse(row.value) as T;
      memState.set(k(key), { value, exp: Math.min(row.expires_at ?? Infinity, Date.now() + 60_000) });
      return value;
    },
    async set(key, value, ttl) {
      const exp = ttl ? Date.now() + ttl * 1000 : null;
      memState.set(k(key), { value, exp: Math.min(exp ?? Infinity, Date.now() + 60_000) });
      await env.DB.prepare(
        "INSERT INTO mount_state (mount_id, key, value, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(mount_id, key) DO UPDATE SET value = excluded.value, expires_at = excluded.expires_at",
      )
        .bind(mountId, key, JSON.stringify(value), exp)
        .run();
    },
    async delete(key) {
      memState.delete(k(key));
      await env.DB.prepare("DELETE FROM mount_state WHERE mount_id = ? AND key = ?").bind(mountId, key).run();
    },
  };
}
