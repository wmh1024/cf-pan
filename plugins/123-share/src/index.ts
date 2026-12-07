/**
 * 123Pan share link (123云盘分享) driver. Id-based and read-only.
 */
import { DriverError, defineDriver, errorFromStatus, type Driver, type Obj } from "@cf-pan/sdk";
import { WEB_UA, fileOf, getApi, rateLimiter, resolveDownload, toObj, type WebFile } from "./web";

interface Config {
  shareKey: string;
  sharePwd: string;
  rootFolderId: string;
  accessToken: string;
}

const MAIN_API = "https://yun.123pan.com/b/api";
const FILE_LIST = MAIN_API + "/share/get";
const DOWNLOAD_INFO = MAIN_API + "/share/download/info";

export default defineDriver<Config>({
  manifest: {
    name: "123-share",
    displayName: "123云盘分享",
    version: "1.0.0",
    sdk: 1,
    description: "Browse a 123Pan share link.",
    openlist: ["123PanShare"],
    capabilities: { range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "shareKey", label: "Share key", type: "string", required: true, help: "The part after `/s/` in the share link." },
      { key: "sharePwd", label: "Share password", type: "password" },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
      { key: "accessToken", label: "Access token", type: "password", help: "Optional 123Pan web token, for shares that need a login." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const listLimit = rateLimiter(700);

    async function request<T = any>(url: string, method: "GET" | "POST", opts: { query?: Record<string, string>; body?: unknown } = {}): Promise<T> {
      const res = await ctx.fetch(getApi(url, opts.query), {
        method,
        headers: {
          origin: "https://yun.123pan.com",
          referer: "https://yun.123pan.com/",
          authorization: "Bearer " + (c.accessToken ?? ""),
          "user-agent": WEB_UA,
          platform: "web",
          "app-version": "3",
          ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      });
      const text = await res.text();
      let data: { code?: number; message?: string } & Record<string, unknown>;
      try {
        data = JSON.parse(text);
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300) || res.statusText);
      }
      const code = Number(data.code ?? 0);
      if (code !== 0) {
        const msg = data.message || `code ${code}`;
        if (code === 401) throw new DriverError("UNAUTHORIZED", msg);
        if (code === 429) throw new DriverError("RATE_LIMITED", msg);
        throw new DriverError("UPSTREAM", msg);
      }
      return data as T;
    }

    const driver: Driver = {
      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        for (let page = 1; ; page++) {
          await listLimit();
          const r = await request<{ data: { InfoList: WebFile[] | null; Next: string } }>(FILE_LIST, "GET", {
            query: {
              limit: "100",
              next: "0",
              orderBy: "file_id",
              orderDirection: "desc",
              parentFileId: dir.id ?? "0",
              Page: String(page),
              shareKey: c.shareKey,
              SharePwd: c.sharePwd ?? "",
            },
          });
          const list = r.data?.InfoList ?? [];
          for (const f of list) out.push(toObj(f));
          if (!list.length || r.data.Next === "-1") break;
        }
        return out;
      },

      async link(file) {
        const f = fileOf(file);
        const r = await request<{ data: { DownloadURL: string } }>(DOWNLOAD_INFO, "POST", {
          body: {
            shareKey: c.shareKey,
            SharePwd: c.sharePwd ?? "",
            etag: f.Etag,
            fileId: f.FileId,
            s3keyFlag: f.S3KeyFlag,
            size: f.Size,
          },
        });
        return resolveDownload(ctx.fetch, r.data?.DownloadURL ?? "");
      },
    };
    return driver;
  },
});
