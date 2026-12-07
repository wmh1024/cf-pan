/**
 * 天翼云盘 PC (189CloudPC) driver. Id-based; personal and family (家庭云) spaces.
 *
 * Auth: access token / refresh token (e.g. taken from an OpenList 189CloudPC storage), or
 * username + password login (RSA-encrypted, with image captcha / SMS second-device verification
 * completed by filling the field and saving again). QR-code login is not available headless.
 *
 * API requests are signed with HMAC-SHA1 over the session secret; upload parameters are
 * AES-ECB encrypted with the first 16 bytes of the session secret.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  digest,
  errorFromStatus,
  fileBody,
  hmacHex,
  md5Hex,
  mimeFromName,
  toBase64,
  toHex,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";
import { Md5, aesEcbEncryptHex, rsaEncryptHex, type Md5State } from "./crypto";

interface Config {
  username: string;
  password: string;
  validateCode: string;
  smsCode: string;
  accessToken: string;
  refreshToken: string;
  deviceId: string;
  clientSn: string;
  jgOpenId: string;
  userFinger: string;
  rootFolderId: string;
  orderBy: "filename" | "filesize" | "lastOpTime";
  orderDirection: "asc" | "desc";
  type: "personal" | "family";
  familyId: string;
  familyTransfer: boolean;
}

const ACCOUNT_TYPE = "02";
const APP_ID = "9317140619";
const CLIENT_TYPE = "10020";
const VERSION = "7.2.4.0";
const WEB_URL = "https://cloud.189.cn";
const AUTH_URL = "https://open.e.189.cn";
const API_URL = "https://api.cloud.189.cn";
const UPLOAD_URL = "https://upload.cloud.189.cn";
const RETURN_URL = "https://m.cloud.189.cn/zhuanti/2020/loginErrorPc/index.html";
const PC = "TELEPC";
const CHANNEL_ID = "web_cloud.189.cn";
const UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const JSON_ACCEPT = "application/json;charset=UTF-8";
const EMPTY_MD5 = "D41D8CD98F00B204E9800998ECF8427E";

interface Session {
  sessionKey: string;
  sessionSecret: string;
  familySessionKey: string;
  familySessionSecret: string;
  loginName: string;
  /** Which credentials produced this session (detects account switches). */
  fp: string;
}

interface Cookie {
  name: string;
  value: string;
  domain: string;
}

interface LoginParam {
  lt: string;
  reqId: string;
  referer: string;
  paramId: string;
  captchaToken: string;
  rsaUsername: string;
  rsaPassword: string;
  pubKey: string;
  pre: string;
  mobile: string;
  cookies: Cookie[];
}

interface File189 {
  id: string;
  name: string;
  size?: number;
  md5?: string;
  lastOpTime?: string;
  createDate?: string;
  icon?: { smallUrl?: string };
}

interface BatchTaskInfo {
  fileId: string;
  fileName: string;
  isFolder: number;
  dealWay?: number;
}

interface UploadSession {
  /** upstream uploadFileId */
  u: string;
  size: number;
  slice: number;
  family: boolean;
  /** temp name used when uploading through the family transfer folder */
  tmp?: string;
}

interface MpState {
  next: number;
  md5: Md5State;
  prev?: Md5State;
  hexes: string[];
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const rand = (n: number) => Math.floor(Math.random() * n);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const clientSuffix = (): Record<string, string> => ({
  clientType: PC,
  version: VERSION,
  channelId: CHANNEL_ID,
  rand: `${rand(1e5)}_${rand(1e10)}`,
});

/** Go's url.QueryEscape. */
const queryEscape = (s: string) =>
  encodeURIComponent(s)
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");

/** Quote integers that would lose precision in JSON.parse (189 ids exceed 2^53). */
const parseJson = (text: string): any => JSON.parse(text.replace(/("\w+"\s*:\s*)(-?\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** 189 timestamps: "2006-01-02 15:04:05" or "Jan 2, 2006, 3:04:05 PM [+08]", China time by default. */
function parseTime(s?: string): number | undefined {
  if (!s) return undefined;
  const t = s.replace(/[  ]/g, " ").trim();
  let m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?: ([+-]\d{2}))?/.exec(t);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - (m[7] ? +m[7] : 8) * 3600_000;
  m = /^(\w{3}) (\d{1,2}), (\d{4}),? (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)(?: ([+-]\d{2}))?/.exec(t);
  if (m) {
    const mon = MONTHS.indexOf(m[1]);
    if (mon < 0) return undefined;
    const h = (+m[4] % 12) + (m[7] === "PM" ? 12 : 0);
    return Date.UTC(+m[3], mon, +m[2], h, +m[5], +m[6]) - (m[8] ? +m[8] : 8) * 3600_000;
  }
  return undefined;
}

/** CAS slice size rule (pkg/torrent.CASSliceSize). */
function partSize(size: number): number {
  const DEFAULT = 10 * 1024 * 1024;
  if (size > DEFAULT * 2 * 999) return Math.max(Math.ceil(size / 1999 / DEFAULT), 5) * DEFAULT;
  if (size > DEFAULT * 999) return DEFAULT * 2;
  return DEFAULT;
}

const sortedParams = (p: Record<string, string>) =>
  Object.keys(p)
    .sort()
    .map((k) => `${k}=${p[k]}`)
    .join("&");

/** The four error shapes 189 uses (RespErr.HasError / Error in types.go). */
function respError(d: any): { code: string; msg: string } | null {
  if (!d || typeof d !== "object") return null;
  const rc = d.res_code;
  if (typeof rc === "number" && rc !== 0) return { code: String(rc), msg: d.res_message ?? "" };
  if (typeof rc === "string" && rc !== "") return { code: rc, msg: d.res_message ?? "" };
  if (rc !== undefined && rc !== null) return null;
  if (d.code && d.code !== "SUCCESS") return { code: String(d.code), msg: d.msg || d.message || "" };
  if (d.errorCode) return { code: String(d.errorCode), msg: d.errorMsg ?? "" };
  if (d.error) return { code: String(d.error), msg: d.message ?? "" };
  return null;
}

function xmlError(text: string): { code: string; msg: string } | null {
  const m = /<error>[\s\S]*?<code>([^<]*)<\/code>[\s\S]*?(?:<message>([^<]*)<\/message>)?/.exec(text);
  return m && m[1] && m[1] !== "SUCCESS" ? { code: m[1], msg: m[2] ?? "" } : null;
}

function toDriverError(e: { code: string; msg: string }, status = 200): DriverError {
  const text = `${e.code}${e.msg ? `: ${e.msg}` : ""}`;
  if (/AlreadyExist/i.test(e.code)) return new DriverError("ALREADY_EXISTS", text);
  if (/NotFound|NotExist/i.test(e.code)) return new DriverError("NOT_FOUND", text);
  if (/InvalidSessionKey|InvalidOpenToken|InvalidAccessToken|InvalidSignature/i.test(e.code)) return new DriverError("UNAUTHORIZED", text);
  if (/NoSpace|Capacity/i.test(e.code)) return new DriverError("FORBIDDEN", text);
  if (status >= 400) return errorFromStatus(status, text);
  return new DriverError("UPSTREAM", text);
}

// Minimal cookie jar for the login flow (logbox pages rely on cookies set along the redirect chain).
function cookieHeader(jar: Cookie[], url: string): string {
  const host = new URL(url).hostname;
  return jar
    .filter((c) => host === c.domain || host.endsWith("." + c.domain))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

function storeCookies(jar: Cookie[], url: string, res: Response) {
  const host = new URL(url).hostname;
  for (const sc of res.headers.getSetCookie()) {
    const [pair, ...attrs] = sc.split(";");
    const i = pair.indexOf("=");
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    let domain = host;
    for (const a of attrs) {
      const [k, v] = a.split("=");
      if (k.trim().toLowerCase() === "domain" && v) domain = v.trim().replace(/^\./, "");
    }
    const idx = jar.findIndex((c) => c.name === name && c.domain === domain);
    if (idx >= 0) jar.splice(idx, 1);
    if (value) jar.push({ name, value, domain });
  }
}

// ---------------------------------------------------------------------------

export default defineDriver<Config>({
  manifest: {
    name: "189pc",
    displayName: "天翼云盘客户端",
    version: "1.0.0",
    sdk: 1,
    description: "China Telecom 189 Cloud (天翼云盘) via the PC client API, personal or family space.",
    openlist: ["189CloudPC"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "username", label: "Username", type: "string", help: "Not needed when an access token or refresh token is provided" },
      { key: "password", label: "Password", type: "password", help: "Not needed when an access token or refresh token is provided" },
      { key: "validateCode", label: "Validate code", type: "string", help: "Image captcha; fill it in and save again when login asks for it" },
      { key: "smsCode", label: "SMS code", type: "string", help: "SMS code for the second device verification, fill it in and save again when login asks for it" },
      { key: "accessToken", label: "Access token", type: "password" },
      { key: "refreshToken", label: "Refresh token", type: "password", help: "To switch accounts, please clear this field" },
      { key: "deviceId", label: "Device ID", type: "password", help: "DEVICEID cookie issued after the second device verification, keep it to avoid verifying again" },
      { key: "clientSn", label: "Client SN", type: "string", help: "Device serial number captured from the official client, leave it empty if you do not have one" },
      { key: "jgOpenId", label: "JG open id", type: "string", help: "Optional push id reported by the official client" },
      { key: "userFinger", label: "User finger", type: "string", help: "Device fingerprint sent with login requests, generated and kept automatically when empty" },
      { key: "rootFolderId", label: "Root folder ID", type: "string", default: "-11", help: "-11 is the personal root; leave empty for the family root" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "filename",
        options: ["filename", "filesize", "lastOpTime"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "asc",
        options: ["asc", "desc"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "type",
        label: "Type",
        type: "select",
        default: "personal",
        options: [
          { label: "personal", value: "personal" },
          { label: "family", value: "family" },
        ],
      },
      { key: "familyId", label: "Family ID", type: "string", help: "Detected automatically when empty" },
      { key: "familyTransfer", label: "Family transfer", type: "boolean", default: false, help: "Upload personal files through the family cloud, then save them to the personal cloud" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const isFamily = c.type === "family";
    let familyId = c.familyId || "";
    let transferFolderId = "";
    let inflight: Promise<Session> | null = null;

    const fp = () => c.accessToken || c.refreshToken || c.username || "";

    // -----------------------------------------------------------------------
    // session / login
    // -----------------------------------------------------------------------

    const deviceParams = (): Record<string, string> => {
      const p: Record<string, string> = { returnType: "JSON" };
      if (c.clientSn) p.clientSn = c.clientSn;
      if (c.jgOpenId) p.jgOpenId = c.jgOpenId;
      return p;
    };

    async function userFinger(): Promise<string> {
      if (!c.userFinger) await ctx.saveConfig({ userFinger: String(rand(9e9) + 1e9) });
      return c.userFinger;
    }

    async function loginHeaders(p: Pick<LoginParam, "reqId" | "lt" | "referer">): Promise<Record<string, string>> {
      return { REQID: p.reqId, lt: p.lt, "user-finger": await userFinger(), Referer: p.referer || AUTH_URL };
    }

    /** fetch for the login flow: carries the cookie jar and follows redirects manually. */
    async function authFetch(jar: Cookie[], url: string, init: { method?: string; headers?: Record<string, string>; form?: Record<string, string> } = {}) {
      let u = url;
      for (let i = 0; i < 10; i++) {
        const headers: Record<string, string> = { "user-agent": UA, accept: JSON_ACCEPT, referer: WEB_URL, ...init.headers };
        const ck = cookieHeader(jar, u);
        if (ck) headers.cookie = ck;
        let body: string | undefined;
        if (init.form && i === 0) {
          headers["content-type"] = "application/x-www-form-urlencoded";
          body = new URLSearchParams(init.form).toString();
        }
        const res = await ctx.fetch(u, { method: i === 0 ? (init.method ?? "GET") : "GET", headers, body, redirect: "manual" });
        storeCookies(jar, u, res);
        const loc = res.headers.get("location");
        if (res.status >= 300 && res.status < 400 && loc) {
          await res.body?.cancel();
          u = new URL(loc, u).toString();
          continue;
        }
        const text = await res.text();
        if (!res.ok) throw errorFromStatus(res.status, `login request failed: ${text.slice(0, 200)}`);
        return { url: u, text };
      }
      throw new DriverError("UPSTREAM", "too many redirects during login");
    }

    const authJson = async (jar: Cookie[], url: string, init: Parameters<typeof authFetch>[2]) => {
      const { text } = await authFetch(jar, url, init);
      try {
        return parseJson(text);
      } catch {
        throw new DriverError("UPSTREAM", `unexpected login response: ${text.slice(0, 200)}`);
      }
    };

    async function saveDeviceId(jar: Cookie[]) {
      const d = jar.find((x) => x.name === "DEVICEID")?.value;
      if (d && d !== c.deviceId) await ctx.saveConfig({ deviceId: d });
    }

    function matchParam(body: string, re: RegExp, name: string): string {
      const m = re.exec(body);
      if (!m) throw new DriverError("UPSTREAM", `failed to get ${name} from the login page`);
      return m[1];
    }

    async function initLoginParam(): Promise<LoginParam> {
      if (!c.username || !c.password)
        throw new DriverError("INVALID_CONFIG", "please fill in the username and password, or provide an access token / refresh token");
      const jar: Cookie[] = c.deviceId ? [{ name: "DEVICEID", value: c.deviceId, domain: "e.189.cn" }] : [];
      const q = new URLSearchParams({ appId: APP_ID, clientType: CLIENT_TYPE, returnURL: RETURN_URL, timeStamp: String(Date.now()) });
      const page = await authFetch(jar, `${WEB_URL}/api/portal/unifyLoginForPC.action?${q}`);
      const p: LoginParam = { lt: "", reqId: "", referer: "", paramId: "", captchaToken: "", rsaUsername: "", rsaPassword: "", pubKey: "", pre: "", mobile: "", cookies: jar };
      const fu = new URL(page.url);
      if (fu.searchParams.get("lt") && fu.searchParams.get("reqId")) {
        p.lt = fu.searchParams.get("lt")!;
        p.reqId = fu.searchParams.get("reqId")!;
        p.referer = page.url;
        const conf = await authJson(jar, `${AUTH_URL}/api/logbox/oauth2/appConf.do`, {
          method: "POST",
          headers: await loginHeaders(p),
          form: { version: "2.0", appKey: APP_ID },
        });
        const r = conf?.result;
        const ok = r === undefined || r === null || r === 0 || r === "0" || r === "";
        if (!ok || !conf?.data?.paramId) throw new DriverError("UPSTREAM", `failed to get the login paramId: ${conf?.msg ?? ""}`);
        p.paramId = conf.data.paramId;
      } else {
        const body = page.text;
        p.lt = matchParam(body, /lt = "(.+?)"/, "lt");
        p.reqId = matchParam(body, /reqId = "(.+?)"/, "reqId");
        p.paramId = matchParam(body, /paramId = "(.+?)"/, "paramId");
        p.captchaToken = /'captchaToken' value='(.+?)'/.exec(body)?.[1] ?? "";
        const encryptUrl = /encryptUrl = "(.+?)"/.exec(body)?.[1] ?? "";
        p.referer =
          `${AUTH_URL}/api/logbox/separate/web/index.html?appId=${queryEscape(APP_ID)}&lt=${queryEscape(p.lt)}&reqId=${queryEscape(p.reqId)}` +
          (encryptUrl ? `&encryptUrl=${queryEscape(encryptUrl)}` : "");
      }

      const ec = await authJson(jar, `${AUTH_URL}/api/logbox/config/encryptConf.do`, { method: "POST", form: { appId: APP_ID } });
      p.pubKey = ec?.data?.pubKey ?? "";
      p.pre = ec?.data?.pre ?? "";
      if (!p.pubKey) throw new DriverError("UPSTREAM", "failed to get the login public key");
      p.rsaUsername = p.pre + (await rsaEncryptHex(p.pubKey, c.username));
      p.rsaPassword = p.pre + (await rsaEncryptHex(p.pubKey, c.password));

      const need = await authFetch(jar, `${AUTH_URL}/api/logbox/oauth2/needcaptcha.do`, {
        method: "POST",
        headers: await loginHeaders(p),
        form: { appKey: APP_ID, accountType: ACCOUNT_TYPE, userName: p.rsaUsername },
      });
      if (need.text === "0") return p;

      const iq = new URLSearchParams({ token: p.captchaToken, REQID: p.reqId, rnd: String(Date.now()) });
      const img = await ctx.fetch(`${AUTH_URL}/api/logbox/oauth2/picCaptcha.do?${iq}`, {
        headers: { "user-agent": UA, referer: WEB_URL, cookie: cookieHeader(jar, AUTH_URL) },
      });
      const bytes = new Uint8Array(await img.arrayBuffer());
      if (bytes.length > 20) {
        await ctx.state.set("login_param", p, 600);
        throw new DriverError(
          "UNAUTHORIZED",
          `need img validate code: open data:image/png;base64,${toBase64(bytes)} and fill it into "Validate code", then save again`,
        );
      }
      return p;
    }

    async function sessionFromResp(d: any): Promise<Session> {
      return {
        sessionKey: d.sessionKey,
        sessionSecret: d.sessionSecret,
        familySessionKey: d.familySessionKey,
        familySessionSecret: d.familySessionSecret,
        loginName: d.loginName ?? "",
        fp: fp(),
      };
    }

    async function getSessionByRedirectURL(redirectURL: string): Promise<Session> {
      const q = new URLSearchParams({ ...clientSuffix(), ...deviceParams(), redirectURL });
      const res = await ctx.fetch(`${API_URL}/getSessionForPC.action?${q}`, {
        method: "POST",
        headers: { "user-agent": UA, accept: JSON_ACCEPT, referer: WEB_URL, "X-Request-ID": crypto.randomUUID() },
      });
      const text = await res.text();
      let d: any;
      try {
        d = parseJson(text);
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 200));
      }
      const e = respError(d);
      if (e) throw new DriverError("UNAUTHORIZED", `get session failed: ${e.code} ${e.msg}`);
      if (!d.sessionKey) throw new DriverError("UNAUTHORIZED", "get session failed");
      await ctx.saveConfig({ accessToken: d.accessToken, refreshToken: d.refreshToken || c.refreshToken });
      return sessionFromResp(d);
    }

    async function submitSecondAuth(p: LoginParam, smsCode: string): Promise<Session> {
      const jar = p.cookies;
      const r = await authJson(jar, `${AUTH_URL}/api/logbox/oauth2/submitForSecondAuth.do`, {
        method: "POST",
        headers: await loginHeaders(p),
        form: {
          mobile: p.mobile,
          appKey: APP_ID,
          userName: p.rsaUsername,
          epd: p.pre + (await rsaEncryptHex(p.pubKey, smsCode)),
          accountType: ACCOUNT_TYPE,
          returnUrl: RETURN_URL,
          isOauth2: "false",
          cb_SaveName: "1",
          state: "",
          paramId: p.paramId,
        },
      });
      await saveDeviceId(jar);
      if (r?.result !== 0) throw new DriverError("UNAUTHORIZED", `second device verification failed: ${r?.msg ?? ""}`);
      if (!r.toUrl) throw new DriverError("UNAUTHORIZED", `second device verification failed, no toUrl obtained, msg: ${r.msg ?? ""}`);
      return getSessionByRedirectURL(r.toUrl);
    }

    async function login(): Promise<Session> {
      const stored = await ctx.state.get<LoginParam>("login_param");
      // Second device verification: reuse the same login parameters and submit the SMS code.
      if (c.smsCode && stored?.mobile) {
        const code = c.smsCode;
        await ctx.saveConfig({ smsCode: "" });
        await ctx.state.delete("login_param");
        return submitSecondAuth(stored, code);
      }
      const p = stored && c.validateCode ? stored : await initLoginParam();
      const vcode = c.validateCode;
      if (vcode) await ctx.saveConfig({ validateCode: "" });
      await ctx.state.delete("login_param");
      const jar = p.cookies;
      const r = await authJson(jar, `${AUTH_URL}/api/logbox/oauth2/loginSubmit.do`, {
        method: "POST",
        headers: await loginHeaders(p),
        form: {
          version: "v2.0",
          apToken: "",
          appKey: APP_ID,
          pageKey: "normal",
          accountType: ACCOUNT_TYPE,
          userName: p.rsaUsername,
          password: p.rsaPassword,
          epd: p.rsaPassword,
          validateCode: vcode ?? "",
          captchaToken: p.captchaToken,
          returnUrl: RETURN_URL,
          dynamicCheck: "FALSE",
          clientType: CLIENT_TYPE,
          cb_SaveName: "1",
          isOauth2: "false",
          state: "",
          paramId: p.paramId,
        },
      });
      await saveDeviceId(jar);
      if (r?.result === -133) {
        p.mobile = r.mobile || p.mobile;
        if (!p.mobile) throw new DriverError("UNAUTHORIZED", "second device verification is required, but no mobile was returned");
        const sms = await authJson(jar, `${AUTH_URL}/api/logbox/oauth2/sendSmsCodeForSecondAuth.do`, {
          method: "POST",
          headers: await loginHeaders(p),
          form: { mobile: p.mobile, appKey: APP_ID },
        });
        if (sms?.result !== 0) throw new DriverError("UNAUTHORIZED", `failed to send the verification SMS: ${sms?.msg ?? ""}`);
        await ctx.state.set("login_param", p, 600);
        throw new DriverError("UNAUTHORIZED", "second device verification is required, an SMS code has been sent, please fill it into \"SMS code\" and save again");
      }
      if (!r?.toUrl) throw new DriverError("UNAUTHORIZED", `login failed, no toUrl obtained, msg: ${r?.msg ?? ""}`);
      return getSessionByRedirectURL(r.toUrl);
    }

    async function refreshToken(retry: number): Promise<Session> {
      if (retry >= 3) {
        if (c.refreshToken) await ctx.saveConfig({ refreshToken: "" });
        throw new DriverError("UNAUTHORIZED", "refresh token failed after maximum retries");
      }
      const res = await ctx.fetch(`${AUTH_URL}/api/oauth2/refreshToken.do`, {
        method: "POST",
        headers: { "user-agent": UA, accept: JSON_ACCEPT, referer: WEB_URL, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ clientId: APP_ID, refreshToken: c.refreshToken, grantType: "refresh_token", format: "json" }).toString(),
      });
      const d = (await res.json().catch(() => ({}))) as { accessToken?: string; refreshToken?: string; result?: number; msg?: string };
      if ((d.result ?? 0) !== 0 || !d.accessToken) {
        const msg = `refresh token failed, result: ${d.result ?? res.status}${d.msg ? `, msg: ${d.msg}` : ""}`;
        if (c.refreshToken) await ctx.saveConfig({ refreshToken: "" });
        if (!c.username || !c.password) throw new DriverError("UNAUTHORIZED", msg);
        return login();
      }
      await ctx.saveConfig({ accessToken: d.accessToken, refreshToken: d.refreshToken || c.refreshToken });
      return refreshSession(retry + 1);
    }

    async function refreshSession(retry: number): Promise<Session> {
      const q = new URLSearchParams({ ...clientSuffix(), ...deviceParams(), appId: APP_ID, accessToken: c.accessToken });
      const res = await ctx.fetch(`${API_URL}/getSessionForPC.action?${q}`, {
        headers: { "user-agent": UA, accept: JSON_ACCEPT, referer: WEB_URL, "X-Request-ID": crypto.randomUUID() },
      });
      const text = await res.text();
      let d: any = {};
      try {
        d = parseJson(text);
      } catch {}
      const e = respError(d) ?? (res.ok ? null : xmlError(text) ?? { code: `HTTP ${res.status}`, msg: text.slice(0, 200) });
      if (e) {
        if (e.code === "UserInvalidOpenToken") {
          if (c.refreshToken) return refreshToken(retry);
          if (c.username && c.password) return login();
        }
        throw new DriverError("UNAUTHORIZED", `refresh session failed: ${e.code} ${e.msg}`);
      }
      if (!d.sessionKey) throw new DriverError("UNAUTHORIZED", "refresh session failed");
      return sessionFromResp(d);
    }

    async function establish(): Promise<Session> {
      let s: Session;
      if (c.smsCode || c.validateCode) s = await login();
      else if (c.accessToken) s = await refreshSession(0);
      else if (c.refreshToken) s = await refreshToken(0);
      else s = await login();
      s.fp = fp();
      await ctx.state.set("session", s);
      return s;
    }

    async function session(force = false): Promise<Session> {
      if (!force) {
        const s = await ctx.state.get<Session>("session");
        if (s && s.fp === fp()) return s;
      }
      inflight ??= establish().finally(() => (inflight = null));
      return inflight;
    }

    // -----------------------------------------------------------------------
    // signed API requests
    // -----------------------------------------------------------------------

    interface ReqOpts {
      method?: "GET" | "POST";
      query?: Record<string, string>;
      form?: Record<string, string>;
      /** AES-encrypted `params` query. */
      params?: Record<string, string>;
      family?: boolean;
      headers?: Record<string, string>;
    }

    async function api<T = any>(url: string, o: ReqOpts = {}): Promise<T> {
      const method = o.method ?? "GET";
      for (let attempt = 0; ; attempt++) {
        const s = await session(attempt > 0);
        const key = o.family ? s.familySessionKey : s.sessionKey;
        const secret = o.family ? s.familySessionSecret : s.sessionSecret;
        const paramsData = o.params ? await aesEcbEncryptHex(sortedParams(o.params), secret.slice(0, 16)) : "";
        const u = new URL(url);
        for (const [k, v] of Object.entries(clientSuffix())) u.searchParams.set(k, v);
        if (paramsData) u.searchParams.set("params", paramsData);
        for (const [k, v] of Object.entries(o.query ?? {})) u.searchParams.set(k, v);
        const date = new Date().toUTCString();
        const sigData = `SessionKey=${key}&Operate=${method}&RequestURI=${u.pathname}&Date=${date}` + (paramsData ? `&params=${paramsData}` : "");
        const headers: Record<string, string> = {
          "user-agent": UA,
          accept: JSON_ACCEPT,
          referer: WEB_URL,
          Date: date,
          SessionKey: key,
          "X-Request-ID": crypto.randomUUID(),
          Signature: (await hmacHex("SHA-1", secret, sigData)).toUpperCase(),
          ...o.headers,
        };
        let body: string | undefined;
        if (o.form) {
          headers["content-type"] = "application/x-www-form-urlencoded";
          body = new URLSearchParams(o.form).toString();
        }
        const res = await ctx.fetch(u.toString(), { method, headers, body });
        const text = await res.text();
        if (attempt === 0 && (text.includes("userSessionBO is null") || text.includes("InvalidSessionKey"))) continue;
        let d: any;
        try {
          d = text ? parseJson(text) : {};
        } catch {
          const xe = xmlError(text);
          if (xe) throw toDriverError(xe, res.status);
          if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
          throw new DriverError("UPSTREAM", `unexpected response: ${text.slice(0, 200)}`);
        }
        const e = respError(d);
        if (e) throw toDriverError(e, res.status);
        if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
        return d as T;
      }
    }

    // -----------------------------------------------------------------------
    // objects
    // -----------------------------------------------------------------------

    const norm = (n: string) => n.replace(/\\'/g, "'");

    const fileObj = (f: File189, parentId?: string): Obj => ({
      id: String(f.id),
      name: norm(f.name),
      size: Number(f.size ?? 0),
      isDir: false,
      modified: parseTime(f.lastOpTime),
      created: parseTime(f.createDate),
      mime: mimeFromName(f.name),
      thumb: f.icon?.smallUrl || undefined,
      hash: f.md5 ? { md5: f.md5.toLowerCase() } : undefined,
      extra: { rawName: f.name, parentId },
    });

    const folderObj = (f: File189): Obj => ({
      id: String(f.id),
      name: norm(f.name),
      size: 0,
      isDir: true,
      modified: parseTime(f.lastOpTime),
      created: parseTime(f.createDate),
      extra: { rawName: f.name },
    });

    const id = (o: Obj) => {
      if (o.id === undefined) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };
    const rawName = (o: Obj) => (o.extra?.rawName as string | undefined) ?? o.name;

    async function listPage(folderId: string, family: boolean, pageNum: number, pageSize: number, orderBy: string, orderDirection: string) {
      const desc = orderDirection === "desc" ? "true" : "false";
      const query: Record<string, string> = {
        folderId,
        fileType: "0",
        mediaAttr: "0",
        iconOption: "5",
        pageNum: String(pageNum),
        pageSize: String(pageSize),
      };
      if (family) {
        Object.assign(query, {
          familyId,
          orderBy: { filename: "1", filesize: "2", lastOpTime: "3" }[orderBy] ?? "1",
          descending: desc,
        });
      } else {
        Object.assign(query, { recursive: "0", orderBy, descending: desc });
      }
      const r = await api<{ fileListAO?: { count: number; fileList?: File189[]; folderList?: File189[] } }>(
        `${API_URL}${family ? "/family/file" : ""}/listFiles.action`,
        { query, family },
      );
      return r.fileListAO ?? { count: 0 };
    }

    async function findFileByName(name: string, folderId: string, family: boolean): Promise<Obj> {
      for (let page = 1; ; page++) {
        const r = await listPage(folderId, family, page, 10, "filename", "asc");
        if (!r.count || (!r.fileList?.length && !r.folderList?.length)) throw new DriverError("NOT_FOUND", `${name} not found`);
        const f = r.fileList?.find((x) => x.name === name);
        if (f) return fileObj(f, folderId);
      }
    }

    // -----------------------------------------------------------------------
    // batch tasks
    // -----------------------------------------------------------------------

    async function createBatchTask(type: string, famId: string, targetFolderId: string, other: Record<string, string>, tasks: BatchTaskInfo[]) {
      const form: Record<string, string> = { type, taskInfos: JSON.stringify(tasks) };
      if (targetFolderId) form.targetFolderId = targetFolderId;
      if (famId) form.familyId = famId;
      Object.assign(form, other);
      const r = await api<{ taskId: string }>(`${API_URL}/batch/createBatchTask.action`, { method: "POST", form, family: famId !== "" });
      return String(r.taskId);
    }

    const checkBatchTask = (type: string, taskId: string) =>
      api<{ taskStatus: number }>(`${API_URL}/batch/checkBatchTask.action`, { method: "POST", form: { type, taskId } });

    async function waitBatchTask(type: string, taskId: string, interval: number) {
      for (let i = 0; i < 300; i++) {
        const s = await checkBatchTask(type, taskId);
        if (s.taskStatus === 2) throw new DriverError("ALREADY_EXISTS", "there is a conflict with the target object");
        if (s.taskStatus === 4) return;
        await sleep(interval);
      }
      throw new DriverError("UPSTREAM", `${type} task did not finish in time`);
    }

    const taskOf = (o: Obj): BatchTaskInfo => ({ fileId: id(o), fileName: rawName(o), isFolder: o.isDir ? 1 : 0 });

    /** Delete permanently (delete + clear recycle bin). */
    async function deleteForever(famId: string, o: Obj) {
      const t = taskOf(o);
      await waitBatchTask("DELETE", await createBatchTask("DELETE", famId, "", {}, [t]), 1000);
      await waitBatchTask("CLEAR_RECYCLE", await createBatchTask("CLEAR_RECYCLE", famId, "", {}, [t]), 1000);
    }

    // -----------------------------------------------------------------------
    // family
    // -----------------------------------------------------------------------

    async function getFamilyId(): Promise<string> {
      const r = await api<{ familyInfoResp?: { familyId: string | number; remarkName: string }[] }>(`${API_URL}/family/manage/getFamilyList.action`, {
        family: true,
      });
      const infos = r.familyInfoResp ?? [];
      if (!infos.length) throw new DriverError("INVALID_CONFIG", "cannot get automatically, please input family id");
      const s = await session();
      const hit = infos.find((i) => s.loginName.includes(i.remarkName));
      return String((hit ?? infos[0]).familyId);
    }

    async function transferFolder(): Promise<string> {
      if (!transferFolderId) {
        const f = await api<File189>(`${API_URL}/family/file/createFolder.action`, {
          method: "POST",
          query: { folderName: "FamilyTransferFolder", familyId },
          family: true,
        });
        transferFolderId = String(f.id);
      }
      return transferFolderId;
    }

    const useTransfer = () => !isFamily && c.familyTransfer;

    function transferTempName(name: string): string {
      const dot = name.lastIndexOf(".");
      const ext = dot > 0 ? name.slice(dot) : ".transfer";
      return `0${crypto.randomUUID()}${ext}`;
    }

    /** Copy an uploaded family-cloud file to the personal destination, then rename it back. */
    async function finishTransfer(uploaded: Obj, dstDir: Obj, srcName: string): Promise<Obj> {
      const task = taskOf(uploaded);
      const taskId = await createBatchTask("COPY", familyId, id(dstDir), { groupId: "null", copyType: "2", shareId: "null" }, [task]);
      let done = false;
      for (let i = 0; i < 300 && !done; i++) {
        const s = await checkBatchTask("COPY", taskId);
        if (s.taskStatus === 2) {
          await api(`${API_URL}/batch/manageBatchTask.action`, {
            method: "POST",
            form: { targetFolderId: id(dstDir), type: "COPY", taskId, taskInfos: JSON.stringify([{ ...task, dealWay: 3 }]) },
          });
        } else if (s.taskStatus === 4) done = true;
        if (!done) await sleep(400);
      }
      ctx.waitUntil(deleteForever(familyId, uploaded).catch(() => {}));
      if (!done) throw new DriverError("UPSTREAM", "family transfer did not finish in time");
      const file = await findFileByName(uploaded.name, id(dstDir), false).catch((e) => {
        if (e instanceof DriverError && e.code === "NOT_FOUND") throw new DriverError("UPSTREAM", `no transfer file obtained ${uploaded.name}`);
        throw e;
      });
      try {
        return await renameObj(file, srcName);
      } catch (e) {
        await deleteForever("", file).catch(() => {});
        throw e;
      }
    }

    // -----------------------------------------------------------------------
    // rename (shared by rename() and family transfer)
    // -----------------------------------------------------------------------

    async function renameObj(obj: Obj, newName: string): Promise<Obj> {
      const query: Record<string, string> = {};
      if (isFamily) query.familyId = familyId;
      let path: string;
      if (obj.isDir) {
        path = "/renameFolder.action";
        query.folderId = id(obj);
        query.destFolderName = newName;
      } else {
        path = "/renameFile.action";
        query.fileId = id(obj);
        query.destFileName = newName;
      }
      const r = await api<File189 & { parentId?: string }>(`${API_URL}${isFamily ? "/family/file" : ""}${path}`, {
        method: isFamily ? "GET" : "POST",
        query,
        family: isFamily,
      });
      return obj.isDir ? folderObj(r) : { ...fileObj(r, obj.extra?.parentId as string | undefined), thumb: obj.thumb };
    }

    // -----------------------------------------------------------------------
    // upload
    // -----------------------------------------------------------------------

    const uploadBase = (family: boolean) => `${UPLOAD_URL}${family ? "/family" : "/person"}`;

    async function initMultiUpload(dirId: string, name: string, size: number, family: boolean, extra: Record<string, string> = {}) {
      const params: Record<string, string> = {
        parentFolderId: dirId,
        fileName: queryEscape(name),
        fileSize: String(size),
        sliceSize: String(partSize(size)),
        ...extra,
      };
      if (family) params.familyId = familyId;
      const r = await api<{ data: { uploadFileId: string; fileDataExists?: number } }>(`${uploadBase(family)}/initMultiUpload`, { params, family });
      return r.data;
    }

    /** Upload one slice: fetch its signed URL, then PUT (retried up to 3 times; the slice is in memory). */
    async function uploadSlice(family: boolean, uploadFileId: string, partNumber: number, data: Uint8Array<ArrayBuffer>, md5: Uint8Array) {
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await api<{ uploadUrls?: Record<string, { requestURL: string; requestHeader: string }> }>(`${uploadBase(family)}/getMultiUploadUrls`, {
            params: { uploadFileId, partInfo: `${partNumber}-${toBase64(md5)}` },
            family,
          });
          const info = r.uploadUrls?.[`partNumber_${partNumber}`];
          if (!info) throw new DriverError("UPSTREAM", "uploadUrls get error");
          const u = new URL(info.requestURL);
          for (const [k, v] of Object.entries(clientSuffix())) u.searchParams.append(k, v);
          const headers: Record<string, string> = {};
          for (const kv of (info.requestHeader ?? "").split("&")) {
            const i = kv.indexOf("=");
            if (i > 0) headers[kv.slice(0, i)] = kv.slice(i + 1);
          }
          const res = await ctx.fetch(u.toString(), { method: "PUT", headers, body: data });
          const text = await res.text();
          let e: { code: string; msg: string } | null = xmlError(text);
          if (!e) {
            try {
              e = respError(JSON.parse(text));
            } catch {}
          }
          if (e) throw toDriverError(e, res.status);
          if (res.status !== 200) throw errorFromStatus(res.status, `put fail: ${text.slice(0, 200)}`);
          return;
        } catch (err) {
          if (attempt >= 3) throw err;
          await sleep(1000 * attempt);
        }
      }
    }

    async function commit(family: boolean, params: Record<string, string>): Promise<Obj> {
      const r = await api<{ file: { userFileId: string; fileName: string; fileSize: number; fileMd5: string; createDate: string } }>(
        `${uploadBase(family)}/commitMultiUploadFile`,
        { params, family },
      );
      const f = r.file;
      return fileObj({ id: String(f.userFileId), name: f.fileName, size: f.fileSize, md5: f.fileMd5, lastOpTime: f.createDate, createDate: f.createDate });
    }

    const upper = (b: Uint8Array) => toHex(b).toUpperCase();

    /** StreamUpload: lazy-check init, slice by slice, whole-file MD5 computed on the fly. */
    async function streamUpload(dirId: string, name: string, stream: ReadableStream<Uint8Array>, size: number, family: boolean, overwrite: boolean) {
      const slice = partSize(size);
      const init = await initMultiUpload(dirId, name, size, family, { lazyCheck: "1" });
      const ds = new (crypto as unknown as { DigestStream: typeof DigestStream }).DigestStream("MD5");
      const w = ds.getWriter();
      const hexes: string[] = [];
      let n = 0;
      for await (const chunk of chunkStream(stream, slice)) {
        n++;
        const md5 = await digest("MD5", chunk);
        hexes.push(upper(md5));
        await w.write(chunk);
        await uploadSlice(family, init.uploadFileId, n, chunk, md5);
      }
      await w.close();
      const fileMd5 = upper(new Uint8Array(await ds.digest));
      const sliceMd5 = size > slice ? (await md5Hex(hexes.join("\n"))).toUpperCase() : fileMd5;
      return commit(family, {
        uploadFileId: init.uploadFileId,
        fileMd5,
        sliceMd5,
        lazyCheck: "1",
        isLog: "0",
        opertype: overwrite ? "3" : "1",
      });
    }

    /** FastUpload for empty files (stream upload cannot send 0-byte files). */
    async function emptyUpload(dirId: string, name: string, family: boolean, overwrite: boolean) {
      const init = await initMultiUpload(dirId, name, 0, family, { fileMd5: EMPTY_MD5, sliceMd5: EMPTY_MD5 });
      if (init.fileDataExists !== 1) {
        const empty = new Uint8Array(0);
        await uploadSlice(family, init.uploadFileId, 1, empty, await digest("MD5", empty));
      }
      return commit(family, { uploadFileId: init.uploadFileId, isLog: "0", opertype: overwrite ? "3" : "1" });
    }

    const parseUpload = (uploadId: string): UploadSession => {
      try {
        return JSON.parse(uploadId) as UploadSession;
      } catch {
        throw new DriverError("INVALID_CONFIG", "invalid upload id");
      }
    };

    // -----------------------------------------------------------------------

    const driver: Driver = {
      async init() {
        await session();
        if (!familyId && (isFamily || c.familyTransfer)) familyId = await getFamilyId();
      },

      async root() {
        let rid = c.rootFolderId ?? "";
        if (isFamily && rid === "-11") rid = "";
        if (!isFamily && rid === "") rid = "-11";
        return { id: rid, name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        const pageSize = 1000;
        const dirId = id(dir);
        for (let page = 1; ; page++) {
          const r = await listPage(dirId, isFamily, page, pageSize, c.orderBy || "filename", c.orderDirection || "asc");
          if (!r.count) break;
          const folders = r.folderList ?? [];
          const files = r.fileList ?? [];
          for (const f of folders) out.push(folderObj(f));
          for (const f of files) out.push(fileObj(f, dirId));
          if (folders.length + files.length < pageSize) break;
        }
        return out;
      },

      async link(file) {
        const query: Record<string, string> = { fileId: id(file) };
        if (isFamily) query.familyId = familyId;
        else Object.assign(query, { dt: "3", flag: "1" });
        const r = await api<{ fileDownloadUrl?: string }>(`${API_URL}${isFamily ? "/family/file" : ""}/getFileDownloadUrl.action`, { query, family: isFamily });
        if (!r.fileDownloadUrl) throw new DriverError("UPSTREAM", "no download url returned");
        let url = r.fileDownloadUrl.replace(/&amp;/g, "&").replace("http://", "https://");
        const res = await ctx.fetch(url, { headers: { "user-agent": UA }, redirect: "manual" });
        await res.body?.cancel();
        if (res.status === 302) url = res.headers.get("location") || url;
        return { url };
      },

      async mkdir(parent, name) {
        const query: Record<string, string> = { folderName: name, relativePath: "" };
        if (isFamily) Object.assign(query, { familyId, parentId: id(parent) });
        else query.parentFolderId = id(parent);
        const f = await api<File189>(`${API_URL}${isFamily ? "/family/file" : ""}/createFolder.action`, { method: "POST", query, family: isFamily });
        return folderObj(f);
      },

      rename: renameObj,

      async move(obj, dst) {
        const taskId = await createBatchTask("MOVE", isFamily ? familyId : "", id(dst), { targetFileName: dst.name }, [taskOf(obj)]);
        await waitBatchTask("MOVE", taskId, 400);
      },

      async copy(obj, dst) {
        const taskId = await createBatchTask("COPY", isFamily ? familyId : "", id(dst), { targetFileName: dst.name }, [taskOf(obj)]);
        await waitBatchTask("COPY", taskId, 1000);
      },

      async remove(obj) {
        const taskId = await createBatchTask("DELETE", isFamily ? familyId : "", "", {}, [taskOf(obj)]);
        await waitBatchTask("DELETE", taskId, 200);
      },

      async put(dir, file) {
        const transfer = useTransfer();
        const family = isFamily || transfer;
        const dirId = transfer ? await transferFolder() : id(dir);
        const name = transfer ? transferTempName(file.name) : file.name;
        const overwrite = !transfer;
        const { body, size } = await fileBody(file);
        const uploaded =
          size === 0
            ? await (async () => {
                await new Response(body).arrayBuffer();
                return emptyUpload(dirId, name, family, overwrite);
              })()
            : await streamUpload(dirId, name, new Response(body).body!, size, family, overwrite);
        return transfer ? finishTransfer(uploaded, dir, file.name) : uploaded;
      },

      // uploadId = JSON UploadSession; whole-file MD5 state is kept in ctx.state between parts.
      multipart: {
        async init(dir, name, size) {
          if (size === 0) throw new DriverError("NOT_SUPPORTED", "use a normal upload for empty files");
          const transfer = useTransfer();
          const family = isFamily || transfer;
          const tmp = transfer ? transferTempName(name) : undefined;
          const dirId = transfer ? await transferFolder() : id(dir);
          const slice = partSize(size);
          const r = await initMultiUpload(dirId, tmp ?? name, size, family, { lazyCheck: "1" });
          const s: UploadSession = { u: String(r.uploadFileId), size, slice, family, tmp };
          await ctx.state.set(`mp:${s.u}`, { next: 1, md5: new Md5().state(), hexes: [] } satisfies MpState, 86400);
          return { uploadId: JSON.stringify(s), partSize: slice };
        },

        async part(_dir, _name, uploadId, partNumber, body) {
          const s = parseUpload(uploadId);
          const key = `mp:${s.u}`;
          const st = await ctx.state.get<MpState>(key);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          // A retried part replays from the state saved before it.
          if (partNumber === st.next - 1 && st.prev) {
            st.md5 = st.prev;
            st.hexes = st.hexes.slice(0, partNumber - 1);
            st.next = partNumber;
          }
          if (partNumber !== st.next) throw new DriverError("UPSTREAM", `parts must be uploaded in order (expected ${st.next}, got ${partNumber})`);
          const data = new Uint8Array(await new Response(body).arrayBuffer());
          const md5 = await digest("MD5", data);
          await uploadSlice(s.family, s.u, partNumber, data, md5);
          const prev = st.md5;
          const h = new Md5(st.md5).update(data);
          const hexes = [...st.hexes, upper(md5)];
          await ctx.state.set(key, { next: partNumber + 1, md5: h.state(), prev, hexes } satisfies MpState, 86400);
          return { etag: upper(md5) };
        },

        async complete(dir, name, uploadId) {
          const s = parseUpload(uploadId);
          const key = `mp:${s.u}`;
          const st = await ctx.state.get<MpState>(key);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          const fileMd5 = new Md5(st.md5).hex().toUpperCase();
          const sliceMd5 = s.size > s.slice ? (await md5Hex(st.hexes.join("\n"))).toUpperCase() : fileMd5;
          const uploaded = await commit(s.family, {
            uploadFileId: s.u,
            fileMd5,
            sliceMd5,
            lazyCheck: "1",
            isLog: "0",
            opertype: s.tmp ? "1" : "3",
          });
          await ctx.state.delete(key);
          return s.tmp ? finishTransfer(uploaded, dir, name) : uploaded;
        },

        async abort(_dir, _name, uploadId) {
          await ctx.state.delete(`mp:${parseUpload(uploadId).u}`);
        },
      },
    };
    return driver;
  },
});
