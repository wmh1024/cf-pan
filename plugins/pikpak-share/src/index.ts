/**
 * PikPak share driver, ported from OpenList's `pikpak_share`. Read-only, no login:
 * requests carry a captcha token from /v1/shield/captcha/init (captcha_sign = chained MD5).
 */
import { DriverError, defineDriver, errorFromStatus, md5Hex, mimeFromName, sha1Hex, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootFolderId: string;
  shareId: string;
  sharePwd: string;
  platform: "android" | "web" | "pc";
  deviceId: string;
  useTransCodingAddress: boolean;
}

const API = "https://api-drive.mypikpak.net/drive/v1";

interface Platform {
  clientId: string;
  clientSecret: string;
  clientVersion: string;
  packageName: string;
  sdkVersion: string;
  algorithms: string[];
  userAgent?: string;
}

const PLATFORMS: Record<Config["platform"], Platform> = {
  android: {
    clientId: "YNxT9w7GMdWvEOKa",
    clientSecret: "dbw2OtmVEeuUvIptb1Coyg",
    clientVersion: "1.53.2",
    packageName: "com.pikcloud.pikpak",
    sdkVersion: "2.0.6.206003",
    algorithms: [
      "SOP04dGzk0TNO7t7t9ekDbAmx+eq0OI1ovEx",
      "nVBjhYiND4hZ2NCGyV5beamIr7k6ifAsAbl",
      "Ddjpt5B/Cit6EDq2a6cXgxY9lkEIOw4yC1GDF28KrA",
      "VVCogcmSNIVvgV6U+AochorydiSymi68YVNGiz",
      "u5ujk5sM62gpJOsB/1Gu/zsfgfZO",
      "dXYIiBOAHZgzSruaQ2Nhrqc2im",
      "z5jUTBSIpBN9g4qSJGlidNAutX6",
      "KJE2oveZ34du/g1tiimm",
    ],
  },
  web: {
    clientId: "YUMx5nI8ZU8Ap8pm",
    clientSecret: "dbw2OtmVEeuUvIptb1Coyg",
    clientVersion: "2.0.0",
    packageName: "mypikpak.com",
    sdkVersion: "8.0.3",
    algorithms: [
      "C9qPpZLN8ucRTaTiUMWYS9cQvWOE",
      "+r6CQVxjzJV6LCV",
      "F",
      "pFJRC",
      "9WXYIDGrwTCz2OiVlgZa90qpECPD6olt",
      "/750aCr4lm/Sly/c",
      "RB+DT/gZCrbV",
      "",
      "CyLsf7hdkIRxRm215hl",
      "7xHvLi2tOYP0Y92b",
      "ZGTXXxu8E/MIWaEDB+Sm/",
      "1UI3",
      "E7fP5Pfijd+7K+t6Tg/NhuLq0eEUVChpJSkrKxpO",
      "ihtqpG6FMt65+Xk+tWUH2",
      "NhXXU9rg4XXdzo7u5o",
    ],
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/117.0.0.0 Safari/537.36",
  },
  pc: {
    clientId: "YvtoWO6GNHiuCl7x",
    clientSecret: "1NIH5R1IEe2pAxZE3hv3uA",
    clientVersion: "undefined",
    packageName: "mypikpak.com",
    sdkVersion: "8.0.3",
    algorithms: [
      "KHBJ07an7ROXDoK7Db",
      "G6n399rSWkl7WcQmw5rpQInurc1DkLmLJqE",
      "JZD1A3M4x+jBFN62hkr7VDhkkZxb9g3rWqRZqFAAb",
      "fQnw/AmSlbbI91Ik15gpddGgyU7U",
      "/Dv9JdPYSj3sHiWjouR95NTQff",
      "yGx2zuTjbWENZqecNI+edrQgqmZKP",
      "ljrbSzdHLwbqcRn",
      "lSHAsqCkGDGxQqqwrVu",
      "TsWXI81fD1",
      "vk7hBjawK/rOSrSWajtbMk95nfgf3",
    ],
    userAgent:
      "MainWindow Mozilla/5.0 (Windows NT 10.0; WOW64) AppleWebKit/537.36 (KHTML, like Gecko) PikPak/2.6.11.4955 Chrome/100.0.4896.160 Electron/18.3.15 Safari/537.36",
  },
};

interface ShareFile {
  id: string;
  kind: string;
  name: string;
  modified_time?: string;
  size?: string;
  thumbnail_link?: string;
  web_content_link?: string;
  medias?: { link?: { url?: string } }[];
}

interface ShareResp {
  share_status?: string;
  share_status_text?: string;
  file_info?: ShareFile;
  files?: ShareFile[];
  next_page_token?: string;
  pass_code_token?: string;
}

const action = (method: string, url: string) => method + ":" + (/:\/\/[^/]+((\/[^/\s?#]+)*)/.exec(url)?.[1] ?? "");

export default defineDriver<Config>({
  manifest: {
    name: "pikpak-share",
    displayName: "PikPak 分享",
    version: "1.0.0",
    sdk: 1,
    description: "Browse a PikPak share link (read-only).",
    openlist: ["PikPakShare"],
    capabilities: { range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "" },
      { key: "shareId", label: "Share id", type: "string", required: true, help: "The id in https://mypikpak.com/s/<share id>" },
      { key: "sharePwd", label: "Share password", type: "password" },
      {
        key: "platform",
        label: "Platform",
        type: "select",
        required: true,
        default: "web",
        options: [
          { label: "android", value: "android" },
          { label: "web", value: "web" },
          { label: "pc", value: "pc" },
        ],
      },
      { key: "deviceId", label: "Device id", type: "string", default: "", help: "Generated and saved automatically when empty." },
      { key: "useTransCodingAddress", label: "Use transcoding address", type: "boolean", required: true, default: false },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const pf = PLATFORMS[c.platform] ?? PLATFORMS.web;
    let deviceId = "";
    let userAgent = pf.userAgent ?? "";

    const captchaToken = async () => (await ctx.state.get<string>("captcha_token")) ?? "";
    const passCodeToken = async () => (await ctx.state.get<string>("pass_code_token")) ?? "";

    async function request<T = any>(url: string, method: string, r: { query?: Record<string, string>; body?: unknown } = {}, retried = false): Promise<T> {
      const headers: Record<string, string> = {
        "user-agent": userAgent,
        "x-client-id": pf.clientId,
        "x-device-id": deviceId,
        "x-captcha-token": await captchaToken(),
      };
      let body: string | undefined;
      if (r.body !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(r.body);
      }
      const qs = r.query ? "?" + new URLSearchParams(r.query).toString() : "";
      const res = await ctx.fetch(url + qs, { method, headers, body });
      const text = await res.text();
      let data: any = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
        throw new DriverError("UPSTREAM", `invalid response: ${text.slice(0, 200)}`);
      }
      const code = Number(data?.error_code ?? 0) || 0;
      if (code === 9 && !retried && !url.includes("/v1/shield/captcha/")) {
        await refreshCaptcha(action(method, url));
        return request<T>(url, method, r, true);
      }
      if (code === 10) throw new DriverError("RATE_LIMITED", String(data.error_description ?? "too frequent"));
      if (code !== 0) {
        const error = String(data.error ?? "");
        throw new DriverError(code === 9 ? "UNAUTHORIZED" : error.includes("not_found") ? "NOT_FOUND" : "UPSTREAM", `error_code=${code} error=${error} ${data.error_description ?? ""}`.trim());
      }
      if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
      return data as T;
    }

    async function refreshCaptcha(act: string): Promise<void> {
      const timestamp = String(Date.now());
      let str = pf.clientId + pf.clientVersion + pf.packageName + deviceId + timestamp;
      for (const a of pf.algorithms) str = await md5Hex(str + a);
      const r = await request<{ captcha_token?: string; expires_in?: number }>("https://user.mypikpak.net/v1/shield/captcha/init", "POST", {
        body: {
          action: act,
          captcha_token: await captchaToken(),
          client_id: pf.clientId,
          device_id: deviceId,
          meta: { client_version: pf.clientVersion, package_name: pf.packageName, user_id: "", timestamp, captcha_sign: "1." + str },
          redirect_uri: "",
        },
      });
      await ctx.state.set("captcha_token", r.captcha_token ?? "", r.expires_in && r.expires_in > 60 ? r.expires_in : undefined);
    }

    async function getSharePassToken(): Promise<string> {
      const r = await request<ShareResp>(API + "/share", "GET", {
        query: { share_id: c.shareId, pass_code: c.sharePwd ?? "", thumbnail_size: "SIZE_LARGE", limit: "100" },
      });
      const token = r.pass_code_token ?? "";
      await ctx.state.set("pass_code_token", token);
      return token;
    }

    const toObj = (f: ShareFile): Obj => {
      const isDir = f.kind === "drive#folder";
      const t = f.modified_time ? Date.parse(f.modified_time) : NaN;
      return {
        id: f.id,
        name: f.name,
        size: Number(f.size) || 0,
        isDir,
        modified: Number.isNaN(t) ? undefined : t,
        mime: isDir ? undefined : mimeFromName(f.name),
        thumb: f.thumbnail_link || undefined,
      };
    };

    const driver: Driver = {
      async init() {
        if (!c.shareId) throw new DriverError("INVALID_CONFIG", "share id is required");
        deviceId = c.deviceId || (await md5Hex(c.shareId + (c.sharePwd ?? "") + new Date().toString()));
        if (deviceId !== c.deviceId) await ctx.saveConfig({ deviceId });
        if (c.platform === "android") {
          const sign = `div101.${deviceId}${await md5Hex(await sha1Hex(deviceId + pf.packageName + "1" + "appkey"))}`;
          const app = pf.packageName;
          userAgent =
            `ANDROID-${app}/${pf.clientVersion} protocolVersion/200 accesstype/ clientid/${pf.clientId} clientversion/${pf.clientVersion} action_type/ ` +
            `networktype/WIFI sessionid/ deviceid/${deviceId} providername/NONE devicesign/${sign} refresh_token/ sdkversion/${pf.sdkVersion} ` +
            `datetime/${Date.now()} usrno/ appname/android-${app} session_origin/ grant_type/ appid/ clientip/ devicename/Xiaomi_M2004j7ac ` +
            `osversion/13 platformversion/10 accessmode/ devicemodel/M2004J7AC `;
        }
        await refreshCaptcha(action("GET", API + "/share:batch_file_info"));
        if (c.sharePwd) await getSharePassToken();
      },

      async root() {
        return { id: c.rootFolderId ?? "", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        let pageToken = "";
        let retriedPass = false;
        for (;;) {
          const r = await request<ShareResp>(API + "/share/detail", "GET", {
            query: {
              parent_id: dir.id ?? "",
              share_id: c.shareId,
              thumbnail_size: "SIZE_LARGE",
              with_audit: "true",
              limit: "100",
              filters: `{"phase":{"eq":"PHASE_TYPE_COMPLETE"},"trashed":{"eq":false}}`,
              page_token: pageToken,
              pass_code_token: await passCodeToken(),
            },
          });
          if (r.share_status !== "OK") {
            if ((r.share_status === "PASS_CODE_EMPTY" || r.share_status === "PASS_CODE_ERROR") && !retriedPass) {
              retriedPass = true;
              await getSharePassToken();
              out.length = 0;
              pageToken = "";
              continue;
            }
            throw new DriverError(r.share_status?.startsWith("PASS_CODE") ? "FORBIDDEN" : "UPSTREAM", r.share_status_text || r.share_status || "share unavailable");
          }
          for (const f of r.files ?? []) out.push(toObj(f));
          pageToken = r.next_page_token ?? "";
          if (!pageToken) return out;
        }
      },

      async link(file) {
        const r = await request<ShareResp>(API + "/share/file_info", "GET", {
          query: { share_id: c.shareId, file_id: file.id ?? "", pass_code_token: await passCodeToken() },
        });
        const info = r.file_info;
        let url = info?.web_content_link ?? "";
        const medias = info?.medias ?? [];
        if (!url && medias.length > 0) url = (c.useTransCodingAddress && medias.length > 1 ? medias[1] : medias[0]).link?.url ?? "";
        if (!url) throw new DriverError("UPSTREAM", "no download link returned");
        return { url };
      },
    };
    return driver;
  },
});
