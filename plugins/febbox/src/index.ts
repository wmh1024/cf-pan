/**
 * FebBox driver (api.febbox.com OAuth API). Id-based, read/write except upload
 * (OpenList's FebBox driver has no upload either).
 *
 * Auth: client credentials from the FebBox developer page. The first token is obtained
 * with the client_credentials grant; afterwards the rotated refresh token is persisted.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootFolderId: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  sortRule: string;
  pageSize: number;
  userIp: string;
}

const API = "https://api.febbox.com/oauth";
const TOKEN_URL = "https://api.febbox.com/oauth/token";

interface FebFile {
  fid: number;
  file_size: number;
  file_name: string;
  file_create_time: number;
  file_update_time: number;
  is_dir: number;
  hash?: string;
  thumb?: string;
}

interface Token {
  accessToken: string;
  tokenType: string;
}

interface ApiBody {
  code?: number;
  msg?: string;
  server_name?: string;
  data?: unknown;
}

const SORT_RULES = ["size_asc", "size_desc", "name_asc", "name_desc", "update_asc", "update_desc", "ext_asc", "ext_desc"];

export default defineDriver<Config>({
  manifest: {
    name: "febbox",
    displayName: "FebBox",
    version: "1.0.0",
    sdk: 1,
    description: "FebBox through its OAuth API (no upload).",
    openlist: ["FebBox"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
      { key: "clientId", label: "Client ID", type: "string", required: true },
      { key: "clientSecret", label: "Client secret", type: "password", required: true },
      {
        key: "refreshToken",
        label: "Refresh token",
        type: "password",
        help: "Optional. Filled in automatically after the first login with the client credentials.",
      },
      {
        key: "sortRule",
        label: "Sort rule",
        type: "select",
        required: true,
        default: "name_asc",
        options: SORT_RULES.map((v) => ({ label: v, value: v })),
      },
      { key: "pageSize", label: "Page size", type: "number", required: true, default: 100, help: "list api per page size of FebBox driver" },
      { key: "userIp", label: "User IP", type: "string", help: "user ip address for download link which can speed up the download" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    let inflight: Promise<Token> | null = null;

    async function fetchToken(): Promise<Token> {
      const form = new URLSearchParams();
      if (c.refreshToken) {
        form.set("grant_type", "refresh_token");
        form.set("refresh_token", c.refreshToken);
      } else {
        form.set("grant_type", "client_credentials");
      }
      form.set("client_id", c.clientId);
      form.set("client_secret", c.clientSecret);
      const res = await ctx.fetch(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      });
      if (res.status !== 200) throw new DriverError("UNAUTHORIZED", `oauth2: cannot fetch token (HTTP ${res.status})`);
      const r = (await res.json().catch(() => ({}))) as {
        code?: number;
        msg?: string;
        data?: { access_token?: string; expires_in?: number; token_type?: string; refresh_token?: string };
      };
      if (r.code !== 1 || !r.data?.access_token) throw new DriverError("UNAUTHORIZED", `oauth2: server response error: ${r.msg ?? ""}`);
      const tok: Token = { accessToken: r.data.access_token, tokenType: r.data.token_type || "Bearer" };
      await ctx.state.set("token", tok, Math.max(60, (r.data.expires_in ?? 3600) - 120));
      if (r.data.refresh_token && r.data.refresh_token !== c.refreshToken) await ctx.saveConfig({ refreshToken: r.data.refresh_token });
      return tok;
    }

    async function token(force = false): Promise<Token> {
      if (!force) {
        const cached = await ctx.state.get<Token>("token");
        if (cached) return cached;
      }
      inflight ??= fetchToken().finally(() => (inflight = null));
      return inflight;
    }

    async function request<T extends ApiBody = ApiBody>(params: Record<string, string>): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const tok = await token(attempt > 0);
        const form = new FormData();
        for (const [k, v] of Object.entries(params)) form.append(k, v);
        const res = await ctx.fetch(API, { method: "POST", headers: { authorization: `${tok.tokenType} ${tok.accessToken}` }, body: form });
        const text = await res.text();
        let body: T;
        try {
          body = JSON.parse(text) as T;
        } catch {
          if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
          throw new DriverError("UPSTREAM", `invalid response: ${text.slice(0, 300)}`);
        }
        const code = body.code ?? 0;
        if (code === 0 || code === 1) {
          if (!res.ok) throw errorFromStatus(res.status, body.msg ?? text.slice(0, 300));
          return body;
        }
        // -10001 with server_name set = access token expired.
        if (code === -10001 && body.server_name) {
          if (attempt === 0) continue;
          throw new DriverError("UNAUTHORIZED", `${code}: ${body.msg ?? ""}`);
        }
        if (res.status === 429) throw new DriverError("RATE_LIMITED", `${code}: ${body.msg ?? ""}`);
        throw new DriverError("UPSTREAM", `${code}: ${body.msg ?? ""}`);
      }
    }

    const toObj = (f: FebFile): Obj => {
      const isDir = f.is_dir === 1;
      return {
        id: String(f.fid),
        name: f.file_name,
        size: f.file_size ?? 0,
        isDir,
        created: f.file_create_time ? f.file_create_time * 1000 : undefined,
        modified: f.file_update_time ? f.file_update_time * 1000 : undefined,
        mime: isDir ? undefined : mimeFromName(f.file_name),
        thumb: f.thumb || undefined,
        hash: f.hash ? { gcid: f.hash } : undefined,
      };
    };

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const driver: Driver = {
      async init() {
        await token();
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const pageSize = c.pageSize > 0 ? c.pageSize : 100;
        const out: Obj[] = [];
        for (let page = 1; ; page++) {
          const r = await request<ApiBody & { data?: { file_list?: FebFile[] } }>({
            module: "file_list",
            parent_id: id(dir),
            page: String(page),
            pagelimit: String(pageSize),
            order: c.sortRule || "name_asc",
          });
          const files = r.data?.file_list ?? [];
          for (const f of files) out.push(toObj(f));
          if (files.length < pageSize) break;
        }
        return out;
      },

      async link(file, args) {
        const r = await request<ApiBody & { data?: { download_url?: string }[] }>({
          module: "file_get_download_url",
          "fids[]": id(file),
          ip: c.userIp || args.ip || "",
        });
        const url = r.data?.[0]?.download_url;
        if (!url) throw new DriverError("UPSTREAM", `can not get download link, code:${r.code}, msg:${r.msg ?? ""}`);
        // Links are bound to the client IP, so no expiresAt: the host must not share them across clients.
        return { url };
      },

      async mkdir(parent, name) {
        await request({ module: "create_dir", parent_id: id(parent), name });
      },

      async move(obj, dst) {
        await request({ module: "file_move", "fids[]": id(obj), to: id(dst) });
      },

      async rename(obj, newName) {
        await request({ module: "file_rename", fid: id(obj), name: newName });
      },

      async copy(obj, dst) {
        await request({ module: "file_copy", "fids[]": id(obj), to: id(dst) });
      },

      async remove(obj) {
        await request({ module: "file_delete", "fids[]": id(obj) });
      },
    };
    return driver;
  },
});
