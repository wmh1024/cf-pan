/**
 * OpenList share-link driver: mounts a share (`/@s/<sid>`) published by a remote
 * OpenList server. Read-only. Port of OpenList `drivers/openlist_share`.
 */
import { DriverError, defineDriver, encodePath, errorFromStatus, joinPath, mimeFromName, type Obj } from "@cf-pan/sdk";

interface Config {
  url: string;
  sid: string;
  pwd: string;
  rootFolderPath: string;
}

interface ObjResp {
  name: string;
  size: number;
  is_dir: boolean;
  modified?: string;
  created?: string;
  thumb?: string;
  hashinfo?: string;
}

/** Go zero time ("0001-01-01T00:00:00Z") and unparsable values → undefined. */
function time(s?: string): number | undefined {
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isFinite(t) && t > 0 ? t : undefined;
}

function hashes(s?: string): Record<string, string> | undefined {
  if (!s) return undefined;
  try {
    const m = JSON.parse(s) as Record<string, string> | null;
    if (!m) return undefined;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(m)) if (typeof v === "string" && v) out[k] = v;
    return Object.keys(out).length ? out : undefined;
  } catch {
    return undefined;
  }
}

export default defineDriver<Config>({
  manifest: {
    name: "openlist-share",
    displayName: "OpenList Share",
    version: "1.0.0",
    sdk: 1,
    description: "Mount a share link (/@s/<id>) published by a remote OpenList server. Read-only.",
    openlist: ["OpenListShare"],
    capabilities: { range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "url", label: "Server URL", type: "url", required: true, placeholder: "https://openlist.example.com" },
      { key: "sid", label: "Share ID", type: "string", required: true, help: "The `<id>` part of `https://host/@s/<id>`." },
      {
        key: "pwd",
        label: "Share password",
        type: "password",
        help: "Sent as `?pwd=` on download links; in redirect mode it is visible to the browser. Use proxy mode to hide it.",
      },
      { key: "rootFolderPath", label: "Root folder path", type: "string", default: "/", help: "Folder inside the share to mount." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const address = (c.url ?? "").replace(/\/+$/, "");
    if (!address) throw new DriverError("INVALID_CONFIG", "url is required");
    if (!c.sid) throw new DriverError("INVALID_CONFIG", "sid is required");
    const root = joinPath(c.rootFolderPath || "/");
    /** Mount-relative path → path inside the share. */
    const sharePath = (o: Obj) => joinPath(root, o.path ?? "/");

    async function request<T>(api: string, method: "GET" | "POST", body?: unknown): Promise<T> {
      const res = await ctx.fetch(`${address}/api${api}`, {
        method,
        headers: body === undefined ? { accept: "application/json" } : { accept: "application/json", "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      if (res.status >= 400) throw errorFromStatus(res.status, `request failed, status: ${res.status}`);
      let data: { code?: number; message?: string; data?: T };
      try {
        data = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `invalid response from ${api}`);
      }
      if (data.code !== 200) {
        const msg = `request failed, code: ${data.code}, message: ${data.message ?? ""}`;
        // OpenList returns the HTTP-like status in `code` (401 wrong/missing password, 403, 404, …).
        if (data.code && data.code >= 400 && data.code < 600) throw errorFromStatus(data.code, msg);
        throw new DriverError("UPSTREAM", msg);
      }
      return data.data as T;
    }

    return {
      async init() {
        await request("/public/settings", "GET");
      },

      async list(dir) {
        const data = await request<{ content: ObjResp[] | null }>("/fs/list", "POST", {
          page: 1,
          per_page: 0,
          path: joinPath(`/@s/${c.sid}`, sharePath(dir)),
          password: c.pwd ?? "",
          refresh: false,
        });
        return (data.content ?? []).map(
          (f): Obj => ({
            name: f.name,
            size: f.size ?? 0,
            isDir: f.is_dir,
            modified: time(f.modified),
            created: time(f.created),
            mime: f.is_dir ? undefined : mimeFromName(f.name),
            thumb: f.thumb || undefined,
            hash: hashes(f.hashinfo),
          }),
        );
      },

      async link(file) {
        const path = joinPath(c.sid, sharePath(file));
        return { url: `${address}/sd${encodePath(path)}?pwd=${encodeURIComponent(c.pwd ?? "")}` };
      },
    };
  },
});
