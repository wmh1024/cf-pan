import { encodePath, joinPath, normalizePath } from "@cf-pan/sdk";
import type { Context, MiddlewareHandler } from "hono";
import type { AppEnv, Env, Perms, Role, User } from "../env";
import { hmac, safeEqual, verifyToken } from "./crypto";
import { forbidden, unauthorized } from "./http";
import { getSecret, getSettings } from "./settings";

export interface UserRow {
  id: number;
  username: string;
  password: string;
  role: Role;
  base_path: string;
  perms: string;
  disabled: number;
  token_version: number;
  created_at: number;
}

export const ALL_PERMS: Perms = { write: true, delete: true, share: true };
export const NO_PERMS: Perms = { write: false, delete: false, share: false };

export function rowToUser(r: UserRow): User {
  return {
    id: r.id,
    username: r.username,
    role: r.role,
    basePath: r.base_path,
    perms: r.role === "admin" ? ALL_PERMS : { ...NO_PERMS, ...JSON.parse(r.perms) },
    disabled: !!r.disabled,
    createdAt: r.created_at,
  };
}

export const TOKEN_TTL = 7 * 24 * 3600;

async function userFromToken(env: Env, token: string): Promise<User | null> {
  const payload = await verifyToken<{ sub: number; v: number }>(await getSecret(env), token);
  if (!payload) return null;
  const row = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(payload.sub).first<UserRow>();
  if (!row || row.disabled || row.token_version !== payload.v) return null;
  return rowToUser(row);
}

/** Resolves the caller: token → user (null if invalid); no token → guest if enabled, else null. Never rejects. */
export const authenticate: MiddlewareHandler<AppEnv> = async (c, next) => {
  const h = c.req.header("authorization");
  let user: User | null = null;
  if (h?.startsWith("Bearer ")) {
    // An invalid/revoked token is a 401, not a silent downgrade to guest.
    user = await userFromToken(c.env, h.slice(7));
  } else {
    const s = await getSettings(c.env);
    if (s.guestEnabled) {
      user = { id: 0, username: "guest", role: "guest", basePath: normalizePath(s.guestBasePath), perms: NO_PERMS };
    }
  }
  c.set("user", user);
  await next();
};

export function currentUser(c: Context<AppEnv>): User {
  const u = c.get("user");
  if (!u) throw unauthorized();
  return u;
}

export function requireAdmin(c: Context<AppEnv>): User {
  const u = currentUser(c);
  if (u.role !== "admin") throw forbidden("admin only");
  return u;
}

export function requirePerm(c: Context<AppEnv>, perm: keyof Perms): User {
  const u = currentUser(c);
  if (u.role !== "admin" && !u.perms[perm]) throw forbidden(`missing "${perm}" permission`);
  return u;
}

/** User-visible path → absolute real path, jailed to the user's base path. */
export function toReal(user: Pick<User, "basePath">, path: string | undefined): string {
  return joinPath(user.basePath, normalizePath(path ?? "/"));
}

/** Absolute real path → user-visible path. */
export function toUserPath(user: Pick<User, "basePath">, real: string): string {
  const base = normalizePath(user.basePath);
  if (base === "/") return real;
  if (real === base) return "/";
  return real.startsWith(base + "/") ? real.slice(base.length) : real;
}

// ---------------------------------------------------------------------------
// Signed download links: /d/<real path>?sign=<exp>.<mac>
// ---------------------------------------------------------------------------

export async function signedUrl(env: Env, real: string): Promise<string> {
  const { linkExpiry } = await getSettings(env);
  const exp = linkExpiry > 0 ? Math.floor(Date.now() / 1000) + linkExpiry : 0;
  const mac = await hmac(await getSecret(env), `dl:${real}:${exp}`);
  return `/d${encodePath(real)}?sign=${exp}.${mac}`;
}

export async function verifySign(env: Env, real: string, sign: string): Promise<boolean> {
  const [expStr, mac] = sign.split(".");
  const exp = Number(expStr);
  if (!mac || !Number.isFinite(exp)) return false;
  if (exp !== 0 && exp < Date.now() / 1000) return false;
  return safeEqual(await hmac(await getSecret(env), `dl:${real}:${exp}`), mac);
}
