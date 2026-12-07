/**
 * 115 Cloud (115网盘) driver using the web/app cookie API. Id-based.
 *
 * Downloads use the encrypted `downurl` API (m115 cipher); the resulting CDN URL is
 * bound to the User-Agent and cookies, so links are always proxied with those headers.
 */
import { DriverError, defineDriver, errorFromStatus, md5Hex, mimeFromName, sha1Hex, toBase64, type Driver, type Obj } from "@cf-pan/sdk";
import { EcdhCipher } from "./ec115";
import { decode, encode, generateKey } from "./m115";
import { ossRequest } from "./oss";

interface Config {
  cookie: string;
  qrcodeToken: string;
  qrcodeSource: string;
  pageSize: number;
  limitRate: number;
  rootFolderId: string;
}

const API_GET_VERSION = "https://appversion.115.com/1/web/1.0/api/chrome";
const API_LOGIN_CHECK = "https://passportapi.115.com/app/1.0/web/1.0/check/sso";
const API_QRCODE_LOGIN = "https://passportapi.115.com/app/1.0/%s/1.0/login/qrcode";
const API_DIR_ADD = "https://webapi.115.com/files/add";
const API_FILE_DELETE = "https://webapi.115.com/rb/delete";
const API_FILE_MOVE = "https://webapi.115.com/files/move";
const API_FILE_COPY = "https://webapi.115.com/files/copy";
const API_FILE_RENAME = "https://webapi.115.com/files/batch_rename";
const API_FILE_LISTS = ["https://webapi.115.com/files", "http://web.api.115.com/files"];
const API_DOWNLOAD = "https://proapi.115.com/app/chrome/downurl";
const API_UPLOAD_INFO = "https://proapi.115.com/app/uploadinfo";
const API_UPLOAD_INIT = "https://uplb.115.com/4.0/initupload.php";
const API_OSS_TOKEN = "https://uplb.115.com/3.0/gettoken.php";

const OSS_ENDPOINT = "cn-shenzhen.oss.aliyuncs.com";
const OSS_USER_AGENT = "aliyun-sdk-android/2.9.1";
const MD5_SALT = "Qclm8MGWUv59TnrR0XPg";
const DEFAULT_APP_VER = "35.6.0.3";
const MAX_DIR_PAGE_LIMIT = 1150;
const PRE_HASH_SIZE = 128 * 1024;

const NOT_LOGIN = new Set([99, 990001, 40101032, 40101035, 40101037]);
const NOT_FOUND = new Set([70005, 231011, 50003, 50015]);
const EXISTS = new Set([20004, 21003]);

/** Map a 115 error code (115driver errMap) to a DriverError. */
function apiError(code: number, body: string): DriverError {
  const msg = `${code ? `code ${code}: ` : ""}${body.slice(0, 300)}`;
  if (NOT_LOGIN.has(code)) return new DriverError("UNAUTHORIZED", msg);
  if (NOT_FOUND.has(code)) return new DriverError("NOT_FOUND", msg);
  if (EXISTS.has(code)) return new DriverError("ALREADY_EXISTS", msg);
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

interface FileInfo {
  cid: string | number;
  fid?: string;
  pid?: string;
  n: string;
  s?: string | number;
  sha?: string;
  pc?: string;
  tp?: string | number;
  t?: string;
  u?: string;
}

/** "2006-01-02 15:04" in Asia/Shanghai (or a unix timestamp) → epoch ms. */
function parseUpdateTime(t: string | undefined, isDir: boolean): number | undefined {
  if (!t) return undefined;
  if (/^\d+$/.test(t)) return Number(t) * 1000;
  if (isDir) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(t);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - 8 * 3600_000 : undefined;
}

function toObj(fi: FileInfo): Obj {
  const isDir = !fi.fid;
  const tp = Number(fi.tp);
  return {
    id: isDir ? String(fi.cid) : fi.fid!,
    name: fi.n,
    size: Number(fi.s) || 0,
    isDir,
    modified: parseUpdateTime(fi.t, isDir),
    created: tp > 0 ? tp * 1000 : undefined,
    mime: isDir ? undefined : mimeFromName(fi.n),
    thumb: (!isDir && fi.u) || undefined,
    hash: fi.sha ? { sha1: fi.sha.toLowerCase() } : undefined,
    extra: { pickCode: fi.pc ?? "" },
  };
}

type Json = Record<string, any> & { _raw: string; _res: Response };

export default defineDriver<Config>({
  manifest: {
    name: "115",
    displayName: "115网盘",
    version: "1.0.0",
    sdk: 1,
    description: "115 Cloud through its web API, logged in with a cookie or a scanned QR code.",
    openlist: ["115 Cloud"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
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
      { key: "limitRate", label: "Limit rate", type: "number", default: 2, help: "limit all api request rate ([limit]r/1s)" },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    // Session values established in init() (instance-wide, not per request).
    let cookieHeader = "";
    let appVer = DEFAULT_APP_VER;
    let userId = 0;
    let upload: { userKey: string; sizeLimit: number } | null = null;
    const ua = () => `Mozilla/5.0 115Browser/${appVer}`;

    const interval = Number(c.limitRate) > 0 ? 1000 / Number(c.limitRate) : 0;
    let nextAt = 0;
    async function waitLimit() {
      if (!interval) return;
      const now = Date.now();
      const at = Math.max(now, nextAt);
      nextAt = at + interval;
      if (at > now) await new Promise((r) => setTimeout(r, at - now));
    }

    async function raw(url: string, init: { method?: string; form?: Record<string, string>; body?: BodyInit; headers?: Record<string, string> } = {}) {
      const headers: Record<string, string> = { "user-agent": ua(), ...init.headers };
      if (cookieHeader) headers.cookie = cookieHeader;
      if (init.form || init.body) headers["content-type"] = "application/x-www-form-urlencoded";
      return ctx.fetch(url, {
        method: init.method ?? (init.form || init.body ? "POST" : "GET"),
        headers,
        body: init.form ? new URLSearchParams(init.form).toString() : init.body,
      });
    }

    async function call(url: string, init: Parameters<typeof raw>[1] = {}): Promise<Json> {
      const res = await raw(url, init);
      const text = await res.text();
      try {
        return Object.assign(JSON.parse(text), { _raw: text, _res: res });
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300) || res.statusText);
      }
    }

    /** 115driver BasicResp.Err */
    async function basic(url: string, init: Parameters<typeof raw>[1] = {}): Promise<Json> {
      const r = await call(url, init);
      if (!r.state) throw apiError(Number(r.errno) || Number(r.errNo) || 0, r._raw);
      return r;
    }

    async function initAppVer() {
      const cached = await ctx.state.get<string>("app_ver");
      if (cached) {
        appVer = cached;
        return;
      }
      try {
        const r = (await (await ctx.fetch(API_GET_VERSION)).json()) as { error?: string; data?: { win?: { version_code?: string } } };
        if (!r.error && r.data?.win?.version_code) appVer = r.data.win.version_code;
      } catch {
        ctx.log.warn("[115] get app version failed, using default");
      }
      await ctx.state.set("app_ver", appVer, 86400);
    }

    async function login() {
      let cr: Credential;
      if (c.qrcodeToken) {
        const app = c.qrcodeSource || "linux";
        const r = await call(API_QRCODE_LOGIN.replace("%s", encodeURIComponent(app)), { form: { account: c.qrcodeToken, app } });
        if (r.state !== 1 || !r.data?.cookie) throw new DriverError("UNAUTHORIZED", `failed to login by qrcode: ${apiError(Number(r.code) || 0, r._raw).detail}`);
        cr = r.data.cookie as Credential;
        await ctx.saveConfig({ cookie: `UID=${cr.UID};CID=${cr.CID};SEID=${cr.SEID};KID=${cr.KID}`, qrcodeToken: "" });
      } else if (c.cookie) {
        cr = credentialFromCookie(c.cookie.trim());
      } else {
        throw new DriverError("INVALID_CONFIG", "missing cookie or qrcode account");
      }
      cookieHeader = `UID=${cr.UID}; CID=${cr.CID}; SEID=${cr.SEID}; KID=${cr.KID}`;
      const r = await call(`${API_LOGIN_CHECK}?_=${Date.now()}`);
      if (r.state) throw apiError(Number(r.code) || 0, r._raw);
      userId = Number(r.data?.user_id) || 0;
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    async function uploadAvailable() {
      if (upload && userId) return upload;
      const r = await basic(API_UPLOAD_INFO, { method: "POST" });
      userId = Number(r.user_id) || userId;
      upload = { userKey: String(r.userkey ?? ""), sizeLimit: Number(r.size_limit) || 0 };
      return upload;
    }

    async function rapidUpload(buf: Uint8Array<ArrayBuffer>, fileName: string, dirId: string, preId: string, fileId: string) {
      const cipher = await EcdhCipher.create();
      const { userKey } = await uploadAvailable();
      const uid = String(userId);
      const target = "U_1_" + dirId;
      const fileSize = String(buf.byteLength);
      const sig = (await sha1Hex(userKey + (await sha1Hex(uid + fileId + target + "0")) + "000000")).toUpperCase();
      const uidMd5 = await md5Hex(uid);
      let signKey = "";
      let signVal = "";
      let decryptRetry = 0;
      for (;;) {
        const t = String(Date.now());
        const form: Record<string, string> = {
          appid: "0",
          appversion: appVer,
          userid: uid,
          filename: fileName,
          filesize: fileSize,
          fileid: fileId,
          target,
          sig,
          t,
          token: await md5Hex(MD5_SALT + fileId + fileSize + signKey + signVal + uid + t + uidMd5 + appVer),
        };
        if (signKey && signVal) {
          form.sign_key = signKey;
          form.sign_val = signVal;
        }
        // url.Values.Encode() sorts the keys.
        const encoded = new URLSearchParams(Object.keys(form).sort().map((k) => [k, form[k]])).toString();
        const encrypted = await cipher.encrypt(new TextEncoder().encode(encoded));
        const res = await raw(`${API_UPLOAD_INIT}?k_ec=${encodeURIComponent(cipher.encodeToken(Number(t)))}`, { method: "POST", body: encrypted });
        const body = new Uint8Array(await res.arrayBuffer());
        let decrypted: Uint8Array;
        try {
          decrypted = await cipher.decrypt(body);
        } catch {
          if (++decryptRetry < 3) continue;
          throw new DriverError("UPSTREAM", `initupload: cannot decrypt response (HTTP ${res.status})`);
        }
        const text = new TextDecoder().decode(decrypted);
        let result: Record<string, any>;
        try {
          result = JSON.parse(text);
        } catch {
          throw new DriverError("UPSTREAM", `initupload: bad response ${text.slice(0, 200)}`);
        }
        const code = Number(result.statuscode) || 0;
        if (code !== 0 && code !== 701) throw apiError(code, String(result.statusmsg ?? text));
        if (Number(result.status) === 7) {
          signKey = String(result.sign_key ?? "");
          const [start, end] = String(result.sign_check ?? "").split("-").map(Number);
          if (!(end >= start)) throw new DriverError("UPSTREAM", "initupload: bad sign_check");
          signVal = (await sha1Hex(buf.subarray(start, end + 1))).toUpperCase();
          continue;
        }
        return result;
      }
    }

    const driver: Driver = {
      async init() {
        await initAppVer();
        await login();
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        await waitLimit();
        const dirId = id(dir);
        const limit = Math.min(Number(c.pageSize) > 0 ? Number(c.pageSize) : 56, MAX_DIR_PAGE_LIMIT);
        const out: Obj[] = [];
        let offset = 0;
        for (let i = 0; ; i++) {
          const q = new URLSearchParams({
            aid: "1",
            cid: dirId,
            o: "user_ptime",
            asc: "1",
            offset: String(offset),
            show_dir: "1",
            limit: String(limit),
            snap: "0",
            natsort: "0",
            record_open_time: "1",
            format: "json",
            fc_mix: "0",
          });
          const r = await basic(`${API_FILE_LISTS[i % API_FILE_LISTS.length]}?${q}`);
          // A response for another folder means the folder is gone: treat as empty.
          if (String(r.cid) !== dirId) break;
          for (const fi of (r.data ?? []) as FileInfo[]) out.push(toObj(fi));
          offset = Number(r.offset) + limit;
          if (offset >= Number(r.count)) break;
        }
        return out;
      },

      async link(file) {
        await waitLimit();
        const pickCode = String(file.extra?.pickCode ?? "");
        if (!pickCode) throw new DriverError("NOT_FOUND", "empty pickcode");
        const key = generateKey();
        const data = encode(new TextEncoder().encode(JSON.stringify({ pickcode: pickCode })), key);
        const r = await basic(`${API_DOWNLOAD}?t=${Math.floor(Date.now() / 1000)}`, { form: { data } });
        if (typeof r.data !== "string") throw new DriverError("UPSTREAM", "unexpected downurl response");
        const info = JSON.parse(new TextDecoder().decode(decode(r.data, key))) as Record<string, { file_size?: string | number; url?: { url?: string } | false }>;
        const first = Object.values(info)[0];
        if (!first) throw new DriverError("UPSTREAM", "unexpected error");
        if (Number(first.file_size) < 0 || !first.url || !first.url.url) throw new DriverError("UPSTREAM", "can not get download URL");
        // The CDN link is bound to the UA and cookies of this request, plus any cookies it set.
        const cookies = [cookieHeader, ...r._res.headers.getSetCookie().map((s) => s.split(";")[0].trim())].filter(Boolean);
        return { url: first.url.url, headers: { "User-Agent": ua(), Cookie: cookies.join("; ") } };
      },

      async mkdir(parent, name) {
        await waitLimit();
        await basic(API_DIR_ADD, { form: { pid: id(parent), cname: name } });
      },

      async move(obj, dst) {
        await waitLimit();
        await basic(API_FILE_MOVE, { form: { pid: id(dst), "fid[0]": id(obj) } });
      },

      async rename(obj, newName) {
        await waitLimit();
        const fid = id(obj);
        await basic(API_FILE_RENAME, { form: { fid, file_name: newName, [`files_new_name[${fid}]`]: newName } });
      },

      async copy(obj, dst) {
        await waitLimit();
        await basic(API_FILE_COPY, { form: { pid: id(dst), "fid[0]": id(obj) } });
      },

      async remove(obj) {
        await waitLimit();
        await basic(API_FILE_DELETE, { form: { "fid[0]": id(obj) } });
      },

      async put(dir, file) {
        await waitLimit();
        const dirId = id(dir);
        const { sizeLimit } = await uploadAvailable();
        // 115 needs the SHA1 of the whole file before uploading, so it is buffered in memory.
        const ab = await new Response(file.stream).arrayBuffer();
        const buf = new Uint8Array(ab);
        if (sizeLimit && buf.byteLength > sizeLimit) throw new DriverError("FORBIDDEN", "upload reach the limit");
        const preHash = (await sha1Hex(buf.subarray(0, Math.min(PRE_HASH_SIZE, buf.byteLength)))).toUpperCase();
        const fullHash = (await sha1Hex(ab)).toUpperCase();

        // Rapid upload (秒传) first; status 2 = matched, 1 = upload needed.
        const init = await rapidUpload(buf, file.name, dirId, preHash, fullHash);
        const status = Number(init.status);
        if (status === 2) return;
        if (status !== 1) throw new DriverError("UPSTREAM", "unexpected error");

        const tok = await call(API_OSS_TOKEN);
        if (String(tok.StatusCode) !== "200") throw new DriverError("UPSTREAM", `get oss token failed: ${tok._raw.slice(0, 200)}`);
        const res = await ossRequest(ctx.fetch, {
          endpoint: OSS_ENDPOINT,
          bucket: String(init.bucket),
          object: String(init.object),
          method: "PUT",
          creds: { accessKeyId: tok.AccessKeyID, accessKeySecret: tok.AccessKeySecret, securityToken: tok.SecurityToken },
          headers: {
            "content-type": "application/octet-stream",
            "x-oss-callback": toBase64(new TextEncoder().encode(String(init.callback?.callback ?? ""))),
            "x-oss-callback-var": toBase64(new TextEncoder().encode(String(init.callback?.callback_var ?? ""))),
            "user-agent": OSS_USER_AGENT,
          },
          body: buf,
        });
        const text = await res.text();
        let result: { state?: boolean; errno?: number | string; errNo?: number };
        try {
          result = JSON.parse(text);
        } catch {
          throw new DriverError("UPSTREAM", `upload callback: ${text.slice(0, 200)}`);
        }
        if (!result.state) throw apiError(Number(result.errno) || Number(result.errNo) || 0, text);
      },
    };
    return driver;
  },
});
