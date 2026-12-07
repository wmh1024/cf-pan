/**
 * Yandex Disk driver (REST API `cloud-api.yandex.net/v1/disk`). Path-based; `rootPath` is
 * prepended to every path. Tokens are refreshed either through the OpenList online renew API
 * or with your own OAuth app (client id/secret).
 */
import { DriverError, defineDriver, errorFromStatus, fileBody, mimeFromName, normalizePath, oauthTokenManager, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  refreshToken: string;
  orderBy: "name" | "path" | "created" | "modified" | "size";
  orderDirection: "asc" | "desc";
  rootPath: string;
  useOnlineApi: boolean;
  apiUrlAddress: string;
  clientId: string;
  clientSecret: string;
}

const API = "https://cloud-api.yandex.net/v1/disk/resources";
const PAGE = 100;

interface YFile {
  name: string;
  size?: number;
  modified?: string;
  created?: string;
  type: "dir" | "file";
  mime_type?: string;
  md5?: string;
  sha256?: string;
}

interface FilesResp extends YFile {
  _embedded?: { items: YFile[]; total: number; limit: number; offset: number };
}

export default defineDriver<Config>({
  manifest: {
    name: "yandex-disk",
    displayName: "Yandex Disk",
    version: "1.0.0",
    sdk: 1,
    description: "Yandex Disk via the official REST API.",
    openlist: ["YandexDisk"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "refreshToken", label: "Refresh token", type: "password", required: true },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "name",
        options: ["name", "path", "created", "modified", "size"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "asc",
        options: ["asc", "desc"].map((v) => ({ label: v, value: v })),
      },
      { key: "rootPath", label: "Root path", type: "string", default: "/" },
      { key: "useOnlineApi", label: "Use online API", type: "boolean", default: true, help: "Refresh through the OpenList renew API (tokens from the OpenList token page). Disable to use your own app credentials." },
      { key: "apiUrlAddress", label: "Online API address", type: "url", default: "https://api.oplist.org/yandexui/renewapi" },
      { key: "clientId", label: "Client ID", type: "string" },
      { key: "clientSecret", label: "Client secret", type: "password" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const root = normalizePath(c.rootPath || "/");
    const full = (path: string) => normalizePath(root + "/" + path);
    const p = (o: Obj) => o.path ?? "/";

    const tokens = oauthTokenManager(ctx, {
      async refresh(rt) {
        if (c.useOnlineApi && c.apiUrlAddress) {
          const u = new URL(c.apiUrlAddress);
          u.searchParams.set("refresh_ui", rt);
          u.searchParams.set("server_use", "true");
          u.searchParams.set("driver_txt", "yandexui_go");
          const res = await ctx.fetch(u.toString());
          const text = await res.text();
          let j: { refresh_token?: string; access_token?: string; text?: string } = {};
          try {
            j = JSON.parse(text);
          } catch {
            throw errorFromStatus(res.ok ? 502 : res.status, "failed to refresh token: invalid response");
          }
          if (!j.refresh_token || !j.access_token) {
            throw new DriverError(
              "UNAUTHORIZED",
              j.text ? `failed to refresh token: ${j.text}` : "empty token returned from official API, a wrong refresh token may have been used",
            );
          }
          return { accessToken: j.access_token, refreshToken: j.refresh_token };
        }
        if (!c.clientId || !c.clientSecret) throw new DriverError("INVALID_CONFIG", "empty ClientID or ClientSecret");
        const res = await ctx.fetch("https://oauth.yandex.com/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: rt, client_id: c.clientId, client_secret: c.clientSecret }),
        });
        const j = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
        if (j.error || !j.access_token) throw new DriverError("UNAUTHORIZED", `${j.error ?? `HTTP ${res.status}`} : ${j.error_description ?? ""}`);
        return { accessToken: j.access_token, refreshToken: j.refresh_token, expiresIn: j.expires_in };
      },
    });

    async function request<T = unknown>(pathname: string, method: string, query: Record<string, string>): Promise<T> {
      const u = new URL(API + pathname);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      for (let attempt = 0; ; attempt++) {
        const res = await ctx.fetch(u.toString(), {
          method,
          headers: { Authorization: `OAuth ${await tokens.token(attempt > 0)}`, Accept: "application/json" },
        });
        const text = await res.text();
        let body: any;
        try {
          body = text ? JSON.parse(text) : undefined;
        } catch {
          body = undefined;
        }
        if (res.ok && !body?.error) return body as T;
        if ((body?.error === "UnauthorizedError" || res.status === 401) && attempt === 0) continue;
        const msg = body?.description || body?.message || text.slice(0, 300) || res.statusText;
        if (body?.error === "UnauthorizedError") throw new DriverError("UNAUTHORIZED", msg);
        if (body?.error === "DiskPathPointsToExistentDirectoryError" || body?.error === "DiskResourceAlreadyExistsError") {
          throw new DriverError("ALREADY_EXISTS", msg);
        }
        if (body?.error === "DiskNotFoundError") throw new DriverError("NOT_FOUND", msg);
        throw errorFromStatus(res.ok ? 502 : res.status, msg);
      }
    }

    const toObj = (f: YFile): Obj => ({
      name: f.name,
      size: f.type === "dir" ? 0 : (f.size ?? 0),
      isDir: f.type === "dir",
      modified: f.modified ? Date.parse(f.modified) : undefined,
      created: f.created ? Date.parse(f.created) : undefined,
      mime: f.type === "dir" ? undefined : (f.mime_type ?? mimeFromName(f.name)),
      hash: f.md5 ? { md5: f.md5, ...(f.sha256 ? { sha256: f.sha256 } : {}) } : undefined,
    });

    const moveOrCopy = (op: "/move" | "/copy", from: string, to: string) =>
      request(op, "POST", { from: full(from), path: full(to), overwrite: "true" });

    const driver: Driver = {
      async init() {
        await tokens.token();
      },

      async list(dir) {
        const out: Obj[] = [];
        for (let offset = 0; ; offset += PAGE) {
          const query: Record<string, string> = { path: full(p(dir)), limit: String(PAGE), offset: String(offset) };
          if (c.orderBy) query.sort = (c.orderDirection === "desc" ? "-" : "") + c.orderBy;
          const r = await request<FilesResp>("", "GET", query);
          const items = r._embedded?.items ?? [];
          out.push(...items.map(toObj));
          if (!items.length || (r._embedded?.total ?? 0) <= offset + PAGE) break;
        }
        return out;
      },

      async get(path) {
        try {
          const f = await request<FilesResp>("", "GET", { path: full(path), limit: "0", fields: "name,size,modified,created,type,mime_type,md5,sha256" });
          const o = toObj(f);
          if (normalizePath(path) === "/") o.name = "";
          return o;
        } catch (e) {
          if (e instanceof DriverError && e.code === "NOT_FOUND") return null;
          throw e;
        }
      },

      async link(file) {
        const r = await request<{ href: string }>("/download", "GET", { path: full(p(file)) });
        if (!r?.href) throw new DriverError("UPSTREAM", "no download href returned");
        return { url: r.href };
      },

      async mkdir(parent, name) {
        await request("", "PUT", { path: full(`${p(parent)}/${name}`) });
      },

      async rename(obj, newName) {
        const parent = p(obj).slice(0, p(obj).lastIndexOf("/"));
        await moveOrCopy("/move", p(obj), `${parent}/${newName}`);
      },

      async move(obj, dst) {
        await moveOrCopy("/move", p(obj), `${p(dst)}/${obj.name}`);
      },

      async copy(obj, dst) {
        await moveOrCopy("/copy", p(obj), `${p(dst)}/${obj.name}`);
      },

      async remove(obj) {
        await request("", "DELETE", { path: full(p(obj)) });
      },

      async put(dir, file) {
        const r = await request<{ href: string; method: string }>("/upload", "GET", { path: full(`${p(dir)}/${file.name}`), overwrite: "true" });
        const { body } = await fileBody(file);
        const res = await ctx.fetch(r.href, {
          method: r.method || "PUT",
          headers: { "content-type": "application/octet-stream" },
          body,
        });
        if (!res.ok) throw errorFromStatus(res.status, `upload failed: ${(await res.text()).slice(0, 300)}`);
        await res.body?.cancel();
      },
    };
    return driver;
  },
});
