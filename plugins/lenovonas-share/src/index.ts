/**
 * Lenovo NAS (联想个人云) share-link driver. Read-only, path-based.
 * Port of OpenList `drivers/lenovonas_share`.
 */
import { DriverError, defineDriver, joinPath, mimeFromName, type Obj } from "@cf-pan/sdk";

interface Config {
  shareId: string;
  sharePwd: string;
  host: string;
  showRootFolder: boolean;
  rootFolderPath: string;
}

interface LFile {
  name: string;
  size: number;
  time?: number;
  chtime?: number;
  path: string;
  type: string;
}

const HEADERS = {
  origin: "https://siot-share.lenovo.com.cn",
  referer: "https://siot-share.lenovo.com.cn/",
  "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) openlist-client",
  platform: "web",
  "app-version": "3",
};

export default defineDriver<Config>({
  manifest: {
    name: "lenovonas-share",
    displayName: "联想个人云分享",
    version: "1.0.0",
    sdk: 1,
    description: "Lenovo NAS (联想个人云) share links. Read-only.",
    openlist: ["LenovoNasShare"],
    capabilities: { range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "shareId", label: "Share ID", type: "string", required: true, help: "The part after the last / in the shared link" },
      { key: "sharePwd", label: "Share password", type: "password", required: true, help: "The password of the shared link" },
      {
        key: "host",
        label: "Host",
        type: "url",
        required: true,
        default: "https://siot-share.lenovo.com.cn",
        help: "You can change it to your local area network",
      },
      { key: "showRootFolder", label: "Show root folder", type: "boolean", default: true },
      { key: "rootFolderPath", label: "Root folder path", type: "string", default: "", help: "Path inside the share to mount. Empty = share root." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const shareId = (c.shareId ?? "").replace(/\/+$/, "").split("/").pop() ?? "";
    if (!shareId) throw new DriverError("INVALID_CONFIG", "shareId is required");
    const host = (c.host || "https://siot-share.lenovo.com.cn").replace(/\/+$/, "");
    let root = c.rootFolderPath ? joinPath(c.rootFolderPath) : "/";
    const upstream = (o: Obj) => joinPath(root, o.path ?? "/");

    async function request(api: string, query: Record<string, string>): Promise<any> {
      const res = await ctx.fetch(`${host}/oneproxy/api/share/v1${api}?${new URLSearchParams(query)}`, { headers: HEADERS });
      const text = await res.text();
      let body: any;
      try {
        body = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `HTTP ${res.status}: invalid response`);
      }
      if (!body?.result) {
        const msg = String(body?.error?.msg ?? `HTTP ${res.status}`);
        if (res.status === 401 || res.status === 403) throw new DriverError("UNAUTHORIZED", msg);
        throw new DriverError("UPSTREAM", msg);
      }
      return body;
    }

    async function stoken(force = false): Promise<string> {
      if (!force) {
        const cached = await ctx.state.get<string>("stoken");
        if (cached) return cached;
      }
      const body = await request("/access", { code: shareId, password: c.sharePwd ?? "" });
      const token = String(body?.data?.stoken ?? "");
      if (!token) throw new DriverError("UNAUTHORIZED", "failed to get share token (wrong password?)");
      const ttl = Number(body?.data?.expires_in ?? 0) - 60;
      await ctx.state.set("stoken", token, ttl > 0 ? ttl : 60);
      return token;
    }

    /** Calls `fn` with the share token; on failure renews the token once and retries (all calls are idempotent GETs). */
    async function withToken<T>(fn: (st: string) => Promise<T>): Promise<T> {
      try {
        return await fn(await stoken());
      } catch (e) {
        if (e instanceof DriverError && e.code === "INVALID_CONFIG") throw e;
        return fn(await stoken(true));
      }
    }

    async function listPath(path: string): Promise<{ files: LFile[]; st: string }> {
      return withToken(async (st) => {
        const body = await request("/files", { code: shareId, num: "5000", stoken: st, path: "/" + path.replace(/^\/+|\/+$/g, "") });
        return { files: (body?.data?.list ?? []) as LFile[], st };
      });
    }

    return {
      async init() {
        await stoken(true);
        if (!c.showRootFolder && !c.rootFolderPath) {
          const { files } = await listPath("/");
          if (files[0]?.path) root = joinPath(files[0].path);
        }
      },

      async list(dir) {
        const { files, st } = await listPath(upstream(dir));
        return files.map((f): Obj => {
          const isDir = f.type === "dir";
          return {
            id: f.path,
            name: f.name,
            size: isDir ? 0 : f.size ?? 0,
            isDir,
            modified: f.chtime ? f.chtime * 1000 : undefined,
            created: f.time ? f.time * 1000 : undefined,
            mime: isDir ? undefined : mimeFromName(f.name),
            thumb: isDir
              ? undefined
              : `${host}/oneproxy/api/share/v1/file/thumb?code=${encodeURIComponent(shareId)}&stoken=${st}&path=${encodeURIComponent(f.path)}`,
          };
        });
      },

      async link(file) {
        const path = file.id || upstream(file);
        const body = await withToken((st) => request("/file/link", { code: shareId, stoken: st, path }));
        const dtoken = String(body?.data?.param?.dtoken ?? "");
        if (!dtoken) throw new DriverError("UPSTREAM", "no download token returned");
        return {
          url: `${host}/oneproxy/api/share/v1/file/download?code=${encodeURIComponent(shareId)}&dtoken=${encodeURIComponent(dtoken)}`,
          headers: { Referer: "https://siot-share.lenovo.com.cn" },
        };
      },
    };
  },
});
