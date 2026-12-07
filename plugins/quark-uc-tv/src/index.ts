/**
 * 夸克网盘 TV / UC网盘 TV driver. Id-based, read-only.
 * Port of OpenList's `quark_uc_tv` package, which registers the same code as two drivers
 * ("QuarkTV" and "UCTV"); here the `site` option selects between them.
 *
 * Login: on first init (no refresh token) a QR code is requested and returned in the error message;
 * after scanning it with the app, the next init exchanges the saved query token for a refresh token.
 */
import { DriverError, defineDriver, errorFromStatus, md5Hex, mimeFromName, sha256Hex, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  site: "quark" | "uc";
  rootFolderId: string;
  orderBy: string;
  orderDirection: string;
  refreshToken: string;
  deviceId: string;
  queryToken: string;
  linkMethod: "download" | "streaming";
}

interface SiteConf {
  api: string;
  clientId: string;
  signKey: string;
  appVer: string;
  channel: string;
  codeApi: string;
}

const SITES: Record<Config["site"], SiteConf> = {
  quark: {
    api: "https://open-api-drive.quark.cn",
    clientId: "d3194e61504e493eb6222857bccfed94",
    signKey: "kw2dvtd7p4t3pjl2d9ed9yc8yej8kw2d",
    appVer: "1.8.2.2",
    channel: "GENERAL",
    codeApi: "http://api.extscreen.com/quarkdrive",
  },
  uc: {
    api: "https://open-api-drive.uc.cn",
    clientId: "5acf882d27b74502b7040b0c65519aa7",
    signKey: "l3srvtd7p42l0d0x1u8d7yc8ye9kki4d",
    appVer: "1.7.2.2",
    channel: "UCTVOFFICIALWEB",
    codeApi: "http://api.extscreen.com/ucdrive",
  },
};

const UA =
  "Mozilla/5.0 (Linux; U; Android 13; zh-cn; M2004J7AC Build/UKQ1.231108.001) AppleWebKit/533.1 (KHTML, like Gecko) Mobile Safari/533.1";
const DEVICE = {
  device_brand: "Xiaomi",
  platform: "tv",
  device_name: "M2004J7AC",
  device_model: "M2004J7AC",
  build_device: "M2004J7AC",
  build_product: "M2004J7AC",
  device_gpu: "Adreno (TM) 550",
  activity_rect: "{}",
};

interface TvFile {
  fid: string;
  category: number;
  filename: string;
  size: number;
  isdir: number;
  created_at: number;
  updated_at: number;
  thumbnail_url?: string;
}

export default defineDriver<Config>({
  manifest: {
    name: "quark-uc-tv",
    displayName: "夸克网盘 TV / UC网盘 TV",
    version: "1.0.0",
    sdk: 1,
    description: "Quark Drive or UC Drive through the TV app API (QR code login).",
    openlist: ["QuarkTV", "UCTV"],
    capabilities: { range: true },
    defaultDownloadMode: "redirect",
    config: [
      {
        key: "site",
        label: "Site",
        type: "select",
        required: true,
        default: "quark",
        options: [
          { label: "夸克网盘 TV (QuarkTV)", value: "quark" },
          { label: "UC网盘 TV (UCTV)", value: "uc" },
        ],
      },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "updated_at",
        options: ["file_name", "updated_at"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "desc",
        options: ["asc", "desc"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "refreshToken",
        label: "Refresh token",
        type: "password",
        default: "",
        help: "Leave empty to log in by QR code: saving the mount shows a QR code (data URL) in the error; scan it with the Quark/UC app, then reload.",
      },
      { key: "deviceId", label: "Device id", type: "string", default: "", help: "Generated automatically; it is part of the login." },
      { key: "queryToken", label: "Query token", type: "string", secret: false, default: "", help: "don't edit (QR login state; clear it to get a new QR code)" },
      {
        key: "linkMethod",
        label: "Video link method",
        type: "select",
        required: true,
        default: "download",
        options: [
          { label: "download (source file)", value: "download" },
          { label: "streaming (transcoded)", value: "streaming" },
        ],
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const site = SITES[c.site] ?? SITES.quark;
    let refreshInflight: Promise<string> | null = null;

    async function sign(method: string, path: string) {
      const tm = String(Date.now());
      return {
        tm,
        token: await sha256Hex(`${method}&${path}&${tm}&${site.signKey}`),
        reqId: await md5Hex(c.deviceId + tm),
      };
    }

    /** Exchange an auth code (login) or refresh token for tokens; persists the refresh token. */
    async function tokenByTV(value: string, isRefresh: boolean): Promise<string> {
      const s = await sign("POST", "/token");
      const body: Record<string, string> = { req_id: s.reqId, app_ver: site.appVer, device_id: c.deviceId, ...DEVICE, channel: site.channel };
      body[isRefresh ? "refresh_token" : "code"] = value;
      const res = await ctx.fetch(site.codeApi + "/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const r = (await res.json().catch(() => ({}))) as {
        code?: number;
        message?: string;
        data?: { access_token?: string; refresh_token?: string; expires_in?: number };
      };
      if (r.code !== 200) throw new DriverError("UNAUTHORIZED", `token request failed: ${r.message ?? `HTTP ${res.status}`}`);
      if (!r.data?.refresh_token || !r.data.access_token) throw new DriverError("UNAUTHORIZED", "refresh token is empty");
      if (r.data.refresh_token !== c.refreshToken) await ctx.saveConfig({ refreshToken: r.data.refresh_token });
      await ctx.state.set("access_token", r.data.access_token, Math.max(60, (r.data.expires_in ?? 3600) - 120));
      return r.data.access_token;
    }

    async function accessToken(force = false): Promise<string> {
      if (!force) {
        const t = await ctx.state.get<string>("access_token");
        if (t) return t;
      }
      refreshInflight ??= tokenByTV(c.refreshToken, true).finally(() => (refreshInflight = null));
      return refreshInflight;
    }

    async function request<T = any>(path: string, query: Record<string, string>, auth = true): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const s = await sign("GET", path);
        const u = new URL(site.api + path);
        const params: Record<string, string> = {
          req_id: s.reqId,
          access_token: auth ? await accessToken() : "",
          app_ver: site.appVer,
          device_id: c.deviceId,
          ...DEVICE,
          channel: site.channel,
          ...query,
        };
        for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
        const res = await ctx.fetch(u.toString(), {
          headers: {
            accept: "application/json, text/plain, */*",
            "user-agent": UA,
            "x-pan-tm": s.tm,
            "x-pan-token": s.token,
            "x-pan-client-id": site.clientId,
          },
        });
        const text = await res.text();
        let data: any = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 200) || res.statusText);
        }
        const status = Number(data?.status ?? 0);
        const errno = Number(data?.errno ?? 0);
        const info: string = data?.error_info ?? "";
        const lower = info.trim().toLowerCase();
        const tokenInvalid =
          (status === -1 && (errno === 10001 || errno === 11001)) ||
          (lower !== "" && (lower.includes("access token") || lower.includes("access_token") || lower.includes("token无效") || lower.includes("token 无效")));
        if (tokenInvalid && auth) {
          if (attempt > 0) throw new DriverError("UNAUTHORIZED", info || "access token invalid");
          await accessToken(true);
          continue;
        }
        if (!res.ok || status >= 400 || errno !== 0) {
          throw errorFromStatus(status >= 400 ? status : res.status >= 400 ? res.status : 502, info || `errno ${errno}`);
        }
        return data as T;
      }
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const toObj = (f: TvFile): Obj => {
      const isDir = f.isdir === 1;
      return {
        id: f.fid,
        name: f.filename,
        size: f.size ?? 0,
        isDir,
        modified: f.updated_at || undefined,
        created: f.created_at || undefined,
        mime: isDir ? undefined : mimeFromName(f.filename),
        thumb: f.thumbnail_url || undefined,
        extra: { category: f.category },
      };
    };

    const driver: Driver = {
      async init() {
        if (!c.deviceId) await ctx.saveConfig({ deviceId: await md5Hex(new Date().toString() + Math.random()) });
        if (!c.refreshToken) {
          if (!c.queryToken) {
            const r = await request<{ qr_data?: string; query_token?: string }>(
              "/oauth/authorize",
              { auth_type: "code", client_id: site.clientId, scope: "netdisk", qrcode: "1", qr_width: "460", qr_height: "460" },
              false,
            );
            if (r.query_token) await ctx.saveConfig({ queryToken: r.query_token });
            throw new DriverError(
              "UNAUTHORIZED",
              `need verify: scan this QR code with the ${c.site === "uc" ? "UC" : "Quark"} app (open the data URL in a browser), then reload: data:image/jpeg;base64,${r.qr_data ?? ""}`,
            );
          }
          const r = await request<{ code?: string }>("/oauth/code", { client_id: site.clientId, scope: "netdisk", query_token: c.queryToken }, false);
          if (!r.code) throw new DriverError("UNAUTHORIZED", "QR code not confirmed yet (clear the query token to get a new QR code)");
          await tokenByTV(r.code, false);
        }
        await request("/user", { method: "user_info" });
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        const seen = new Set<string>();
        const pageSize = 100;
        for (let pageIndex = 0; ; pageIndex++) {
          const r = await request<{ data: { total_count: number; files?: TvFile[] } }>("/file", {
            method: "list",
            parent_fid: id(dir),
            order_by: c.orderBy === "file_name" ? "1" : "3",
            desc: c.orderDirection === "asc" ? "0" : "1",
            category: "",
            source: "",
            ex_source: "",
            list_all: "0",
            page_size: String(pageSize),
            page_index: String(pageIndex),
          });
          for (const f of r.data?.files ?? []) {
            if (seen.has(f.fid)) continue;
            seen.add(f.fid);
            out.push(toObj(f));
          }
          if (pageIndex * pageSize >= (r.data?.total_count ?? 0)) break;
        }
        return out;
      },

      async link(file) {
        const common = { group_by: "source", fid: id(file), resolution: "low,normal,high,super,2k,4k", support: "dolby_vision" };
        if (c.linkMethod === "streaming" && file.extra?.category === 1 && file.size > 0) {
          const r = await request<{ data: { video_info?: { url?: string }[] } }>("/file", { method: "streaming", ...common });
          const url = r.data?.video_info?.find((v) => v.url)?.url;
          if (!url) throw new DriverError("NOT_FOUND", "no link found");
          return { url, expiresAt: Date.now() + 10 * 60_000 };
        }
        const r = await request<{ data: { download_url?: string } }>("/file", { method: "download", ...common });
        if (!r.data?.download_url) throw new DriverError("UPSTREAM", "no download url");
        return { url: r.data.download_url, expiresAt: Date.now() + 10 * 60_000 };
      },
    };
    return driver;
  },
});
