import type { Env } from "../env";
import { randomId } from "./crypto";
import { badRequest } from "./http";

export interface Settings {
  siteTitle: string;
  guestEnabled: boolean;
  guestBasePath: string;
  /** Seconds a signed download link stays valid; 0 = forever. */
  linkExpiry: number;
  /** Serve the file tree over WebDAV at /dav. */
  webdavEnabled: boolean;
  /** WebDAV GET may 302 to upstream links (saves Worker bandwidth; some clients can't follow). */
  webdavRedirect: boolean;
  /** Serve an S3-compatible API at /s3 (path-style, SigV4 with per-user access keys). */
  s3Enabled: boolean;
  /** S3 bucket name → directory, relative to each user's base path. */
  s3Buckets: S3Bucket[];
}

export interface S3Bucket {
  name: string;
  path: string;
}

/** S3 bucket naming rules (lowercase letters, digits, dots and hyphens; 3–63 chars). */
export const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

function validateBuckets(v: unknown): S3Bucket[] {
  if (!Array.isArray(v)) throw badRequest("s3Buckets must be an array");
  const seen = new Set<string>();
  return v.map((b) => {
    const name = String(b?.name ?? "").trim();
    const path = String(b?.path ?? "").trim() || "/";
    if (!BUCKET_NAME.test(name)) throw badRequest(`invalid bucket name "${name}": use 3–63 lowercase letters, digits, "." or "-"`);
    if (seen.has(name)) throw badRequest(`duplicate bucket "${name}"`);
    seen.add(name);
    return { name, path: path.startsWith("/") ? path : "/" + path };
  });
}

const DEFAULTS: Settings = {
  siteTitle: "cf-pan",
  guestEnabled: false,
  guestBasePath: "/",
  linkExpiry: 4 * 3600,
  webdavEnabled: true,
  webdavRedirect: false,
  s3Enabled: true,
  s3Buckets: [{ name: "cf-pan", path: "/" }],
};

let cache: { at: number; value: Settings } | null = null;
let secretCache: string | null = null;

export async function getSettings(env: Env): Promise<Settings> {
  if (cache && Date.now() - cache.at < 10_000) return cache.value;
  const rows = await env.DB.prepare("SELECT key, value FROM settings WHERE key != 'secret'").all<{ key: string; value: string }>();
  const value: Settings = { ...DEFAULTS };
  for (const r of rows.results) {
    if (r.key in DEFAULTS) (value as any)[r.key] = JSON.parse(r.value);
  }
  cache = { at: Date.now(), value };
  return value;
}

export async function updateSettings(env: Env, patch: Partial<Settings>): Promise<Settings> {
  const stmts = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULTS) || v === undefined) continue;
    if (typeof v !== typeof (DEFAULTS as any)[k]) throw badRequest(`invalid value for ${k}`);
    const value = k === "s3Buckets" ? validateBuckets(v) : v;
    stmts.push(
      env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(
        k,
        JSON.stringify(value),
      ),
    );
  }
  if (stmts.length) await env.DB.batch(stmts);
  cache = null;
  return getSettings(env);
}

/** Server secret: JWT_SECRET env var, or a random one generated on first use and kept in D1. */
export async function getSecret(env: Env): Promise<string> {
  if (env.JWT_SECRET) return env.JWT_SECRET;
  if (secretCache) return secretCache;
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'secret'").first<{ value: string }>();
  if (row) return (secretCache = JSON.parse(row.value));
  const s = randomId(48);
  await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('secret', ?)").bind(JSON.stringify(s)).run();
  // Re-read in case another isolate won the race.
  const won = await env.DB.prepare("SELECT value FROM settings WHERE key = 'secret'").first<{ value: string }>();
  return (secretCache = JSON.parse(won!.value));
}
