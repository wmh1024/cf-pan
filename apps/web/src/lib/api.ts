import type {
  S3Bucket,
  S3Key,
  DriverManifest,
  FileItem,
  ListResult,
  Mount,
  MountInput,
  PublicInfo,
  Settings,
  Share,
  ShareView,
  User,
  UserInput,
} from "./types";
import { t } from "@/lib/i18n";

const TOKEN_KEY = "cf-pan-token";

export const tokenStore = {
  get: () => localStorage.getItem(TOKEN_KEY),
  set: (t: string) => localStorage.setItem(TOKEN_KEY, t),
  clear: () => localStorage.removeItem(TOKEN_KEY),
};

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

let unauthorizedHandler: (() => void) | null = null;
/** Registered by the auth provider: called when an authenticated request gets 401. */
export function onUnauthorized(fn: (() => void) | null) {
  unauthorizedHandler = fn;
}

export function authHeaders(): Record<string, string> {
  const t = tokenStore.get();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

interface RequestOptions {
  method?: string;
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Don't trigger the global 401 handler (login, public share pages…). */
  silent?: boolean;
}

export async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  let url = `/api${path}`;
  if (opts.query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(opts.query)) if (v !== undefined && v !== "") qs.set(k, String(v));
    const s = qs.toString();
    if (s) url += `?${s}`;
  }
  const headers: Record<string, string> = { ...authHeaders() };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";

  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError(0, "NETWORK", t("网络错误，请检查连接"));
  }
  return parseResponse<T>(res, opts.silent);
}

export async function parseResponse<T>(res: Response, silent = false): Promise<T> {
  const text = await res.text();
  let json: { data?: T; error?: { code: string; message: string } } | undefined;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  if (!res.ok || json?.error) {
    const err = json?.error ?? { code: `HTTP_${res.status}`, message: text.slice(0, 200) || res.statusText };
    if (res.status === 401 && !silent) unauthorizedHandler?.();
    throw new ApiError(res.status, err.code, err.message);
  }
  return json?.data as T;
}

type Empty = Record<string, never>;

export const api = {
  info: () => request<PublicInfo>("/public/info", { silent: true }),

  auth: {
    setup: (username: string, password: string) =>
      request<{ token: string; user: User }>("/auth/setup", { body: { username, password }, silent: true }),
    login: (username: string, password: string) =>
      request<{ token: string; user: User }>("/auth/login", { body: { username, password }, silent: true }),
    me: () => request<{ user: User }>("/auth/me", { silent: true }),
    changePassword: (oldPassword: string, newPassword: string) =>
      request<{ token: string }>("/auth/password", { body: { oldPassword, newPassword } }),
  },

  fs: {
    list: (path: string, refresh = false) =>
      request<ListResult>("/fs/list", { query: { path, refresh: refresh ? 1 : undefined } }),
    get: (path: string) => request<{ item: FileItem }>("/fs/get", { query: { path } }),
    mkdir: (path: string) => request<Empty>("/fs/mkdir", { body: { path } }),
    rename: (path: string, name: string) => request<Empty>("/fs/rename", { body: { path, name } }),
    move: (paths: string[], dst: string) => request<Empty>("/fs/move", { body: { paths, dst } }),
    copy: (paths: string[], dst: string) => request<Empty>("/fs/copy", { body: { paths, dst } }),
    remove: (paths: string[]) => request<Empty>("/fs/remove", { body: { paths } }),
    multipartInit: (path: string, size: number, mime: string) =>
      request<{ token: string; partSize: number }>("/fs/multipart/init", { body: { path, size, mime } }),
    multipartComplete: (token: string, parts: { partNumber: number; etag: string }[]) =>
      request<Empty>("/fs/multipart/complete", { body: { token, parts } }),
    multipartAbort: (token: string) => request<Empty>("/fs/multipart/abort", { body: { token } }),
  },

  shares: {
    list: () => request<Share[]>("/shares"),
    create: (path: string, password?: string, expiresIn?: number) =>
      request<Share>("/shares", { body: { path, password: password || undefined, expiresIn } }),
    remove: (id: string) => request<Empty>(`/shares/${encodeURIComponent(id)}`, { method: "DELETE" }),
    view: (id: string, path: string, password?: string) =>
      request<ShareView>(`/s/${encodeURIComponent(id)}`, { query: { path, password }, silent: true }),
  },

  s3keys: {
    list: () => request<{ enabled: boolean; buckets: S3Bucket[]; keys: S3Key[] }>("/s3keys"),
    create: (name: string) => request<S3Key & { secretKey: string }>("/s3keys", { body: { name } }),
    remove: (accessKey: string) => request<Empty>(`/s3keys/${encodeURIComponent(accessKey)}`, { method: "DELETE" }),
  },

  admin: {
    drivers: () => request<DriverManifest[]>("/admin/drivers"),
    mounts: () => request<Mount[]>("/admin/mounts"),
    createMount: (m: MountInput) => request<Mount>("/admin/mounts", { body: m }),
    updateMount: (id: string, m: MountInput) =>
      request<Mount>(`/admin/mounts/${encodeURIComponent(id)}`, { method: "PUT", body: m }),
    deleteMount: (id: string) => request<Empty>(`/admin/mounts/${encodeURIComponent(id)}`, { method: "DELETE" }),
    testMount: (id: string) =>
      request<{ ok: boolean; error?: string }>(`/admin/mounts/${encodeURIComponent(id)}/test`, { method: "POST" }),
    users: () => request<User[]>("/admin/users"),
    createUser: (u: UserInput) => request<User>("/admin/users", { body: u }),
    updateUser: (id: number, u: UserInput) => request<User>(`/admin/users/${id}`, { method: "PUT", body: u }),
    deleteUser: (id: number) => request<Empty>(`/admin/users/${id}`, { method: "DELETE" }),
    settings: () => request<Settings>("/admin/settings"),
    updateSettings: (s: Partial<Settings>) => request<Settings>("/admin/settings", { method: "PUT", body: s }),
  },
};

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}
