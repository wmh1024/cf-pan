/**
 * 阿里云盘分享 (Aliyun Drive share link) driver. Id-based, read-only.
 * Port of OpenList's `AliyundriveShare`.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  refreshToken: string;
  shareId: string;
  sharePwd: string;
  rootFolderId: string;
  orderBy: string;
  orderDirection: string;
}

interface ShareFile {
  drive_id: string;
  file_id: string;
  name: string;
  type: string;
  size?: number;
  thumbnail?: string;
  created_at?: string;
  updated_at?: string;
}

const API = "https://api.alipan.com";
/** Lifts rate limit restrictions (OpenList CanaryHeaderValue). */
const CANARY = "client=web,app=share,version=v2.3.1";

/** Minimal per-isolate rate limiter: at most one call every `interval` ms. */
function limiter(perSecond: number) {
  const interval = 1000 / perSecond;
  let next = 0;
  return async () => {
    const now = Date.now();
    const at = Math.max(now, next);
    next = at + interval;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
  };
}

class ApiError extends Error {
  constructor(
    readonly code: string,
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export default defineDriver<Config>({
  manifest: {
    name: "aliyundrive-share",
    displayName: "阿里云盘分享",
    version: "1.0.0",
    sdk: 1,
    description: "Browse an Aliyun Drive (阿里云盘) share link.",
    openlist: ["AliyundriveShare"],
    capabilities: { range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "refreshToken",
        label: "Refresh token",
        type: "password",
        required: true,
        help: "Web refresh token: log in at www.alipan.com and copy `refresh_token` from localStorage `token`.",
      },
      { key: "shareId", label: "Share id", type: "string", required: true, help: "The id in `https://www.alipan.com/s/<share id>`." },
      { key: "sharePwd", label: "Share password", type: "password" },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "root" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "name",
        options: ["name", "size", "updated_at", "created_at"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "ASC",
        options: ["ASC", "DESC"].map((v) => ({ label: v, value: v })),
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    // Documented limits: list 4/s, link 1/s, other 15/s (OpenList uses slightly lower values).
    const waitList = limiter(3.9);
    const waitLink = limiter(0.9);
    const waitOther = limiter(14.9);
    let tokenInflight: Promise<string> | null = null;
    let shareInflight: Promise<string> | null = null;
    let driveId = "";

    async function post(url: string, body: unknown, headers: Record<string, string>): Promise<any> {
      const res = await ctx.fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let data: any = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
      }
      if (!res.ok) {
        if (data?.code) throw new ApiError(data.code, res.status, `${data.code}: ${data.message ?? ""}`);
        throw errorFromStatus(res.status, res.statusText);
      }
      return data;
    }

    const toDriverError = (e: unknown) => {
      if (!(e instanceof ApiError)) return e;
      if (e.code === "AccessTokenInvalid" || e.code === "ShareLinkTokenInvalid") return new DriverError("UNAUTHORIZED", e.message);
      if (e.code.startsWith("NotFound") || e.code.startsWith("ShareLink.Cancelled") || e.code.startsWith("ShareLink.Expired"))
        return new DriverError("NOT_FOUND", e.message);
      if (e.code.startsWith("SharePwd") || e.code.startsWith("ShareLink.Forbidden")) return new DriverError("FORBIDDEN", e.message);
      if (e.code === "TooManyRequests") return new DriverError("RATE_LIMITED", e.message);
      return errorFromStatus(e.status, e.message);
    };

    async function refreshAccessToken(): Promise<string> {
      await waitOther();
      let data: any;
      try {
        data = await post("https://auth.alipan.com/v2/account/token", { refresh_token: c.refreshToken, grant_type: "refresh_token" }, {});
      } catch (e) {
        throw e instanceof ApiError ? new DriverError("UNAUTHORIZED", `failed to refresh token: ${e.message}`) : e;
      }
      if (!data.access_token || !data.refresh_token) throw new DriverError("UNAUTHORIZED", "failed to refresh token: empty token");
      await ctx.state.set("access_token", data.access_token, Math.max(60, Math.min(data.expires_in ?? 7200, 7200) - 300));
      if (data.refresh_token !== c.refreshToken) await ctx.saveConfig({ refreshToken: data.refresh_token });
      return data.access_token;
    }

    async function fetchShareToken(): Promise<string> {
      await waitOther();
      const body: Record<string, string> = { share_id: c.shareId };
      if (c.sharePwd) body.share_pwd = c.sharePwd;
      let data: any;
      try {
        data = await post(`${API}/v2/share_link/get_share_token`, body, {});
      } catch (e) {
        throw toDriverError(e);
      }
      if (!data.share_token) throw new DriverError("UPSTREAM", "empty share token");
      await ctx.state.set("share_token", data.share_token, Math.max(60, (data.expires_in ?? 7200) - 300));
      return data.share_token;
    }

    async function accessToken(force = false) {
      if (!force) {
        const t = await ctx.state.get<string>("access_token");
        if (t) return t;
      }
      tokenInflight ??= refreshAccessToken().finally(() => (tokenInflight = null));
      return tokenInflight;
    }

    async function shareToken(force = false) {
      if (!force) {
        const t = await ctx.state.get<string>("share_token");
        if (t) return t;
      }
      shareInflight ??= fetchShareToken().finally(() => (shareInflight = null));
      return shareInflight;
    }

    /** Request with share token (+ access token when `auth`), refreshing whichever expired once. */
    async function request(url: string, body: unknown, wait: () => Promise<void>, auth: boolean): Promise<any> {
      let retried = false;
      for (;;) {
        const headers: Record<string, string> = { "x-canary": CANARY, "x-share-token": await shareToken() };
        if (auth) headers.authorization = "Bearer\t" + (await accessToken());
        await wait();
        try {
          return await post(url, body, headers);
        } catch (e) {
          if (!retried && e instanceof ApiError && (e.code === "AccessTokenInvalid" || e.code === "ShareLinkTokenInvalid")) {
            retried = true;
            // As in OpenList, listing (no auth header) only renews the share token.
            if (e.code === "AccessTokenInvalid" && auth) await accessToken(true);
            else await shareToken(true);
            continue;
          }
          throw toDriverError(e);
        }
      }
    }

    const toObj = (f: ShareFile): Obj => {
      const isDir = f.type === "folder";
      return {
        id: f.file_id,
        name: f.name,
        size: f.size ?? 0,
        isDir,
        modified: f.updated_at ? Date.parse(f.updated_at) : undefined,
        created: f.created_at ? Date.parse(f.created_at) : undefined,
        mime: isDir ? undefined : mimeFromName(f.name),
        thumb: f.thumbnail || undefined,
        extra: { driveId: f.drive_id },
      };
    };

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    async function listFiles(parent: string): Promise<ShareFile[]> {
      const out: ShareFile[] = [];
      let marker = "";
      do {
        const r = await request(
          `${API}/adrive/v3/file/list`,
          {
            image_thumbnail_process: "image/resize,w_160/format,jpeg",
            image_url_process: "image/resize,w_1920/format,jpeg",
            limit: 200,
            order_by: c.orderBy,
            order_direction: c.orderDirection,
            parent_file_id: parent,
            share_id: c.shareId,
            video_thumbnail_process: "video/snapshot,t_1000,f_jpg,ar_auto,w_300",
            marker,
          },
          waitList,
          false,
        );
        out.push(...((r.items ?? []) as ShareFile[]));
        marker = r.next_marker ?? "";
      } while (marker);
      if (out.length && !driveId) driveId = out[0].drive_id;
      return out;
    }

    const driver: Driver = {
      async init() {
        await accessToken();
        await shareToken();
      },

      async root() {
        return { id: c.rootFolderId || "root", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        return (await listFiles(id(dir))).map(toObj);
      },

      async link(file) {
        const r = await request(
          `${API}/v2/file/get_share_link_download_url`,
          {
            drive_id: (file.extra?.driveId as string | undefined) || driveId,
            file_id: id(file),
            // Only ten minutes lifetime
            expire_sec: 600,
            share_id: c.shareId,
          },
          waitLink,
          true,
        );
        if (!r.download_url) throw new DriverError("UPSTREAM", "no download url");
        return { url: r.download_url as string, headers: { Referer: "https://www.alipan.com/" }, expiresAt: Date.now() + 540_000 };
      },
    };
    return driver;
  },
});
