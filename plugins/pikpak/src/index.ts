/**
 * PikPak driver, ported from OpenList's `pikpak`. Id-based.
 *
 * Auth: refresh token (preferred) or username/password. Every API call carries a
 * captcha token obtained from /v1/shield/captcha/init with a captcha_sign computed by
 * chained MD5 over the platform's algorithm salts.
 */
import { DriverError, chunkStream, defineDriver, errorFromStatus, md5Hex, mimeFromName, sha1Hex, sizedBody, type Driver, type Obj } from "@cf-pan/sdk";
import { gcid } from "./gcid";
import { ossAbortMultipart, ossCompleteMultipart, ossInitMultipart, ossPutObject, ossUploadPart, type OssTarget } from "./oss";

interface Config {
  rootFolderId: string;
  username: string;
  password: string;
  platform: "android" | "web" | "pc";
  refreshToken: string;
  captchaToken: string;
  deviceId: string;
  disableMediaLink: boolean;
  skipVerification: boolean;
}

const API = "https://api-drive.mypikpak.net/drive/v1";
const USER = "https://user.mypikpak.net/v1";
const OSS_UA = "aliyun-sdk-android/2.9.13(Linux/Android 14/M2004j7ac;UKQ1.231108.001)";
const BASE_UA = "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
/** Files up to this size are buffered to compute their GCID and sent with a single PutObject (as OpenList does). */
const SMALL = 10 * 1024 * 1024;
const PART_SIZE = 16 * 1024 * 1024;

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

interface PkFile {
  id: string;
  kind: string;
  name: string;
  created_time?: string;
  modified_time?: string;
  hash?: string;
  size?: string;
  thumbnail_link?: string;
  web_content_link?: string;
  medias?: { link?: { url?: string } }[];
}

interface S3Params {
  access_key_id: string;
  access_key_secret: string;
  bucket: string;
  endpoint: string;
  key: string;
  security_token: string;
}

interface Session {
  id: string;
  access: string;
  userId: string;
  rt: string;
  prevRt?: string;
  exp: number;
}

interface MpState {
  target: OssTarget | null;
  key: string;
  uploadId: string;
}

class PkError extends DriverError {
  constructor(
    readonly pkCode: number,
    error: string,
    desc: string,
  ) {
    super(
      pkCode === 4122 || pkCode === 4121 || pkCode === 16 || pkCode === 9 ? "UNAUTHORIZED" : pkCode === 10 ? "RATE_LIMITED" : error.includes("not_found") ? "NOT_FOUND" : "UPSTREAM",
      pkCode === 10 && desc ? desc : `error_code=${pkCode} error=${error} ${desc}`.trim(),
    );
  }
}

const action = (method: string, url: string) => method + ":" + (/:\/\/[^/]+((\/[^/\s?#]+)*)/.exec(url)?.[1] ?? "");
const parseTime = (s?: string) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? undefined : t;
};

/** OpenList's normalizeUploadEndpoint: PikPak upload gateways map to the mypikpak.com OSS endpoint. */
function normalizeUploadEndpoint(endpoint: string, bucket: string): string {
  let u: URL;
  try {
    u = new URL(endpoint.includes("://") ? endpoint : "https://" + endpoint);
  } catch {
    return endpoint;
  }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password || u.port || (u.pathname !== "" && u.pathname !== "/") || u.search || u.hash) {
    return endpoint;
  }
  let host = u.hostname.toLowerCase().replace(/\.$/, "");
  if (bucket && host.startsWith(bucket.toLowerCase() + ".")) host = host.slice(bucket.length + 1);
  if (host !== "mypikpak.com" && host !== "mypikpak.net") {
    const i = host.indexOf(".");
    const gateway = i < 0 ? host : host.slice(0, i);
    const domain = i < 0 ? "" : host.slice(i + 1);
    if (!gateway.startsWith("upload-") || gateway === "upload-" || (domain !== "mypikpak.com" && domain !== "mypikpak.net")) return endpoint;
  }
  return "https://mypikpak.com";
}

export default defineDriver<Config>({
  manifest: {
    name: "pikpak",
    displayName: "PikPak",
    version: "1.0.0",
    sdk: 1,
    description: "PikPak cloud drive.",
    openlist: ["PikPak"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "" },
      { key: "username", label: "Username", type: "string", help: "Needed when no refresh token is given (and to re-login when it expires)." },
      { key: "password", label: "Password", type: "password" },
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
      {
        key: "refreshToken",
        label: "Refresh token",
        type: "password",
        default: "",
        help: "Recommended: password login often requires a browser captcha. Copy it from a logged-in mypikpak.com session; it is updated automatically.",
      },
      { key: "captchaToken", label: "Captcha token", type: "password", default: "", help: "Captcha token obtained after passing the verification page (used for password login)." },
      { key: "deviceId", label: "Device id", type: "string", default: "", help: "Generated and saved automatically when empty." },
      { key: "disableMediaLink", label: "Disable media link", type: "boolean", default: true },
      {
        key: "skipVerification",
        label: "Skip verification",
        type: "boolean",
        default: false,
        help: "ignore the human verification URL returned by the captcha API instead of failing; enabling this may trigger PikPak risk control",
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const pf = PLATFORMS[c.platform] ?? PLATFORMS.web;
    let deviceId = "";
    let uaDevice = "";
    let uaSign = "";
    let identity = "";
    let inflight: Promise<Session> | null = null;

    function userAgent(userId: string): string {
      if (c.platform !== "android") return pf.userAgent!;
      const app = pf.packageName;
      return (
        `ANDROID-${app}/${pf.clientVersion} protocolVersion/200 accesstype/ clientid/${pf.clientId} clientversion/${pf.clientVersion} action_type/ ` +
        `networktype/WIFI sessionid/ deviceid/${uaDevice} providername/NONE devicesign/${uaSign} refresh_token/ sdkversion/${pf.sdkVersion} ` +
        `datetime/${Date.now()} usrno/${userId} appname/android-${app} session_origin/ grant_type/ appid/ clientip/ devicename/Xiaomi_M2004j7ac ` +
        `osversion/13 platformversion/10 accessmode/ devicemodel/M2004J7AC `
      );
    }

    const currentCaptcha = async () => (await ctx.state.get<string>("captcha_token")) ?? (c.refreshToken ? "" : c.captchaToken ?? "");

    /** OpenList's PikPak.request: one retry after refreshing the access or captcha token. */
    async function request<T = any>(
      url: string,
      method: string,
      r: { query?: Record<string, string>; body?: unknown } = {},
      auth: Session | null = null,
      retried = false,
    ): Promise<T> {
      const s = auth ?? (await session());
      const headers: Record<string, string> = {
        "user-agent": userAgent(s?.userId ?? ""),
        "x-device-id": deviceId,
        "x-captcha-token": await currentCaptcha(),
      };
      if (s?.access) headers.authorization = "Bearer " + s.access;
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
      if (code !== 0) {
        const err = new PkError(code, String(data.error ?? ""), String(data.error_description ?? ""));
        const internal = url.includes("/v1/auth/") || url.includes("/v1/shield/captcha/");
        if (retried || internal || !s) throw err;
        if (code === 4122 || code === 4121 || code === 16) {
          return request<T>(url, method, r, await relogin(s), true);
        }
        if (code === 9) {
          await captchaAtLogin(action(method, url), s.userId, s);
          return request<T>(url, method, r, s, true);
        }
        throw err;
      }
      if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
      return data as T;
    }

    async function captchaSign(): Promise<{ timestamp: string; sign: string }> {
      const timestamp = String(Date.now());
      let str = pf.clientId + pf.clientVersion + pf.packageName + deviceId + timestamp;
      for (const a of pf.algorithms) str = await md5Hex(str + a);
      return { timestamp, sign: "1." + str };
    }

    async function refreshCaptcha(act: string, meta: Record<string, string>, auth: Session | null): Promise<void> {
      const r = await request<{ captcha_token?: string; expires_in?: number; url?: string }>(
        USER + "/shield/captcha/init",
        "POST",
        {
          query: { client_id: pf.clientId },
          body: {
            action: act,
            captcha_token: await currentCaptcha(),
            client_id: pf.clientId,
            device_id: deviceId,
            meta,
            redirect_uri: "xlaccsdk01://xbase.cloud/callback?state=harbor",
          },
        },
        auth ?? { id: "", access: "", userId: "", rt: "", exp: 0 },
      );
      if (r.url && !c.skipVerification) {
        throw new DriverError("UNAUTHORIZED", `need verify: open ${r.url} , then put the captcha token into "Captcha token" (or use a refresh token)`);
      }
      await ctx.state.set("captcha_token", r.captcha_token ?? "", r.expires_in && r.expires_in > 60 ? r.expires_in : undefined);
    }

    async function captchaAtLogin(act: string, userId: string, auth: Session | null): Promise<void> {
      const { timestamp, sign } = await captchaSign();
      await refreshCaptcha(act, { client_version: pf.clientVersion, package_name: pf.packageName, user_id: userId, timestamp, captcha_sign: sign }, auth);
    }

    async function captchaInLogin(act: string, username: string): Promise<void> {
      const len = new TextEncoder().encode(username).length;
      const meta: Record<string, string> = /\w+([-+.]\w+)*@\w+([-.]\w+)*\.\w+([-.]\w+)*/.test(username)
        ? { email: username }
        : len >= 11 && len <= 18
          ? { phone_number: username }
          : { username };
      const { timestamp, sign } = await captchaSign();
      await refreshCaptcha(act, { ...meta, client_version: pf.clientVersion, package_name: pf.packageName, timestamp, captcha_sign: sign }, null);
    }

    async function authCall(url: string, body: Record<string, string>, ua: string): Promise<{ access_token?: string; refresh_token?: string; sub?: string; expires_in?: number }> {
      const res = await ctx.fetch(`${url}?client_id=${encodeURIComponent(pf.clientId)}`, {
        method: "POST",
        headers: { "user-agent": ua, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let data: any = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        throw errorFromStatus(res.status, text.slice(0, 300));
      }
      const code = Number(data.error_code ?? 0) || 0;
      if (code !== 0) throw new PkError(code, String(data.error ?? ""), String(data.error_description ?? ""));
      if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
      return data;
    }

    async function login() {
      if (!c.username || !c.password) throw new DriverError("INVALID_CONFIG", "username or password is empty");
      const url = USER + "/auth/signin";
      await captchaInLogin(action("POST", url), c.username);
      const r = await authCall(
        url,
        { captcha_token: await currentCaptcha(), client_id: pf.clientId, client_secret: pf.clientSecret, username: c.username, password: c.password },
        BASE_UA,
      );
      if (!r.access_token || !r.refresh_token) throw new DriverError("UNAUTHORIZED", "login failed: server returned empty tokens");
      return r;
    }

    async function refreshToken(rt: string) {
      try {
        const r = await authCall(USER + "/auth/token", { client_id: pf.clientId, client_secret: pf.clientSecret, grant_type: "refresh_token", refresh_token: rt }, "");
        if (!r.access_token || !r.refresh_token) throw new DriverError("UNAUTHORIZED", "refresh failed: server returned empty tokens");
        return r;
      } catch (e) {
        if (e instanceof PkError && e.pkCode === 4126) {
          if (!c.username || !c.password) throw new DriverError("UNAUTHORIZED", "refresh_token invalid, please re-provide refresh_token");
          return login();
        }
        throw e;
      }
    }

    async function loadSession(): Promise<Session | null> {
      const s = await ctx.state.get<Session>("session");
      if (!s || s.id !== identity) return null;
      if (c.refreshToken && c.refreshToken !== s.rt && c.refreshToken !== s.prevRt) return null;
      return s;
    }

    function relogin(prev: Session | null): Promise<Session> {
      inflight ??= (async () => {
        const rt = prev?.rt || c.refreshToken;
        const t = rt ? await refreshToken(rt) : await login();
        const s: Session = {
          id: identity,
          access: t.access_token!,
          userId: t.sub ?? "",
          rt: t.refresh_token!,
          prevRt: prev?.rt ?? c.refreshToken,
          exp: Date.now() + Math.max(60, (t.expires_in || 3600) - 120) * 1000,
        };
        await ctx.state.set("session", s);
        if (s.rt !== c.refreshToken) await ctx.saveConfig({ refreshToken: s.rt });
        return s;
      })().finally(() => (inflight = null));
      return inflight;
    }

    async function session(): Promise<Session> {
      const s = await loadSession();
      return s && s.exp > Date.now() ? s : relogin(s);
    }

    const toObj = (f: PkFile): Obj => {
      const isDir = f.kind === "drive#folder";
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
      };
    };
    const id = (o: Obj) => o.id ?? "";

    async function createTask(dir: Obj, name: string, size: number, hash: string): Promise<{ target: OssTarget; key: string } | null> {
      const r = await request<{ resumable?: { params: S3Params } | null }>(API + "/files", "POST", {
        body: {
          kind: "drive#file",
          name,
          size,
          hash: hash.toUpperCase(),
          upload_type: "UPLOAD_TYPE_RESUMABLE",
          objProvider: { provider: "UPLOAD_TYPE_UNKNOWN" },
          parent_id: id(dir),
          folder_type: "NORMAL",
        },
      });
      // No resumable section: the file was matched by hash (秒传).
      if (!r.resumable) return null;
      const p = r.resumable.params;
      return {
        key: p.key,
        target: {
          endpoint: normalizeUploadEndpoint(p.endpoint, p.bucket),
          bucket: p.bucket,
          accessKeyId: p.access_key_id,
          accessKeySecret: p.access_key_secret,
          securityToken: p.security_token,
          userAgent: OSS_UA,
        },
      };
    }

    const driver: Driver = {
      async init() {
        if (!c.refreshToken && (!c.username || !c.password)) throw new DriverError("INVALID_CONFIG", "provide a refresh token or username and password");
        const userSeed = await md5Hex((c.username ?? "") + (c.password ?? ""));
        deviceId = c.deviceId || (c.username ? userSeed : crypto.randomUUID().replace(/-/g, ""));
        if (deviceId !== c.deviceId) await ctx.saveConfig({ deviceId });
        uaDevice = userSeed;
        uaSign = `div101.${uaDevice}${await md5Hex(await sha1Hex(uaDevice + pf.packageName + "1" + "appkey"))}`;
        identity = await md5Hex([c.platform, c.username ?? "", c.password ?? "", deviceId].join("\n"));
        const s = await session();
        if (!(await ctx.state.get<string>("captcha_token"))) await captchaAtLogin(action("GET", API + "/files"), s.userId, s);
      },

      async root() {
        return { id: c.rootFolderId ?? "", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        let pageToken = "";
        do {
          const r = await request<{ files?: PkFile[]; next_page_token?: string }>(API + "/files", "GET", {
            query: {
              parent_id: id(dir),
              thumbnail_size: "SIZE_LARGE",
              with_audit: "true",
              limit: "100",
              filters: `{"phase":{"eq":"PHASE_TYPE_COMPLETE"},"trashed":{"eq":false}}`,
              page_token: pageToken,
            },
          });
          for (const f of r.files ?? []) out.push(toObj(f));
          pageToken = r.next_page_token ?? "";
        } while (pageToken);
        return out;
      },

      async link(file) {
        const f = await request<PkFile>(`${API}/files/${encodeURIComponent(id(file))}`, "GET", {
          query: { _magic: "2021", usage: c.disableMediaLink ? "FETCH" : "CACHE", thumbnail_size: "SIZE_LARGE" },
        });
        let url = f.web_content_link ?? "";
        if (!c.disableMediaLink && f.medias?.[0]?.link?.url) url = f.medias[0].link.url;
        if (!url) throw new DriverError("UPSTREAM", "no download link returned");
        return { url };
      },

      async mkdir(parent, name) {
        await request(API + "/files", "POST", { body: { kind: "drive#folder", parent_id: id(parent), name } });
      },

      async rename(obj, newName) {
        await request(`${API}/files/${encodeURIComponent(id(obj))}`, "PATCH", { body: { name: newName } });
      },

      async move(obj, dst) {
        await request(API + "/files:batchMove", "POST", { body: { ids: [id(obj)], to: { parent_id: id(dst) } } });
      },

      async copy(obj, dst) {
        await request(API + "/files:batchCopy", "POST", { body: { ids: [id(obj)], to: { parent_id: id(dst) } } });
      },

      async remove(obj) {
        await request(API + "/files:batchTrash", "POST", { body: { ids: [id(obj)] } });
      },

      async put(dir, file) {
        if (file.size < 0 || file.size <= SMALL) {
          const data = new Uint8Array(await new Response(file.stream).arrayBuffer());
          if (data.byteLength <= SMALL) {
            const t = await createTask(dir, file.name, data.byteLength, await gcid(data));
            if (t) await ossPutObject(ctx.fetch, t.target, t.key, data);
            return;
          }
          const t = await createTask(dir, file.name, data.byteLength, "");
          if (t) await uploadMultipart(t.target, t.key, new Response(data).body!);
          return;
        }
        const t = await createTask(dir, file.name, file.size, "");
        if (!t) return void (await file.stream.cancel());
        await uploadMultipart(t.target, t.key, file.stream);
      },

      // uploadId = key of an MpState record in ctx.state (keeps the OSS STS credentials server-side).
      multipart: {
        async init(dir, name, size) {
          const t = await createTask(dir, name, size, "");
          const st: MpState = t ? { target: t.target, key: t.key, uploadId: await ossInitMultipart(ctx.fetch, t.target, t.key) } : { target: null, key: "", uploadId: "" };
          const key = crypto.randomUUID();
          await ctx.state.set(`mp:${key}`, st, 86400);
          return { uploadId: key, partSize: PART_SIZE };
        },
        async part(_dir, _name, key, partNumber, body, size) {
          const st = await ctx.state.get<MpState>(`mp:${key}`);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          if (!st.target) {
            await body.cancel();
            return { etag: String(partNumber) };
          }
          const { body: sized } = await sizedBody(body, size);
          return { etag: await ossUploadPart(ctx.fetch, st.target, st.key, st.uploadId, partNumber, sized) };
        },
        async complete(_dir, _name, key, parts) {
          const st = await ctx.state.get<MpState>(`mp:${key}`);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          if (st.target) await ossCompleteMultipart(ctx.fetch, st.target, st.key, st.uploadId, parts);
          await ctx.state.delete(`mp:${key}`);
        },
        async abort(_dir, _name, key) {
          const st = await ctx.state.get<MpState>(`mp:${key}`);
          if (st?.target) await ossAbortMultipart(ctx.fetch, st.target, st.key, st.uploadId).catch(() => {});
          await ctx.state.delete(`mp:${key}`);
        },
      },
    };

    async function uploadMultipart(target: OssTarget, key: string, stream: ReadableStream<Uint8Array>): Promise<void> {
      const uploadId = await ossInitMultipart(ctx.fetch, target, key);
      try {
        const parts: { partNumber: number; etag: string }[] = [];
        for await (const chunk of chunkStream(stream, PART_SIZE)) {
          const partNumber = parts.length + 1;
          parts.push({ partNumber, etag: await ossUploadPart(ctx.fetch, target, key, uploadId, partNumber, chunk) });
        }
        await ossCompleteMultipart(ctx.fetch, target, key, uploadId, parts);
      } catch (e) {
        await ossAbortMultipart(ctx.fetch, target, key, uploadId).catch(() => {});
        throw e;
      }
    }

    return driver;
  },
});
