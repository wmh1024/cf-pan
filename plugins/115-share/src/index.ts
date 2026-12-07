/**
 * 115 share link (115分享) driver. Id-based and read-only. Needs a logged-in 115 account
 * (cookie or a scanned QR code token) in addition to the share code.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  cookie: string;
  qrcodeToken: string;
  qrcodeSource: string;
  pageSize: number;
  limitRate: number;
  shareCode: string;
  receiveCode: string;
  rootFolderId: string;
}

const UA_NT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const API_SHARE_SNAP = "https://115cdn.com/webapi/share/snap";
const API_SHARE_DOWNURL = "https://115cdn.com/webapi/share/downurl";
const API_LOGIN_CHECK = "https://passportapi.115.com/app/1.0/web/1.0/check/sso";
const API_QRCODE_LOGIN = "https://passportapi.115.com/app/1.0/%s/1.0/login/qrcode";

const NOT_LOGIN = new Set([99, 990001, 40101032, 40101035, 40101037]);
const NOT_FOUND = new Set([70005, 231011, 50003, 50015, 4100009, 4100026]);

/** Map a 115 error code (115driver errMap) to a DriverError. */
function apiError(code: number, body: string): DriverError {
  const msg = `${code ? `code ${code}: ` : ""}${body.slice(0, 300)}`;
  if (NOT_LOGIN.has(code)) return new DriverError("UNAUTHORIZED", msg);
  if (NOT_FOUND.has(code)) return new DriverError("NOT_FOUND", msg);
  return new DriverError("UPSTREAM", msg);
}

interface Credential {
  UID: string;
  CID: string;
  SEID: string;
  KID: string;
}

function credentialFromCookie(cookie: string): Credential {
  const items = cookie.split(";");
  if (items.length < 3) throw new DriverError("INVALID_CONFIG", "bad cookie: number of cookie pairs < 3");
  const map: Record<string, string> = {};
  for (const item of items) {
    const pair = item.trim().split("=");
    if (pair.length !== 2) throw new DriverError("INVALID_CONFIG", "bad cookie");
    map[pair[0].toUpperCase()] = pair[1];
  }
  const cr = { UID: map.UID ?? "", CID: map.CID ?? "", SEID: map.SEID ?? "", KID: map.KID ?? "" };
  if (!cr.UID || !cr.CID || !cr.SEID) throw new DriverError("INVALID_CONFIG", "bad cookie, miss UID, CID or SEID");
  return cr;
}

interface ShareFile {
  fid: string;
  cid: string | number;
  n: string;
  sha: string;
  s: string | number;
  t: string;
  fc: number | string;
  u?: string;
}

const toObj = (sf: ShareFile): Obj => {
  const isDir = Number(sf.fc) === 0;
  const t = Number.parseInt(sf.t, 10);
  return {
    id: isDir ? String(sf.cid) : sf.fid,
    name: sf.n,
    size: Number(sf.s) || 0,
    isDir,
    modified: Number.isNaN(t) ? undefined : t * 1000,
    created: Number.isNaN(t) ? undefined : t * 1000,
    mime: isDir ? undefined : mimeFromName(sf.n),
    thumb: sf.u || undefined,
    hash: sf.sha ? { sha1: sf.sha.toLowerCase() } : undefined,
  };
};

export default defineDriver<Config>({
  manifest: {
    name: "115-share",
    displayName: "115分享",
    version: "1.0.0",
    sdk: 1,
    description: "Browse a 115 share link with a logged-in 115 account.",
    openlist: ["115 Share"],
    capabilities: { range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "cookie", label: "Cookie", type: "text", secret: true, help: "one of QR code token and cookie required. Format: `UID=...;CID=...;SEID=...;KID=...`" },
      {
        key: "qrcodeToken",
        label: "QR code token",
        type: "text",
        secret: true,
        help: "one of QR code token and cookie required. The `uid` of a 115 login QR code that has already been scanned and confirmed; it is exchanged for a cookie on first use.",
      },
      {
        key: "qrcodeSource",
        label: "QR code source",
        type: "select",
        default: "linux",
        options: ["linux", "web", "android", "ios", "tv", "alipaymini", "wechatmini", "qandroid"].map((v) => ({ label: v, value: v })),
        help: "select the QR code device, default linux",
      },
      { key: "pageSize", label: "Page size", type: "number", default: 1000, help: "list api per page size of 115 driver" },
      { key: "limitRate", label: "Limit rate", type: "number", default: 2, help: "limit all api request rate (1r/[limit_rate]s)" },
      { key: "shareCode", label: "Share code", type: "string", required: true, help: "share code of 115 share link" },
      { key: "receiveCode", label: "Receive code", type: "string", required: true, help: "receive code of 115 share link" },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    let cookieHeader = "";
    const referer = `https://115cdn.com/s/${c.shareCode}?password=${c.receiveCode}&`;

    // OpenList: rate.NewLimiter(limitRate, 1) — one request every 1/limitRate seconds.
    const interval = Number(c.limitRate) > 0 ? 1000 / Number(c.limitRate) : 0;
    let nextAt = 0;
    async function waitLimit() {
      if (!interval) return;
      const now = Date.now();
      const at = Math.max(now, nextAt);
      nextAt = at + interval;
      if (at > now) await new Promise((r) => setTimeout(r, at - now));
    }

    async function call<T>(url: string, init: { method?: string; ua?: string; referer?: string; form?: Record<string, string> } = {}): Promise<T & { _raw: string }> {
      const headers: Record<string, string> = {};
      if (init.ua) headers["user-agent"] = init.ua;
      if (init.referer) headers.referer = init.referer;
      if (cookieHeader) headers.cookie = cookieHeader;
      if (init.form) headers["content-type"] = "application/x-www-form-urlencoded";
      const res = await ctx.fetch(url, {
        method: init.method ?? "GET",
        headers,
        body: init.form ? new URLSearchParams(init.form).toString() : undefined,
      });
      const text = await res.text();
      try {
        return Object.assign(JSON.parse(text), { _raw: text });
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300) || res.statusText);
      }
    }

    /** 115driver BasicResp.Err */
    const checkBasic = (r: { state?: boolean; errno?: number | string; errNo?: number; _raw: string }) => {
      if (r.state) return;
      throw apiError(Number(r.errno) || Number(r.errNo) || 0, r._raw);
    };

    async function shareSnap(cid: string, offset: number, ua?: string) {
      const q = new URLSearchParams({
        share_code: c.shareCode,
        receive_code: c.receiveCode,
        cid,
        limit: String(Number(c.pageSize) || 20),
        asc: "0",
        offset: String(offset),
        format: "json",
      });
      const r = await call<{ state?: boolean; data?: { count: number; list: ShareFile[] | null } }>(`${API_SHARE_SNAP}?${q}`, { ua, referer });
      checkBasic(r);
      return r.data ?? { count: 0, list: [] };
    }

    async function login() {
      let cr: Credential;
      if (c.qrcodeToken) {
        const app = c.qrcodeSource || "linux";
        const r = await call<{ state?: number; code?: number; data?: { cookie?: Credential } }>(API_QRCODE_LOGIN.replace("%s", encodeURIComponent(app)), {
          method: "POST",
          form: { account: c.qrcodeToken, app },
        });
        if (r.state !== 1 || !r.data?.cookie) throw new DriverError("UNAUTHORIZED", `failed to login by qrcode: ${apiError(r.code ?? 0, r._raw).detail}`);
        cr = r.data.cookie;
        await ctx.saveConfig({ cookie: `UID=${cr.UID};CID=${cr.CID};SEID=${cr.SEID};KID=${cr.KID}`, qrcodeToken: "" });
      } else if (c.cookie) {
        cr = credentialFromCookie(c.cookie.trim());
      } else {
        throw new DriverError("INVALID_CONFIG", "missing cookie or qrcode account");
      }
      cookieHeader = `UID=${cr.UID}; CID=${cr.CID}; SEID=${cr.SEID}; KID=${cr.KID}`;
      const r = await call<{ state?: number; code?: number }>(`${API_LOGIN_CHECK}?_=${Date.now()}`);
      if (r.state) throw apiError(r.code ?? 0, r._raw);
    }

    const driver: Driver = {
      async init() {
        await shareSnap("", 0);
        await login();
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        await waitLimit();
        const cid = dir.id ?? "0";
        const first = await shareSnap(cid, 0, UA_NT);
        const files = [...(first.list ?? [])];
        const total = Number(first.count) || 0;
        while (total > files.length) {
          const page = await shareSnap(cid, files.length);
          if (!page.list?.length) break;
          files.push(...page.list);
        }
        return files.map(toObj);
      },

      async link(file, args) {
        await waitLimit();
        const ua = args.userAgent || UA_NT;
        const q = new URLSearchParams({ share_code: c.shareCode, receive_code: c.receiveCode, file_id: file.id ?? "", dl: "1" });
        const r = await call<{ state?: boolean; data?: { url?: { url?: string } } }>(`${API_SHARE_DOWNURL}?${q}`, { ua, referer });
        checkBasic(r);
        const url = r.data?.url?.url;
        if (!url) throw new DriverError("UPSTREAM", "can not get download URL");
        return { url, headers: { "User-Agent": ua } };
      },
    };
    return driver;
  },
});
