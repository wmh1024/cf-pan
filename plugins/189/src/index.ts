/**
 * 天翼云盘 (cloud.189.cn web) driver. Id-based, cookie session obtained by username/password login
 * through open.e.189.cn (RSA-encrypted credentials). The cookie jar is kept in `ctx.state`.
 *
 * Uploads use upload.cloud.189.cn's multi-part API (AES/HMAC/RSA signed `params`). Slice and file MD5s
 * are computed on the fly and sent at commit time (`lazyCheck=1`), so nothing is buffered beyond one slice.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  errorFromStatus,
  fileBody,
  md5Hex,
  mimeFromName,
  toBase64,
  toHex,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";
import { Md5, aesEcbEncrypt, rsaEncrypt, type Md5State } from "./crypto";

interface Config {
  username: string;
  password: string;
  cookie: string;
  rootFolderId: string;
}

const UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const WEB = "https://cloud.189.cn";
const SLICE = 10 * 1024 * 1024;

interface Cookie {
  n: string;
  v: string;
  d: string;
}

interface File189 {
  id: string;
  name: string;
  size?: number;
  lastOpTime?: string;
  icon?: { smallUrl?: string };
}

interface MpState {
  md5: Md5State;
  slices: string[];
  next: number;
  size: number;
}

/** "2006-01-02 15:04:05" in China time → epoch ms. */
function cnTime(s?: string): number | undefined {
  if (!s) return undefined;
  const t = Date.parse(s.replace(" ", "T") + "+08:00");
  return Number.isNaN(t) ? undefined : t;
}

/** 189 ids exceed 2^53; quote long integers before JSON.parse so they survive as strings. */
const parseJson = (text: string): any => JSON.parse(text.replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));

/** Go's url.QueryEscape. */
const queryEscape = (s: string) =>
  encodeURIComponent(s)
    .replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");

/** JS-style template randomiser used by the 189 web client ("x" → hex digit, "y" → 8..b). */
const randomTpl = (tpl: string) =>
  tpl.replace(/[xy]/g, (ch) => {
    const t = Math.floor(16 * Math.random());
    return (ch === "x" ? t : (3 & t) | 8).toString(16);
  });

export default defineDriver<Config>({
  manifest: {
    name: "189",
    displayName: "天翼云盘",
    version: "1.0.0",
    sdk: 1,
    description: "China Telecom 189 Cloud (cloud.189.cn web API). Try the 189pc driver if this one does not work.",
    openlist: ["189Cloud"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "username", label: "Username", type: "string", required: true },
      { key: "password", label: "Password", type: "password", required: true },
      {
        key: "cookie",
        label: "Cookie",
        type: "password",
        help: "Fill in the cookie if need captcha: log in at cloud.189.cn in a browser and copy the Cookie header (COOKIE_LOGIN_USER…).",
      },
      { key: "rootFolderId", label: "Root folder ID", type: "string", default: "-11" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    let jar: Map<string, Cookie> | null = null;
    let loginInflight: Promise<void> | null = null;

    // ---------------------------------------------------------------- cookies
    async function loadJar(): Promise<Map<string, Cookie>> {
      if (jar) return jar;
      const saved = (await ctx.state.get<Cookie[]>("cookies")) ?? [];
      const m = new Map<string, Cookie>();
      for (const ck of saved) m.set(`${ck.d}|${ck.n}`, ck);
      if (!m.size && c.cookie) {
        for (const part of c.cookie.split(";")) {
          const i = part.indexOf("=");
          if (i > 0) {
            const n = part.slice(0, i).trim();
            m.set(`189.cn|${n}`, { n, v: part.slice(i + 1).trim(), d: "189.cn" });
          }
        }
      }
      jar = m;
      return m;
    }

    async function absorbCookies(res: Response, url: string) {
      const list = res.headers.getSetCookie();
      if (!list.length) return;
      const m = await loadJar();
      const host = new URL(url).hostname;
      for (const sc of list) {
        const [pair, ...attrs] = sc.split(";");
        const i = pair.indexOf("=");
        if (i <= 0) continue;
        const n = pair.slice(0, i).trim();
        const v = pair.slice(i + 1).trim();
        let d = host;
        let expired = !v;
        for (const a of attrs) {
          const [k, val = ""] = a.split("=");
          const key = k.trim().toLowerCase();
          if (key === "domain" && val.trim()) d = val.trim().replace(/^\./, "").toLowerCase();
          if (key === "max-age" && Number(val) <= 0) expired = true;
          if (key === "expires" && Date.parse(val) < Date.now()) expired = true;
        }
        if (expired) m.delete(`${d}|${n}`);
        else m.set(`${d}|${n}`, { n, v, d });
      }
      await ctx.state.set("cookies", [...m.values()]);
    }

    async function cookieHeader(url: string): Promise<string> {
      const host = new URL(url).hostname;
      const out: string[] = [];
      for (const ck of (await loadJar()).values()) if (host === ck.d || host.endsWith("." + ck.d)) out.push(`${ck.n}=${ck.v}`);
      return out.join("; ");
    }

    /** fetch with the cookie jar and default headers; follows redirects manually (so cookies are captured). */
    async function web(
      url: string,
      init: { method?: string; headers?: Record<string, string>; body?: BodyInit; follow?: boolean } = {},
    ): Promise<{ res: Response; url: string }> {
      let u = url;
      let method = init.method ?? "GET";
      let body = init.body;
      for (let hop = 0; hop < 10; hop++) {
        const headers: Record<string, string> = { "user-agent": UA, referer: `${WEB}/`, ...init.headers };
        const ck = await cookieHeader(u);
        if (ck) headers.cookie = ck;
        const res = await ctx.fetch(u, { method, headers, body, redirect: "manual" });
        await absorbCookies(res, u);
        const loc = res.headers.get("location");
        if (init.follow === false || res.status < 300 || res.status >= 400 || !loc) return { res, url: u };
        await res.body?.cancel();
        u = new URL(loc, u).toString();
        if (res.status !== 307 && res.status !== 308) {
          method = "GET";
          body = undefined;
        }
      }
      throw new DriverError("UPSTREAM", "too many redirects");
    }

    // ---------------------------------------------------------------- login
    async function doLogin() {
      const first = await web(`${WEB}/api/portal/loginUrl.action?redirectURL=https%3A%2F%2Fcloud.189.cn%2Fmain.action`);
      await first.res.body?.cancel();
      if (first.url === `${WEB}/web/main`) return;
      const ru = new URL(first.url);
      const lt = ru.searchParams.get("lt") ?? "";
      const reqId = ru.searchParams.get("reqId") ?? "";
      const appId = ru.searchParams.get("appId") ?? "";
      const headers = { lt, reqid: reqId, referer: first.url, origin: "https://open.e.189.cn", "content-type": "application/x-www-form-urlencoded" };
      const form = (o: Record<string, string>) => new URLSearchParams(o).toString();

      const appConfRes = await web("https://open.e.189.cn/api/logbox/oauth2/appConf.do", {
        method: "POST",
        headers,
        body: form({ version: "2.0", appKey: appId }),
      });
      const appConf = (await appConfRes.res.json().catch(() => ({}))) as {
        result?: string;
        msg?: string;
        data?: { accountType: string; returnUrl: string; mailSuffix: string; clientType: number; isOauth2: boolean; paramId: string };
      };
      if (appConf.result !== "0" || !appConf.data) throw new DriverError("UNAUTHORIZED", `189 login: ${appConf.msg ?? "appConf failed"}`);

      const encRes = await web("https://open.e.189.cn/api/logbox/config/encryptConf.do", {
        method: "POST",
        headers,
        body: form({ appId }),
      });
      const enc = (await encRes.res.json().catch(() => ({}))) as { result?: number; data?: { pre: string; pubKey: string } };
      if (enc.result !== 0 || !enc.data) throw new DriverError("UNAUTHORIZED", "189 login: get EncryptConf error");
      const te = new TextEncoder();
      const rsaHex = async (s: string) => enc.data!.pre + toHex(await rsaEncrypt(enc.data!.pubKey, te.encode(s)));
      const d = appConf.data;

      const loginRes = await web("https://open.e.189.cn/api/logbox/oauth2/loginSubmit.do", {
        method: "POST",
        headers,
        body: form({
          version: "v2.0",
          apToken: "",
          appKey: appId,
          accountType: d.accountType,
          userName: await rsaHex(c.username),
          epd: await rsaHex(c.password),
          captchaType: "",
          validateCode: "",
          smsValidateCode: "",
          captchaToken: "",
          returnUrl: d.returnUrl,
          mailSuffix: d.mailSuffix,
          dynamicCheck: "FALSE",
          clientType: String(d.clientType),
          cb_SaveName: "3",
          isOauth2: String(d.isOauth2),
          state: "",
          paramId: d.paramId,
        }),
      });
      const lr = (await loginRes.res.json().catch(() => ({}))) as { result?: number; msg?: string; toUrl?: string };
      if (lr.result !== 0) throw new DriverError("UNAUTHORIZED", `189 login failed: ${lr.msg ?? "unknown error"} (fill in the cookie if a captcha is required)`);
      // Visiting toUrl sets the cloud.189.cn session cookies.
      if (lr.toUrl) await (await web(lr.toUrl)).res.body?.cancel();
    }

    const login = () => (loginInflight ??= doLogin().finally(() => (loginInflight = null)));

    // ---------------------------------------------------------------- API
    function checkBody(data: any, status: number, what: string) {
      if (data?.errorCode) {
        const msg = `${what}: ${data.errorCode} ${data.errorMsg ?? ""}`.trim();
        if (/NotFound|NotExist/i.test(data.errorCode)) throw new DriverError("NOT_FOUND", msg);
        if (/AlreadyExist|SameName/i.test(data.errorCode)) throw new DriverError("ALREADY_EXISTS", msg);
        throw errorFromStatus(status >= 400 ? status : 502, msg);
      }
      if (data?.res_code !== undefined && Number(data.res_code) !== 0) throw new DriverError("UPSTREAM", `${what}: ${data.res_message ?? data.res_code}`);
    }

    async function request<T = any>(url: string, method: "GET" | "POST", params: Record<string, string> = {}): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const u = new URL(url);
        u.searchParams.set("noCache", Math.random().toFixed(17));
        let body: string | undefined;
        const headers: Record<string, string> = { accept: "application/json;charset=UTF-8" };
        if (method === "GET") for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
        else {
          body = new URLSearchParams(params).toString();
          headers["content-type"] = "application/x-www-form-urlencoded";
        }
        const { res } = await web(u.toString(), { method, headers, body });
        const text = await res.text();
        let data: any;
        try {
          data = text ? parseJson(text) : {};
        } catch {
          throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 200));
        }
        if (attempt === 0 && (data?.errorCode === "InvalidSessionKey" || res.status === 401)) {
          await login();
          continue;
        }
        const what = u.pathname.split("/").pop()!;
        checkBody(data, res.status, what);
        if (!res.ok) throw errorFromStatus(res.status, `${what}: ${text.slice(0, 200)}`);
        return data as T;
      }
    }

    const id = (o: Obj) => {
      if (o.id === undefined) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    async function batchTask(type: "MOVE" | "COPY" | "DELETE", obj: Obj, target: string) {
      await request(`${WEB}/api/open/batch/createBatchTask.action`, "POST", {
        type,
        targetFolderId: target,
        taskInfos: JSON.stringify([{ fileId: id(obj), fileName: obj.name, isFolder: obj.isDir ? 1 : 0 }]),
      });
    }

    // ---------------------------------------------------------------- upload
    async function sessionKey(): Promise<string> {
      const cached = await ctx.state.get<string>("session_key");
      if (cached) return cached;
      const r = await request<{ sessionKey?: string }>(`${WEB}/v2/getUserBriefInfo.action`, "GET");
      if (!r.sessionKey) throw new DriverError("UNAUTHORIZED", "no sessionKey");
      await ctx.state.set("session_key", r.sessionKey, 1800);
      return r.sessionKey;
    }

    async function rsaKey(): Promise<{ pubKey: string; pkId: string }> {
      const cached = await ctx.state.get<{ pubKey: string; pkId: string; expire: number }>("rsa_key");
      if (cached && cached.expire > Date.now()) return cached;
      const r = await request<{ pubKey: string; pkId: string; expire: number }>(`${WEB}/api/security/generateRsaKey.action`, "GET");
      const ttl = Math.floor((Number(r.expire) - Date.now()) / 1000);
      if (ttl > 0) await ctx.state.set("rsa_key", { pubKey: r.pubKey, pkId: r.pkId, expire: Number(r.expire) }, ttl);
      return r;
    }

    async function uploadRequest<T = any>(uri: string, form: Record<string, string>): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const date = String(Date.now());
        const reqId = randomTpl("xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx");
        let l = randomTpl("xxxxxxxxxxxx4xxxyxxxxxxxxxxxxxxx");
        l = l.slice(0, 16 + Math.floor(16 * Math.random()));
        const qs = Object.entries(form)
          .map(([k, v]) => `${k}=${v}`)
          .join("&");
        const te = new TextEncoder();
        const h = toHex(await aesEcbEncrypt(te.encode(qs), te.encode(l.slice(0, 16))));
        const sk = await sessionKey();
        const sigKey = await crypto.subtle.importKey("raw", te.encode(l), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
        const signature = toHex(
          await crypto.subtle.sign("HMAC", sigKey, te.encode(`SessionKey=${sk}&Operate=GET&RequestURI=${uri}&Date=${date}&params=${h}`)),
        );
        const { pubKey, pkId } = await rsaKey();
        const res = await ctx.fetch(`https://upload.cloud.189.cn${uri}?params=${h}`, {
          headers: {
            "user-agent": UA,
            referer: `${WEB}/`,
            accept: "application/json;charset=UTF-8",
            SessionKey: sk,
            Signature: signature,
            "X-Request-Date": date,
            "X-Request-ID": reqId,
            EncryptionText: toBase64(await rsaEncrypt(pubKey, te.encode(l))),
            PkId: pkId,
          },
        });
        const text = await res.text();
        let data: any = {};
        try {
          data = parseJson(text);
        } catch {}
        if (data.code === "SUCCESS") return data as T;
        if (attempt === 0 && /InvalidSessionKey|InvalidSignature/i.test(String(data.code ?? "") + text)) {
          await ctx.state.delete("session_key");
          await ctx.state.delete("rsa_key");
          continue;
        }
        throw new DriverError("UPSTREAM", `${uri}: ${data.msg ?? data.code ?? `HTTP ${res.status}`}`);
      }
    }

    async function initUpload(dir: Obj, name: string, size: number): Promise<string> {
      const r = await uploadRequest<{ data: { uploadFileId: string } }>("/person/initMultiUpload", {
        parentFolderId: id(dir),
        fileName: queryEscape(name),
        fileSize: String(size),
        sliceSize: String(SLICE),
        lazyCheck: "1",
      });
      return String(r.data.uploadFileId);
    }

    async function uploadSlice(uploadFileId: string, partNumber: number, data: Uint8Array<ArrayBuffer>): Promise<string> {
      const md5 = new Uint8Array(await crypto.subtle.digest("MD5", data));
      const r = await uploadRequest<{ uploadUrls: Record<string, { requestURL: string; requestHeader: string }> }>("/person/getMultiUploadUrls", {
        partInfo: `${partNumber}-${toBase64(md5)}`,
        uploadFileId,
      });
      const part = r.uploadUrls?.[`partNumber_${partNumber}`];
      if (!part) throw new DriverError("UPSTREAM", "no upload url returned");
      const headers: Record<string, string> = {};
      for (const kv of decodeURIComponent(part.requestHeader).split("&")) {
        const i = kv.indexOf("=");
        if (i > 0) headers[kv.slice(0, i)] = kv.slice(i + 1);
      }
      const res = await ctx.fetch(part.requestURL, { method: "PUT", headers, body: data });
      if (!res.ok) throw new DriverError("UPSTREAM", `slice ${partNumber} upload failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      await res.body?.cancel();
      return toHex(md5).toUpperCase();
    }

    async function commit(uploadFileId: string, size: number, fileMd5: string, slices: string[]) {
      const sliceMd5 = size > SLICE && slices.length > 0 ? await md5Hex(slices.join("\n")) : fileMd5;
      await uploadRequest("/person/commitMultiUploadFile", {
        uploadFileId,
        fileMd5,
        sliceMd5,
        lazyCheck: "1",
        opertype: "3",
      });
    }

    const driver: Driver = {
      async init() {
        await login();
      },

      async root() {
        return { id: c.rootFolderId || "-11", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        for (let pageNum = 1; ; pageNum++) {
          const r = await request<{ fileListAO: { count: number; fileList?: File189[]; folderList?: File189[] } }>(
            `${WEB}/api/open/file/listFiles.action`,
            "GET",
            {
              pageSize: "60",
              pageNum: String(pageNum),
              mediaType: "0",
              folderId: id(dir),
              iconOption: "5",
              orderBy: "lastOpTime",
              descending: "true",
            },
          );
          const ao = r.fileListAO;
          const folders = ao?.folderList ?? [];
          const files = ao?.fileList ?? [];
          if (!ao || ao.count === 0 || folders.length + files.length === 0) break;
          for (const f of folders) out.push({ id: String(f.id), name: f.name, size: 0, isDir: true, modified: cnTime(f.lastOpTime) });
          for (const f of files)
            out.push({
              id: String(f.id),
              name: f.name,
              size: Number(f.size ?? 0),
              isDir: false,
              modified: cnTime(f.lastOpTime),
              mime: mimeFromName(f.name),
              thumb: f.icon?.smallUrl || undefined,
            });
        }
        return out;
      },

      async link(file) {
        const r = await request<{ downloadUrl?: string }>(`${WEB}/api/portal/getFileInfo.action`, "GET", { fileId: id(file) });
        if (!r.downloadUrl) throw new DriverError("UPSTREAM", "no download url");
        const first = r.downloadUrl.startsWith("//") ? "https:" + r.downloadUrl : r.downloadUrl;
        const { res } = await web(first, { follow: false });
        await res.body?.cancel();
        let url = first;
        if (res.status === 302) url = res.headers.get("location") ?? first;
        url = url.replace("http://", "https://");
        return { url, expiresAt: Date.now() + 10 * 60_000 };
      },

      async mkdir(parent, name) {
        await request(`${WEB}/api/open/file/createFolder.action`, "POST", { parentFolderId: id(parent), folderName: name });
      },

      async rename(obj, newName) {
        if (obj.isDir) await request(`${WEB}/api/open/file/renameFolder.action`, "POST", { folderId: id(obj), destFolderName: newName });
        else await request(`${WEB}/api/open/file/renameFile.action`, "POST", { fileId: id(obj), destFileName: newName });
      },

      async move(obj, dst) {
        await batchTask("MOVE", obj, id(dst));
      },

      async copy(obj, dst) {
        await batchTask("COPY", obj, id(dst));
      },

      async remove(obj) {
        await batchTask("DELETE", obj, "");
      },

      async put(dir, file) {
        const { body, size } = await fileBody(file);
        const stream = new Response(body).body!;
        const uploadFileId = await initUpload(dir, file.name, size);
        const ds = new (crypto as unknown as { DigestStream: typeof DigestStream }).DigestStream("MD5");
        const w = ds.getWriter();
        const slices: string[] = [];
        let n = 0;
        for await (const chunk of chunkStream(stream, SLICE)) {
          await w.write(chunk);
          slices.push(await uploadSlice(uploadFileId, ++n, chunk));
        }
        await w.close();
        const fileMd5 = toHex(new Uint8Array(await ds.digest));
        if (n === 0) slices.push(fileMd5.toUpperCase());
        await commit(uploadFileId, size, fileMd5, slices);
      },

      // uploadId = upstream uploadFileId; running MD5 state lives in ctx.state.
      multipart: {
        async init(dir, name, size) {
          const uploadFileId = await initUpload(dir, name, size);
          const st: MpState = { md5: new Md5().state(), slices: [], next: 1, size };
          await ctx.state.set(`mp:${uploadFileId}`, st, 86400);
          return { uploadId: uploadFileId, partSize: SLICE };
        },
        async part(_dir, _name, uploadId, partNumber, body) {
          const st = await ctx.state.get<MpState>(`mp:${uploadId}`);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          if (partNumber > st.next) throw new DriverError("UPSTREAM", `parts must be uploaded in order (expected ${st.next})`);
          const data = new Uint8Array(await new Response(body).arrayBuffer());
          const md5 = await uploadSlice(uploadId, partNumber, data);
          if (partNumber === st.next) {
            st.md5 = new Md5(st.md5).update(data).state();
            st.slices.push(md5);
            st.next++;
            await ctx.state.set(`mp:${uploadId}`, st, 86400);
          }
          return { etag: md5 };
        },
        async complete(_dir, _name, uploadId) {
          const st = await ctx.state.get<MpState>(`mp:${uploadId}`);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          const fileMd5 = new Md5(st.md5).hex();
          await commit(uploadId, st.size, fileMd5, st.slices.length ? st.slices : [fileMd5.toUpperCase()]);
          await ctx.state.delete(`mp:${uploadId}`);
        },
        async abort(_dir, _name, uploadId) {
          await ctx.state.delete(`mp:${uploadId}`);
        },
      },
    };
    return driver;
  },
});
