/**
 * Shared Xunlei (迅雷) drive client, ported from OpenList's thunder / thunderx / thunder_browser
 * drivers. The three variants share the xbase drive API and differ in hosts, app credentials,
 * login flow and "space" handling; `Profile` captures those differences.
 */
import {
  DriverError,
  chunkStream,
  errorFromStatus,
  md5Hex,
  mimeFromName,
  sha1Hex,
  type ConfigField,
  type Driver,
  type DriverContext,
  type DriverErrorCode,
  type DriverPlugin,
  type Obj,
} from "@cf-pan/sdk";
import { gcid } from "./gcid";
import { s3AbortMultipart, s3CompleteMultipart, s3CreateMultipart, s3PutObject, s3UploadPart, type S3Params } from "./s3";

export type Variant = "thunder" | "thunderx" | "browser";

export interface Profile {
  variant: Variant;
  name: string;
  displayName: string;
  description: string;
  openlist: string[];
  apiUrl: string;
  xluserUrl: string;
  algorithms: string[];
  clientId: string;
  clientSecret: string;
  clientVersion: string;
  packageName: string;
  /** Default API user agent (thunder only; the others build one from the device id). */
  userAgent: string;
  downloadUserAgent: string;
  sdkVersion: string;
  appId: string;
  appKey: string;
  redirectUri: string;
  /** Two-step login via the xluser core v3 API (thunder, browser). */
  coreLogin?: { url: string; userAgent: string; sequenceNo: string; clientVersion?: string; appName: string; sdkVersion: string };
  useVideoUrlDefault: boolean;
}

export interface XlConfig {
  rootFolderId: string;
  loginType: "user" | "refresh_token";
  username: string;
  password: string;
  refreshToken: string;
  signType: "algorithms" | "captcha_sign";
  algorithms: string;
  captchaSign: string;
  timestamp: string;
  captchaToken: string;
  creditKey: string;
  deviceId: string;
  clientId: string;
  clientSecret: string;
  clientVersion: string;
  packageName: string;
  userAgent: string;
  downloadUserAgent: string;
  useVideoUrl: boolean;
  space: string;
  safePassword: string;
  removeWay: "trash" | "delete";
}

const FOLDER = "drive#folder";
const FILE = "drive#file";
const RESUMABLE = "UPLOAD_TYPE_RESUMABLE";
const LIST_FILTERS = `{"phase":{"eq":"PHASE_TYPE_COMPLETE"},"trashed":{"eq":false}}`;
/** Files up to this size are buffered so their GCID can be sent (enables 秒传). */
const SMALL = 16 * 1024 * 1024;
const PART_SIZE = 16 * 1024 * 1024;

interface XlFile {
  kind: string;
  id: string;
  name: string;
  size: string;
  web_content_link?: string;
  created_time?: string;
  modified_time?: string;
  thumbnail_link?: string;
  hash?: string;
  medias?: { link?: { url?: string } }[];
  space?: string;
  folder_type?: string;
}

interface TokenResp {
  token_type: string;
  access_token: string;
  refresh_token: string;
  expires_in: number;
  sub?: string;
  user_id?: string;
}

interface Session {
  id: string;
  type: string;
  access: string;
  userId: string;
  rt: string;
  prevRt?: string;
  exp: number;
}

interface UploadTask {
  upload_type: string;
  resumable?: { params: S3Params };
}

type Query = Record<string, string | string[]>;
interface Req {
  path?: Record<string, string>;
  query?: Query;
  body?: unknown;
  headers?: Record<string, string>;
}

/** Error carrying Xunlei's `error_code` / `error` so callers can react to them. */
class XlError extends DriverError {
  constructor(
    readonly xlCode: number,
    readonly xlError: string,
    desc: string,
  ) {
    super(mapCode(xlCode, xlError), `error_code=${xlCode} error=${xlError} ${desc}`.trim());
  }
}

function mapCode(code: number, error: string): DriverErrorCode {
  if (code === 4122 || code === 4121 || code === 16 || code === 9) return "UNAUTHORIZED";
  if (code === 10) return "RATE_LIMITED";
  if (error.includes("not_found")) return "NOT_FOUND";
  if (error.includes("already_exist")) return "ALREADY_EXISTS";
  return "UPSTREAM";
}

/** Same as OpenList's GetAction: `METHOD:/url/path` (path params left as templates). */
function action(method: string, url: string): string {
  return method + ":" + (/:\/\/[^/]+((\/[^/\s?#]+)*)/.exec(url)?.[1] ?? "");
}

async function deviceSign(deviceId: string, packageName: string, appId: string, appKey: string): Promise<string> {
  return `div101.${deviceId}${await md5Hex(await sha1Hex(deviceId + packageName + appId + appKey))}`;
}

const parseTime = (s?: string) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? undefined : t;
};

export function configFields(p: Profile): ConfigField[] {
  const f: ConfigField[] = [
    { key: "rootFolderId", label: "Root folder id", type: "string", default: "" },
    {
      key: "loginType",
      label: "Login type",
      type: "select",
      default: "user",
      options: [
        { label: "Username / password", value: "user" },
        { label: "Refresh token", value: "refresh_token" },
      ],
    },
    { key: "username", label: "Username", type: "string", help: "Required when login type is user (phone / email / account)." },
    { key: "password", label: "Password", type: "password", help: "Required when login type is user." },
    { key: "refreshToken", label: "Refresh token", type: "password", help: "Required when login type is refresh_token. Saved automatically after every login/refresh." },
  ];
  if (p.variant === "browser") f.push({ key: "safePassword", label: "Safe password", type: "password", help: "Super safe box (超级保险箱) password; leave empty if unused." });
  f.push(
    {
      key: "signType",
      label: "Sign type",
      type: "select",
      default: "algorithms",
      options: [
        { label: "algorithms", value: "algorithms" },
        { label: "captcha_sign", value: "captcha_sign" },
      ],
    },
    { key: "algorithms", label: "Algorithms", type: "text", default: p.algorithms.join(","), help: "Comma separated salts used to compute captcha_sign (sign type algorithms)." },
    { key: "captchaSign", label: "Captcha sign", type: "string", help: "Fixed captcha_sign (sign type captcha_sign)." },
    { key: "timestamp", label: "Timestamp", type: "string", help: "Timestamp that belongs to the fixed captcha_sign." },
    { key: "captchaToken", label: "Captcha token", type: "password", help: "Optional initial captcha token (e.g. after passing a verification page)." },
  );
  if (p.coreLogin) {
    f.push({
      key: "creditKey",
      label: "Credit key",
      type: "password",
      help: "Credit key (信任密钥) returned when a login needs verification: open the review URL from the error, verify, then paste the creditkey here and save.",
    });
  }
  f.push(
    { key: "deviceId", label: "Device id", type: "string", default: "", help: "Generated and saved automatically when empty." },
    { key: "clientId", label: "Client id", type: "string", required: true, default: p.clientId },
    { key: "clientSecret", label: "Client secret", type: "password", required: true, default: p.clientSecret },
    { key: "clientVersion", label: "Client version", type: "string", required: true, default: p.clientVersion },
    { key: "packageName", label: "Package name", type: "string", required: true, default: p.packageName },
    { key: "userAgent", label: "User agent", type: "string", default: p.userAgent, help: p.userAgent ? undefined : "Leave empty to build one from the device id." },
    { key: "downloadUserAgent", label: "Download user agent", type: "string", default: p.downloadUserAgent },
    { key: "useVideoUrl", label: "Use video url", type: "boolean", default: p.useVideoUrlDefault, help: "Prefer the transcoded video link over the download link." },
  );
  if (p.variant === "thunder") f.push({ key: "space", label: "Space", type: "string", default: "", help: "device id for remote device" });
  if (p.variant === "browser") {
    f.push({
      key: "removeWay",
      label: "Remove way",
      type: "select",
      required: true,
      default: "trash",
      options: [
        { label: "trash", value: "trash" },
        { label: "delete", value: "delete" },
      ],
    });
  }
  return f;
}

export function xunleiPlugin(p: Profile): DriverPlugin<XlConfig> {
  const FILES = p.apiUrl + "/files";
  return {
    manifest: {
      name: p.name,
      displayName: p.displayName,
      version: "1.0.0",
      sdk: 1,
      description: p.description,
      openlist: p.openlist,
      capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
      defaultDownloadMode: "proxy",
      config: configFields(p),
    },

    create(ctx: DriverContext<XlConfig>): Driver {
      const c = ctx.config;
      const browser = p.variant === "browser";
      let deviceId = "";
      let xSign = "";
      let identity = "";
      let inflight: Promise<Session> | null = null;

      const clientId = () => c.clientId || p.clientId;
      const clientSecret = () => c.clientSecret || p.clientSecret;
      const clientVersion = () => c.clientVersion || p.clientVersion;
      const packageName = () => c.packageName || p.packageName;
      const downloadUA = () => c.downloadUserAgent || p.downloadUserAgent;

      function userAgent(userId: string): string {
        if (c.userAgent) return c.userAgent;
        if (p.variant === "thunderx") {
          return (
            `ANDROID-${p.packageName}/${p.clientVersion} protocolVersion/200 accesstype/ clientid/${p.clientId} clientversion/${p.clientVersion} ` +
            `action_type/ networktype/WIFI sessionid/ deviceid/${deviceId} providername/NONE devicesign/${xSign} refresh_token/ ` +
            `sdkversion/${p.sdkVersion} datetime/${Date.now()} usrno/${userId} appname/${p.packageName} session_origin/ grant_type/ appid/ ` +
            `clientip/ devicename/Xiaomi_M2004j7ac osversion/13 platformversion/10 accessmode/ devicemodel/M2004J7AC `
          );
        }
        if (browser) {
          return (
            `ANDROID-${packageName()}/${clientVersion()} networkType/WIFI appid/${p.appId} deviceName/Xiaomi_M2004j7ac deviceModel/M2004J7AC ` +
            `OSVersion/13 protocolVersion/301 platformversion/10 sdkVersion/${p.sdkVersion} Oauth2Client/0.9 (Linux 4_9_337-perf-sn-uotan-gd9d488809c3d) (JAVA 0) `
          );
        }
        return p.userAgent;
      }

      function buildUrl(url: string, r: Req): string {
        let u = url;
        for (const [k, v] of Object.entries(r.path ?? {})) u = u.replace(`{${k}}`, encodeURIComponent(v));
        if (r.query) {
          const qs = new URLSearchParams();
          for (const [k, v] of Object.entries(r.query)) for (const x of Array.isArray(v) ? v : [v]) qs.append(k, x);
          const s = qs.toString();
          if (s) u += "?" + s;
        }
        return u;
      }

      /** OpenList's Common.Request: base headers, no authorization; body error check. */
      async function raw<T = any>(url: string, method: string, r: Req, userId = ""): Promise<T> {
        const headers: Record<string, string> = {
          "user-agent": userAgent(userId),
          accept: "application/json;charset=UTF-8",
          "x-device-id": deviceId,
          "x-client-id": clientId(),
          "x-client-version": clientVersion(),
          ...r.headers,
        };
        let body: string | undefined;
        if (r.body !== undefined) {
          headers["content-type"] = "application/json";
          body = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
        }
        const res = await ctx.fetch(buildUrl(url, r), { method, headers, body });
        const text = await res.text();
        let data: any;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
          throw new DriverError("UPSTREAM", `invalid response: ${text.slice(0, 200)}`);
        }
        if (data && typeof data === "object") {
          const code = Number(data.error_code ?? 0) || 0;
          const error = typeof data.error === "string" ? data.error : "";
          const desc = typeof data.error_description === "string" ? data.error_description : "";
          const isError = !(p.coreLogin && error === "success") && (code !== 0 || error !== "" || desc !== "");
          if (isError) {
            if (p.coreLogin && error === "review_panel") throw await reviewError(data);
            throw new XlError(code, error, desc);
          }
        }
        if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
        return data as T;
      }

      async function reviewError(data: { creditkey?: string; reviewurl?: string }): Promise<DriverError> {
        const sign = await deviceSign(deviceId, packageName(), p.appId, p.appKey);
        const review = { creditkey: data.creditkey ?? "", reviewurl: (data.reviewurl ?? "") + "&deviceid=" + sign, deviceid: sign, devicesign: sign };
        return new DriverError(
          "UNAUTHORIZED",
          `This login requires verification. Open reviewurl, complete the verification, then put creditkey into "Credit key" and save: ${JSON.stringify(review)}`,
        );
      }

      // ---------------------------------------------------------------- captcha

      async function captchaSign(): Promise<{ timestamp: string; sign: string }> {
        if (c.signType === "captcha_sign") return { timestamp: c.timestamp, sign: c.captchaSign };
        const algorithms = (c.algorithms || p.algorithms.join(",")).split(",");
        const timestamp = String(Date.now());
        let str = clientId() + clientVersion() + packageName() + deviceId + timestamp;
        for (const a of algorithms) str = await md5Hex(str + a);
        return { timestamp, sign: "1." + str };
      }

      const currentCaptcha = async () => (await ctx.state.get<string>("captcha_token")) ?? c.captchaToken?.trim() ?? "";

      async function refreshCaptcha(act: string, meta: Record<string, string>): Promise<void> {
        const r = await raw<{ captcha_token?: string; expires_in?: number; url?: string }>(p.xluserUrl + "/shield/captcha/init", "POST", {
          body: { action: act, captcha_token: await currentCaptcha(), client_id: clientId(), device_id: deviceId, meta, redirect_uri: p.redirectUri },
        });
        if (r.url) throw new DriverError("UNAUTHORIZED", `need verify: open ${r.url} , then put the resulting captcha token into "Captcha token"`);
        if (!r.captcha_token) throw new DriverError("UPSTREAM", "empty captchaToken");
        await ctx.state.set("captcha_token", r.captcha_token, r.expires_in && r.expires_in > 60 ? r.expires_in : undefined);
      }

      async function captchaAtLogin(act: string, userId: string): Promise<void> {
        const { timestamp, sign } = await captchaSign();
        await refreshCaptcha(act, { client_version: clientVersion(), package_name: packageName(), user_id: userId, timestamp, captcha_sign: sign });
      }

      async function captchaInLogin(act: string, username: string): Promise<void> {
        const len = new TextEncoder().encode(username).length;
        const meta: Record<string, string> = /\w+([-+.]\w+)*@\w+([-.]\w+)*\.\w+([-.]\w+)*/.test(username)
          ? { email: username }
          : len >= 11 && len <= 18
            ? { phone_number: username }
            : { username };
        await refreshCaptcha(act, meta);
      }

      // ---------------------------------------------------------------- auth

      async function refreshToken(rt: string): Promise<TokenResp> {
        const r = await raw<TokenResp>(p.xluserUrl + "/auth/token", "POST", {
          body: { grant_type: "refresh_token", refresh_token: rt, client_id: clientId(), client_secret: clientSecret() },
        });
        if (!r.refresh_token) throw new DriverError("UNAUTHORIZED", "refresh token is empty");
        return r;
      }

      async function login(): Promise<TokenResp> {
        if (!c.username || !c.password) throw new DriverError("INVALID_CONFIG", "username and password are required for login type user");
        if (!p.coreLogin) {
          const url = p.xluserUrl + "/auth/signin";
          await captchaInLogin(action("POST", url), c.username);
          return raw<TokenResp>(url, "POST", {
            body: { captcha_token: await currentCaptcha(), client_id: clientId(), client_secret: clientSecret(), username: c.username, password: c.password },
          });
        }
        const cl = p.coreLogin;
        const core = await raw<{ sessionID?: string }>(cl.url, "POST", {
          headers: { "user-agent": cl.userAgent },
          body: {
            protocolVersion: "301",
            sequenceNo: cl.sequenceNo,
            platformVersion: "10",
            isCompressed: "0",
            appid: p.appId,
            clientVersion: cl.clientVersion ?? clientVersion(),
            peerID: "00000000000000000000000000000000",
            appName: cl.appName,
            sdkVersion: cl.sdkVersion,
            devicesign: await deviceSign(deviceId, packageName(), p.appId, p.appKey),
            netWorkType: "WIFI",
            providerName: "NONE",
            deviceModel: "M2004J7AC",
            deviceName: "Xiaomi_M2004j7ac",
            OSVersion: "12",
            creditkey: c.creditKey ?? "",
            hl: "zh-CN",
            userName: c.username,
            passWord: c.password,
            verifyKey: "",
            verifyCode: "",
            isMd5Pwd: "0",
          },
        });
        if (!core.sessionID) throw new DriverError("UNAUTHORIZED", "login failed: empty session id");
        const url = p.xluserUrl + "/auth/signin/token";
        await captchaInLogin(action("POST", url), c.username);
        const t = await raw<TokenResp>(url, "POST", {
          body: { client_id: clientId(), client_secret: clientSecret(), provider: "access_end_point_token", signin_token: core.sessionID },
        });
        if (c.creditKey) await ctx.saveConfig({ creditKey: "" });
        return t;
      }

      async function loadSession(): Promise<Session | null> {
        const s = await ctx.state.get<Session>("session");
        if (!s || s.id !== identity) return null;
        // An admin-pasted refresh token that we did not issue invalidates the cached session.
        if (c.loginType === "refresh_token" && c.refreshToken && c.refreshToken !== s.rt && c.refreshToken !== s.prevRt) return null;
        return s;
      }

      async function saveSession(t: TokenResp, prev: Session | null): Promise<Session> {
        if (!t.access_token) throw new DriverError("UNAUTHORIZED", "login failed: empty access token");
        const s: Session = {
          id: identity,
          type: t.token_type || "Bearer",
          access: t.access_token,
          userId: t.user_id || t.sub || "",
          rt: t.refresh_token,
          prevRt: prev?.rt ?? c.refreshToken,
          exp: Date.now() + Math.max(60, (t.expires_in || 3600) - 120) * 1000,
        };
        await ctx.state.set("session", s);
        if (t.refresh_token && t.refresh_token !== c.refreshToken) await ctx.saveConfig({ refreshToken: t.refresh_token });
        if (browser && c.safePassword) await ctx.state.delete("space_token");
        return s;
      }

      function relogin(prev: Session | null): Promise<Session> {
        inflight ??= (async () => {
          const rt = prev?.rt || c.refreshToken;
          if (rt) {
            try {
              return await saveSession(await refreshToken(rt), prev);
            } catch (e) {
              if (c.loginType === "refresh_token") throw e;
            }
          }
          if (c.loginType === "refresh_token") throw new DriverError("INVALID_CONFIG", "refresh token is required for login type refresh_token");
          return saveSession(await login(), prev);
        })().finally(() => (inflight = null));
        return inflight;
      }

      async function session(): Promise<Session> {
        const s = await loadSession();
        return s && s.exp > Date.now() ? s : relogin(s);
      }

      async function spaceToken(s: Session): Promise<string> {
        if (!browser || !c.safePassword) return "";
        const cached = await ctx.state.get<string>("space_token");
        if (cached) return cached;
        return fetchSpaceToken(s);
      }

      async function fetchSpaceToken(s: Session): Promise<string> {
        const r = await raw<{ token?: string }>(
          p.xluserUrl + "/password/check",
          "POST",
          {
            headers: { authorization: `${s.type} ${s.access}`, "x-captcha-token": await currentCaptcha() },
            body: { scene: "box", password: await md5Hex(c.safePassword) },
          },
          s.userId,
        );
        if (!r.token) throw new DriverError("UNAUTHORIZED", "SafePassword is incorrect");
        await ctx.state.set("space_token", r.token, 3600);
        return r.token;
      }

      /** OpenList's XunLeiCommon.Request: authorization + captcha token, one recovery retry. */
      async function api<T = any>(url: string, method: string, r: Req = {}, retried = false): Promise<T> {
        const s = await session();
        const headers: Record<string, string> = { authorization: `${s.type} ${s.access}`, "x-captcha-token": await currentCaptcha() };
        if (browser) headers["x-space-authorization"] = await spaceToken(s);
        try {
          return await raw<T>(url, method, { ...r, headers: { ...headers, ...r.headers } }, s.userId);
        } catch (e) {
          if (!(e instanceof XlError) || retried) throw e;
          const code = e.xlCode;
          if (code === 4122 || code === 4121 || code === 10 || code === 16) {
            await relogin(s);
          } else if (code === 9 && !browser) {
            await captchaAtLogin(action(method, url), s.userId);
          } else if (browser && e.xlError === "space_token_invalid") {
            await fetchSpaceToken(s);
          } else if (browser && e.xlError === "captcha_invalid") {
            await captchaAtLogin(action(method, url), s.userId);
          } else {
            throw e;
          }
          return api<T>(url, method, r, true);
        }
      }

      // ---------------------------------------------------------------- files

      const space = (o: Obj): string => (browser ? String(o.extra?.space ?? "") : c.space ?? "");
      const id = (o: Obj) => o.id ?? "";

      function toObj(f: XlFile): Obj {
        const isDir = f.kind === FOLDER;
        return {
          id: f.id,
          name: f.name,
          size: Number(f.size) || 0,
          isDir,
          modified: parseTime(f.modified_time),
          created: parseTime(f.created_time),
          mime: isDir ? undefined : mimeFromName(f.name),
          thumb: f.thumbnail_link || undefined,
          hash: f.hash ? { gcid: f.hash } : undefined,
          extra: browser ? { space: f.space ?? "" } : undefined,
        };
      }

      function listQuery(dir: Obj, pageToken: string): Query {
        if (browser) {
          return {
            parent_id: id(dir),
            page_token: pageToken,
            space: space(dir),
            filters: `{"trashed":{"eq":false}}`,
            with: "url",
            with_audit: "true",
            thumbnail_size: "SIZE_LARGE",
          };
        }
        const q: Query = {
          space: p.variant === "thunder" ? (c.space ?? "") : "",
          __type: "drive",
          refresh: "true",
          __sync: "true",
          parent_id: id(dir),
          page_token: pageToken,
          with_audit: "true",
          limit: "100",
          filters: LIST_FILTERS,
        };
        if (p.variant === "thunder" && c.space) q.with = ["withCategoryDiskMountPath", "withCategoryDriveCachePath", "withCategoryHistoryDownloadPath", "withReadOnlyFS"];
        return q;
      }

      async function createTask(dir: Obj, name: string, size: number, hash: string): Promise<UploadTask> {
        const body: Record<string, unknown> = { kind: FILE, parent_id: id(dir), name, size, hash, upload_type: RESUMABLE };
        if (p.variant !== "thunderx") body.space = space(dir);
        return api<UploadTask>(FILES, "POST", { body });
      }

      const resumable = (t: UploadTask) => (t.upload_type === RESUMABLE && t.resumable ? t.resumable.params : null);

      async function uploadStream(params: S3Params, stream: ReadableStream<Uint8Array>): Promise<void> {
        const uploadId = await s3CreateMultipart(ctx.fetch, params);
        try {
          const parts: { partNumber: number; etag: string }[] = [];
          for await (const chunk of chunkStream(stream, PART_SIZE)) {
            const partNumber = parts.length + 1;
            parts.push({ partNumber, etag: await s3UploadPart(ctx.fetch, params, uploadId, partNumber, chunk) });
          }
          await s3CompleteMultipart(ctx.fetch, params, uploadId, parts);
        } catch (e) {
          await s3AbortMultipart(ctx.fetch, params, uploadId).catch(() => {});
          throw e;
        }
      }

      interface MpState {
        params: S3Params | null;
        uploadId: string;
      }

      const driver: Driver = {
        async init() {
          if (c.loginType === "refresh_token" ? !c.refreshToken : !c.username || !c.password) {
            throw new DriverError("INVALID_CONFIG", c.loginType === "refresh_token" ? "refresh token is required" : "username and password are required");
          }
          const seed = c.loginType === "refresh_token" ? c.refreshToken : c.username + c.password;
          deviceId = p.variant === "thunderx" ? (c.deviceId?.length === 32 ? c.deviceId : await md5Hex(seed)) : c.deviceId || (await md5Hex(seed));
          if (deviceId !== c.deviceId) await ctx.saveConfig({ deviceId });
          if (p.variant === "thunderx") xSign = await deviceSign(deviceId, p.packageName, "1", "appkey");
          const sign = c.signType === "captcha_sign" ? c.captchaSign + c.timestamp : c.algorithms;
          identity = await md5Hex(
            [c.loginType, c.loginType === "user" ? c.username + c.password : "", sign, deviceId, clientId(), clientSecret(), clientVersion(), packageName()].join("\n"),
          );
          const s = await session();
          if (browser && c.safePassword) await spaceToken(s);
        },

        async root() {
          return { id: c.rootFolderId ?? "", name: "", size: 0, isDir: true, extra: browser ? { space: "" } : undefined };
        },

        async list(dir) {
          const out: Obj[] = [];
          let pageToken = "";
          do {
            const r = await api<{ files?: XlFile[]; next_page_token?: string }>(FILES, "GET", { query: listQuery(dir, pageToken) });
            for (const f of r.files ?? []) {
              // Xunlei returns a duplicate "迅雷云盘" root entry inside sub folders.
              if (browser && f.folder_type === "DEFAULT_ROOT" && !f.id && !f.space && id(dir) !== "") continue;
              out.push(toObj(f));
            }
            pageToken = r.next_page_token ?? "";
          } while (pageToken);
          return out;
        },

        async link(file) {
          const query: Query = browser
            ? { _magic: "2021", space: space(file), thumbnail_size: "SIZE_LARGE", with: "url" }
            : p.variant === "thunder"
              ? { space: c.space ?? "" }
              : {};
          const f = await api<XlFile>(FILES + "/{fileID}", "GET", { path: { fileID: id(file) }, query });
          let url = f.web_content_link ?? "";
          if (c.useVideoUrl) {
            const media = f.medias?.find((m) => m.link?.url);
            if (media?.link?.url) url = media.link.url;
          }
          if (!url) throw new DriverError("UPSTREAM", "no download link returned");
          return { url, headers: { "User-Agent": downloadUA() } };
        },

        async mkdir(parent, name) {
          const body: Record<string, unknown> = { kind: FOLDER, name, parent_id: id(parent) };
          if (p.variant !== "thunderx") body.space = space(parent);
          await api(FILES, "POST", { body });
        },

        async rename(obj, newName) {
          const r: Req = { path: { fileID: id(obj) }, body: { name: newName } };
          if (p.variant === "thunder") r.body = { name: newName, space: c.space ?? "" };
          if (browser) r.query = { space: space(obj) };
          await api(FILES + "/{fileID}", "PATCH", r);
        },

        async move(obj, dst) {
          await api(FILES + ":batchMove", "POST", batchReq(obj, dst));
        },

        async copy(obj, dst) {
          await api(FILES + ":batchCopy", "POST", batchReq(obj, dst));
        },

        async remove(obj) {
          if (!browser) {
            await api(FILES + "/{fileID}/trash", "PATCH", { path: { fileID: id(obj) }, query: p.variant === "thunder" ? { space: c.space ?? "" } : undefined, body: "{}" });
            return;
          }
          const sp = space(obj);
          const body = { ids: [id(obj)], space: sp };
          if (sp === "") {
            await api(FILES + "/{fileID}/trash", "PATCH", { path: { fileID: id(obj) }, body: "{}" });
          } else if (sp === "SPACE_BROWSER_SAFE" || sp === "SPACE_SAFE" || c.removeWay === "delete") {
            await api(FILES + ":batchDelete", "POST", { body });
          } else {
            await api(FILES + ":batchTrash", "POST", { body });
          }
        },

        async put(dir, file) {
          if (file.size < 0 || file.size <= SMALL) {
            const data = new Uint8Array(await new Response(file.stream).arrayBuffer());
            if (data.byteLength <= SMALL) {
              const params = resumable(await createTask(dir, file.name, data.byteLength, await gcid(data)));
              if (params) await s3PutObject(ctx.fetch, params, data);
              return;
            }
            const params = resumable(await createTask(dir, file.name, data.byteLength, ""));
            if (params) await uploadStream(params, new Response(data).body!);
            return;
          }
          const params = resumable(await createTask(dir, file.name, file.size, ""));
          if (!params) {
            await file.stream.cancel();
            return;
          }
          await uploadStream(params, file.stream);
        },

        // uploadId = key of an MpState record in ctx.state (keeps the storage credentials server-side).
        multipart: {
          async init(dir, name, size) {
            const params = resumable(await createTask(dir, name, size, ""));
            const key = crypto.randomUUID();
            const st: MpState = { params, uploadId: params ? await s3CreateMultipart(ctx.fetch, params) : "" };
            await ctx.state.set(`mp:${key}`, st, 86400);
            return { uploadId: key, partSize: PART_SIZE };
          },
          async part(_dir, _name, key, partNumber, body) {
            const st = await ctx.state.get<MpState>(`mp:${key}`);
            if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
            if (!st.params) {
              await body.cancel();
              return { etag: String(partNumber) };
            }
            const data = new Uint8Array(await new Response(body).arrayBuffer());
            return { etag: await s3UploadPart(ctx.fetch, st.params, st.uploadId, partNumber, data) };
          },
          async complete(_dir, _name, key, parts) {
            const st = await ctx.state.get<MpState>(`mp:${key}`);
            if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
            if (st.params) await s3CompleteMultipart(ctx.fetch, st.params, st.uploadId, parts);
            await ctx.state.delete(`mp:${key}`);
          },
          async abort(_dir, _name, key) {
            const st = await ctx.state.get<MpState>(`mp:${key}`);
            if (st?.params) await s3AbortMultipart(ctx.fetch, st.params, st.uploadId).catch(() => {});
            await ctx.state.delete(`mp:${key}`);
          },
        },
      };

      function batchReq(obj: Obj, dst: Obj): Req {
        if (browser) {
          return {
            query: { _from: space(obj) },
            body: { to: { parent_id: id(dst), space: space(dst) }, space: space(obj), ids: [id(obj)] },
          };
        }
        const body: Record<string, unknown> = { to: { parent_id: id(dst) }, ids: [id(obj)] };
        if (p.variant === "thunder") body.space = c.space ?? "";
        return { body };
      }

      return driver;
    },
  };
}
