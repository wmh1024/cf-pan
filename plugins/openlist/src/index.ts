/**
 * OpenList / AList v3 bridge driver.
 *
 * Mounts a folder of a remote OpenList (or AList v3) instance through its HTTP API.
 * Because OpenList itself supports 80+ storages (115, 123pan, Quark, PikPak, Baidu,
 * Thunder, Lanzou, FTP, SFTP, SMB, local disks…), this driver is how cf-pan reaches
 * any storage that has no native cf-pan plugin yet — run OpenList anywhere (a VPS,
 * a NAS, a container) and mount it here.
 */
import { DriverError, defineDriver, encodePath, fileBody, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  url: string;
  username: string;
  password: string;
  token: string;
  rootPath: string;
  metaPassword: string;
}

interface OLObj {
  name: string;
  size: number;
  is_dir: boolean;
  modified?: string;
  created?: string;
  sign?: string;
  thumb?: string;
  raw_url?: string;
  hash_info?: Record<string, string> | null;
}

interface OLResp<T> {
  code: number;
  message: string;
  data: T;
}

export default defineDriver<Config>({
  manifest: {
    name: "openlist",
    displayName: "OpenList / AList v3",
    version: "1.0.0",
    sdk: 1,
    description:
      "Bridge to a remote OpenList or AList v3 server. Gives cf-pan access to every storage OpenList supports (115, 123pan, Quark, PikPak, Thunder, FTP, SFTP, SMB, local disks…).",
    openlist: ["OpenList", "AList V3"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "url", label: "Server URL", type: "url", required: true, placeholder: "https://openlist.example.com" },
      { key: "username", label: "Username", type: "string", help: "Leave username/password empty to use a token or guest access." },
      { key: "password", label: "Password", type: "password" },
      { key: "token", label: "Token", type: "password", help: "Admin token from OpenList settings. Used instead of username/password." },
      { key: "rootPath", label: "Root path", type: "string", default: "/", help: "Folder on the remote server to mount." },
      { key: "metaPassword", label: "Folder (meta) password", type: "password", help: "Password for protected folders, if any." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    if (!c.url) throw new DriverError("INVALID_CONFIG", "url is required");
    const server = c.url.replace(/\/+$/, "");
    const rootPath = "/" + (c.rootPath ?? "/").replace(/^\/+|\/+$/g, "");
    const remote = (path: string) => (rootPath === "/" ? "" : rootPath) + (path === "/" ? "" : path) || "/";
    const p = (o: Obj) => o.path ?? "/";

    async function token(force = false): Promise<string> {
      if (c.token) return c.token;
      if (!c.username) return ""; // guest
      if (!force) {
        const cached = await ctx.state.get<string>("token");
        if (cached) return cached;
      }
      const res = await raw<{ token: string }>("/api/auth/login", { username: c.username, password: c.password }, "");
      if (res.code !== 200) throw new DriverError("UNAUTHORIZED", `login failed: ${res.message}`);
      await ctx.state.set("token", res.data.token, 47 * 3600);
      return res.data.token;
    }

    async function raw<T>(endpoint: string, body: unknown, tk: string): Promise<OLResp<T>> {
      const res = await ctx.fetch(server + endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", ...(tk ? { authorization: tk } : {}) },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new DriverError("UPSTREAM", `HTTP ${res.status} from ${endpoint}`);
      return res.json();
    }

    async function api<T = unknown>(endpoint: string, body: unknown): Promise<T> {
      let res = await raw<T>(endpoint, body, await token());
      if (res.code === 401 && !c.token && c.username) res = await raw<T>(endpoint, body, await token(true));
      if (res.code !== 200) throw mapError(res.code, res.message);
      return res.data;
    }

    const toObj = (o: OLObj): Obj => ({
      name: o.name,
      size: o.size,
      isDir: o.is_dir,
      modified: o.modified ? Date.parse(o.modified) || undefined : undefined,
      created: o.created ? Date.parse(o.created) || undefined : undefined,
      mime: o.is_dir ? undefined : mimeFromName(o.name),
      thumb: o.thumb || undefined,
      hash: o.hash_info ?? undefined,
      extra: o.sign ? { sign: o.sign } : undefined,
    });

    const split = (path: string) => {
      const i = path.lastIndexOf("/");
      return { dir: path.slice(0, i) || "/", name: path.slice(i + 1) };
    };

    const driver: Driver = {
      async init() {
        await token();
      },

      async list(dir) {
        const data = await api<{ content: OLObj[] | null }>("/api/fs/list", {
          path: remote(p(dir)),
          password: c.metaPassword ?? "",
          page: 1,
          per_page: 0,
          refresh: false,
        });
        return (data.content ?? []).map(toObj);
      },

      async get(path) {
        try {
          const o = await api<OLObj>("/api/fs/get", { path: remote(path), password: c.metaPassword ?? "" });
          return { ...toObj(o), name: path === "/" ? "" : o.name };
        } catch (err) {
          if (err instanceof DriverError && err.code === "NOT_FOUND") return null;
          throw err;
        }
      },

      async link(file) {
        // Use OpenList's own /d endpoint: it 302s or proxies as configured on that server,
        // and takes care of upstream-specific headers (UA, referer, cookies).
        let sign = file.extra?.sign as string | undefined;
        if (sign === undefined) {
          const o = await api<OLObj>("/api/fs/get", { path: remote(p(file)), password: c.metaPassword ?? "" });
          sign = o.sign;
        }
        const qs = sign ? `?sign=${encodeURIComponent(sign)}` : "";
        return { url: `${server}/d${encodePath(remote(p(file)))}${qs}` };
      },

      async mkdir(parent, name) {
        await api("/api/fs/mkdir", { path: remote(joinRel(p(parent), name)) });
      },

      async rename(obj, newName) {
        await api("/api/fs/rename", { path: remote(p(obj)), name: newName });
      },

      async move(obj, dst) {
        const s = split(p(obj));
        await api("/api/fs/move", { src_dir: remote(s.dir), dst_dir: remote(p(dst)), names: [s.name] });
      },

      async copy(obj, dst) {
        const s = split(p(obj));
        await api("/api/fs/copy", { src_dir: remote(s.dir), dst_dir: remote(p(dst)), names: [s.name] });
      },

      async remove(obj) {
        const s = split(p(obj));
        await api("/api/fs/remove", { dir: remote(s.dir), names: [s.name] });
      },

      async put(dir, file) {
        const { body } = await fileBody(file);
        const send = async (tk: string) =>
          ctx.fetch(`${server}/api/fs/put`, {
            method: "PUT",
            headers: {
              ...(tk ? { authorization: tk } : {}),
              "file-path": encodeURIComponent(remote(joinRel(p(dir), file.name))),
              "content-type": file.mime || mimeFromName(file.name),
              "as-task": "false",
              ...(c.metaPassword ? { password: c.metaPassword } : {}),
            },
            body,
          });
        // The body stream can only be sent once, so no 401 retry here; refresh the token first instead.
        const res = await send(await token());
        if (!res.ok) throw new DriverError("UPSTREAM", `upload failed: HTTP ${res.status}`);
        const json = (await res.json()) as OLResp<unknown>;
        if (json.code === 401 && !c.token && c.username) await ctx.state.delete("token");
        if (json.code !== 200) throw mapError(json.code, json.message);
      },
    };
    return driver;
  },
});

function mapError(code: number, message: string): DriverError {
  if (code === 401) return new DriverError("UNAUTHORIZED", message);
  if (code === 403) return new DriverError("FORBIDDEN", message);
  if (code === 404 || /not found/i.test(message)) return new DriverError("NOT_FOUND", message);
  if (/exist/i.test(message)) return new DriverError("ALREADY_EXISTS", message);
  if (/not (support|implement)/i.test(message)) return new DriverError("NOT_SUPPORTED", message);
  return new DriverError("UPSTREAM", `${code}: ${message}`);
}

function joinRel(dir: string, name: string) {
  return (dir === "/" ? "" : dir) + "/" + name;
}
