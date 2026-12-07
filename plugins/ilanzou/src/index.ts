/**
 * 蓝奏云优享版 (ilanzou.com) / 飞机盘 (feijipan.com) driver, ported from OpenList drivers/ilanzou.
 * Both sites share one API; request signatures are AES-ECB encrypted timestamps.
 */
import { DriverError, defineDriver, md5Hex, mimeFromName, toBase64, toHex, type Driver, type Obj } from "@cf-pan/sdk";
import { aesEcbEncrypt } from "./aes";

interface Config {
  site: "ilanzou" | "feijipan";
  username: string;
  password: string;
  ip: string;
  rootFolderId: string;
}

interface Conf {
  base: string;
  secret: string;
  bucket: string;
  unproved: string;
  proved: string;
  devVersion: string;
  site: string;
}

const SITES: Record<Config["site"], Conf> = {
  ilanzou: {
    base: "https://apis.ilanzou.com",
    secret: "lanZouY-disk-app",
    bucket: "wpanstore-lanzou",
    unproved: "unproved",
    proved: "proved",
    devVersion: "125",
    site: "https://www.ilanzou.com",
  },
  feijipan: {
    base: "https://api.feijipan.com",
    secret: "dingHao-disk-app",
    bucket: "wpanstore",
    unproved: "ws",
    proved: "app",
    devVersion: "125",
    site: "https://www.feijipan.com",
  },
};

/** OpenList base.UserAgent (sent by its resty clients). */
const UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const PART_SIZE = 8 * 1024 * 1024;
/** put() must hash the whole file before uploading (the upload token needs its MD5), so it is buffered. */
const MAX_PUT = 64 * 1024 * 1024;

interface ListItem {
  folderId: number;
  folderName?: string;
  fileType: number;
  fileName?: string;
  fileSize?: number;
  fileId?: number;
  updTime: string;
}

/** Go url.QueryEscape. */
const queryEscape = (s: string) =>
  encodeURIComponent(s)
    .replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n: number) => String(n).padStart(2, "0");

/** Go layout "Mon Jan 02 2006 15:04:05 GMT-0700 (MST)" in UTC. */
function jsTimeString(d: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${pad2(d.getUTCDate())} ${d.getUTCFullYear()} ${pad2(d.getUTCHours())}:${pad2(
    d.getUTCMinutes(),
  )}:${pad2(d.getUTCSeconds())} GMT+0000 (UTC)`;
}

/** "2006-01-02 15:04:05" in China time → epoch ms. */
const parseTime = (s: string) => {
  const t = Date.parse(s.replace(" ", "T") + "+08:00");
  return Number.isNaN(t) ? undefined : t;
};

export default defineDriver<Config>({
  manifest: {
    name: "ilanzou",
    displayName: "蓝奏云优享版 / 飞机盘",
    version: "1.0.0",
    sdk: 1,
    description: "iLanzou (蓝奏云优享版) or FeijiPan (飞机盘), selected by the Site option.",
    openlist: ["ILanZou", "FeijiPan"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      {
        key: "site",
        label: "Site",
        type: "select",
        default: "ilanzou",
        options: [
          { label: "蓝奏云优享版 (ilanzou.com)", value: "ilanzou" },
          { label: "飞机盘 (feijipan.com)", value: "feijipan" },
        ],
      },
      { key: "username", label: "Username", type: "string", required: true },
      { key: "password", label: "Password", type: "password", required: true },
      { key: "ip", label: "IP", type: "string", help: "Optional X-Forwarded-For sent to the API." },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const conf = SITES[c.site] ?? SITES.ilanzou;
    let userId = "";
    let account = "";
    // Per-mount cookie jar: the CDN sets a challenge cookie that must be echoed on retry.
    const jar = new Map<string, string>();

    const baseHeaders = (): Record<string, string> => {
      const h: Record<string, string> = {
        origin: conf.site,
        referer: conf.site + "/",
        "accept-language": "zh-CN,zh;q=0.9,en-US,en;q=0.8",
        "user-agent": UA,
      };
      if (c.ip) h["x-forwarded-for"] = c.ip;
      if (jar.size) h.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
      return h;
    };

    const keepCookies = (res: Response) => {
      for (const sc of res.headers.getSetCookie()) {
        const kv = sc.split(";")[0];
        const i = kv.indexOf("=");
        if (i > 0) jar.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
      }
    };

    const encHex = async (s: string) => toHex(await aesEcbEncrypt(s, conf.secret));
    const appToken = (t: string) => queryEscape(t).replace(/%3A/g, ":");
    const getToken = async () => (await ctx.state.get<string>("token")) ?? "";

    async function uuid(): Promise<string> {
      let u = await ctx.state.get<string>("uuid");
      if (!u) {
        const r = await request("/getUuid", "GET", { proved: false });
        u = String(r.uuid ?? "");
        if (!u) throw new DriverError("UPSTREAM", "ilanzou: empty uuid");
        await ctx.state.set("uuid", u);
      }
      return u;
    }

    async function commonParams(u: string, ts: number): Promise<string[]> {
      return [
        "uuid=" + queryEscape(u),
        "devType=6",
        "devCode=" + queryEscape(u),
        "devModel=chrome",
        "devVersion=" + queryEscape(conf.devVersion),
        "appVersion=",
        "timestamp=" + (await encHex(String(ts))),
      ];
    }

    async function login(): Promise<string> {
      const r = await request("/login", "POST", { proved: false, json: { loginName: c.username, loginPwd: c.password } });
      const token = String(r?.data?.appToken ?? "");
      if (!token) throw new DriverError("UNAUTHORIZED", `ilanzou login failed: ${r?.msg ?? "empty token"}`);
      await ctx.state.set("token", token);
      return token;
    }

    async function request(
      path: string,
      method: "GET" | "POST",
      o: { proved: boolean; json?: unknown; query?: Record<string, string | number> },
      retry = false,
    ): Promise<any> {
      const fullPath = "/" + (o.proved ? conf.proved : conf.unproved) + path;
      const u = path === "/getUuid" ? "" : await uuid();
      const params = await commonParams(u, Date.now());
      const token = o.proved ? await getToken() : "";
      if (o.proved) params.push("appToken=" + appToken(token));
      params.push("extra=2");
      if (o.query) params.push(new URLSearchParams(Object.entries(o.query).map(([k, v]) => [k, String(v)])).toString());
      const headers = baseHeaders();
      let body: string | undefined;
      if (o.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(o.json);
      }
      const res = await ctx.fetch(`${conf.base}${fullPath}?${params.join("&")}`, { method, headers, body });
      keepCookies(res);
      const text = await res.text();
      if (res.status === 409 && (res.headers.get("content-type") ?? "").includes("text/html") && text.includes("403")) {
        if (!retry) return request(path, method, o, true);
        throw new DriverError("RATE_LIMITED", `iLanzou CDN rejected ${fullPath} with HTML 403; retry later`);
      }
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `ilanzou: HTTP ${res.status} ${text.slice(0, 200)}`);
      }
      const code = Number(data?.code);
      if (code !== 200) {
        if (!retry && o.proved && (code === -1 || code === -2 || !token)) {
          await login();
          return request(path, method, o, true);
        }
        const msg = `${code}: ${data?.msg ?? ""}`;
        if (code === -1 || code === -2) throw new DriverError("UNAUTHORIZED", msg);
        throw new DriverError("UPSTREAM", msg);
      }
      return data;
    }

    const proved = (path: string, method: "GET" | "POST", o: { json?: unknown; query?: Record<string, string | number> } = {}) =>
      request(path, method, { ...o, proved: true });
    const unproved = (path: string, method: "GET" | "POST", o: { json?: unknown; query?: Record<string, string | number> } = {}) =>
      request(path, method, { ...o, proved: false });

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const toObj = (f: ListItem): Obj => {
      const t = parseTime(f.updTime);
      if (f.fileType === 2) return { id: String(f.folderId), name: f.folderName ?? "", size: 0, isDir: true, modified: t, created: t };
      const name = f.fileName ?? "";
      return { id: String(f.fileId), name, size: (f.fileSize ?? 0) * 1024, isDir: false, modified: t, created: t, mime: mimeFromName(name) };
    };

    async function qiniu(url: string, init: RequestInit): Promise<any> {
      const res = await ctx.fetch(url, init);
      const text = await res.text();
      if (!res.ok) throw new DriverError("UPSTREAM", `qiniu upload: HTTP ${res.status} ${text.slice(0, 200)}`);
      return text ? JSON.parse(text) : {};
    }

    const driver: Driver = {
      async init() {
        await uuid();
        const r = await proved("/user/account/map", "GET");
        userId = String(r?.map?.userId ?? "");
        account = String(r?.map?.account ?? "");
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        for (let offset = 1; ; offset++) {
          const r = await proved("/record/file/list", "GET", { query: { offset, limit: 60, folderId: id(dir), type: 0 } });
          for (const f of (r.list ?? []) as ListItem[]) out.push(toObj(f));
          if (!(Number(r.offset) < Number(r.totalPage))) break;
        }
        return out;
      },

      async link(file) {
        const ts = Date.now();
        const u = await uuid();
        const params = await commonParams(u, ts);
        params.push("appToken=" + appToken(await getToken()), "enable=1");
        params.push("downloadId=" + queryEscape(await encHex(`${id(file)}|${userId}`)));
        params.push("auth=" + queryEscape(await encHex(`${id(file)}|${ts}`)));
        const res = await ctx.fetch(`${conf.base}/${conf.unproved}/file/redirect?${params.join("&")}`, {
          redirect: "manual",
          headers: baseHeaders(),
        });
        keepCookies(res);
        const location = res.headers.get("location") ?? "";
        const text = await res.text();
        let url = "";
        if (location && ((res.status >= 301 && res.status <= 303) || res.status === 307 || res.status === 308 || res.status === 200)) {
          url = location;
        } else {
          let j: any = {};
          try {
            j = JSON.parse(text);
          } catch {}
          if (res.status !== 200) throw new DriverError("UPSTREAM", `ilanzou redirect failed: HTTP ${res.status} ${j?.msg ?? ""}`);
          url = String(j?.url || j?.data?.url || "");
          if (!url) throw new DriverError("UPSTREAM", `download resolver returned no URL: ${j?.msg ?? ""}`);
        }
        return { url };
      },

      async mkdir(parent, name) {
        const r = await proved("/file/folder/save", "POST", { json: { folderDesc: "", folderId: id(parent), folderName: name } });
        const now = Date.now();
        return { id: String(r?.list?.[0]?.id ?? ""), name, size: 0, isDir: true, modified: now, created: now };
      },

      async move(obj, dst) {
        await proved("/file/folder/move", "POST", {
          json: { folderIds: obj.isDir ? id(obj) : "", fileIds: obj.isDir ? "" : id(obj), targetId: id(dst) },
        });
      },

      async rename(obj, newName) {
        if (obj.isDir) await proved("/file/folder/edit", "POST", { json: { folderDesc: "", folderId: id(obj), folderName: newName } });
        else await proved("/file/edit", "POST", { json: { fileDesc: "", fileId: id(obj), fileName: newName } });
      },

      async remove(obj) {
        await proved("/file/delete", "POST", {
          json: { folderIds: obj.isDir ? id(obj) : "", fileIds: obj.isDir ? "" : id(obj), status: 0 },
        });
      },

      async put(dir, file) {
        if (file.size > MAX_PUT) throw new DriverError("NOT_SUPPORTED", `ilanzou: uploads larger than ${MAX_PUT >> 20} MiB are not supported`);
        const buf = new Uint8Array(await new Response(file.stream).arrayBuffer());
        if (buf.byteLength > MAX_PUT) throw new DriverError("NOT_SUPPORTED", `ilanzou: uploads larger than ${MAX_PUT >> 20} MiB are not supported`);
        const size = buf.byteLength;
        const md5 = await md5Hex(buf);
        const r = await proved("/7n/getUpToken", "POST", {
          json: { fileId: "", fileName: file.name, fileSize: Math.max(1, Math.ceil(size / 1024)), folderId: id(dir), md5, type: 1 },
        });
        const upToken = String(r.upToken ?? "");
        if (upToken === "-1") {
          return { id: String(r.map?.fileId ?? ""), name: r.map?.fileName ?? file.name, size, isDir: false, hash: { md5 } };
        }
        const now = new Date();
        const key = `disk/${now.getUTCFullYear()}/${pad2(now.getUTCMonth() + 1)}/${pad2(now.getUTCDate())}/${account}/${now.getTime()}.rar`;
        let token: string;
        if (size <= PART_SIZE) {
          const form = new FormData();
          form.set("token", upToken);
          form.set("key", key);
          form.set("fname", file.name);
          form.set("file", new File([buf], file.name, { type: file.mime || "application/octet-stream" }));
          token = String((await qiniu("https://upload.qiniup.com/", { method: "POST", body: form })).token ?? "");
        } else {
          const auth = { authorization: "UpToken " + upToken };
          const keyB64 = toBase64(new TextEncoder().encode(key)).replace(/\+/g, "-").replace(/\//g, "_");
          const base = `https://upload.qiniup.com/buckets/${conf.bucket}/objects/${keyB64}/uploads`;
          const uploadId = String((await qiniu(base, { method: "POST", headers: auth })).uploadId ?? "");
          const parts: { partNumber: number; etag: string }[] = [];
          for (let i = 1, off = 0; off < size; i++, off += PART_SIZE) {
            const r = await qiniu(`${base}/${uploadId}/${i}`, { method: "PUT", headers: auth, body: buf.subarray(off, off + PART_SIZE) });
            parts.push({ partNumber: i, etag: String(r.etag ?? "") });
          }
          const done = await qiniu(`${base}/${uploadId}`, {
            method: "POST",
            headers: { ...auth, "content-type": "application/json" },
            body: JSON.stringify({ fnmae: file.name, parts }),
          });
          token = String(done.token ?? "");
        }
        let item: any;
        for (let i = 0; i < 10; i++) {
          const res = await unproved("/7n/results", "POST", { query: { tokenList: token, tokenTime: jsTimeString(new Date()) } });
          item = res.list?.[0];
          if (!item) throw new DriverError("UPSTREAM", "upload failed, empty response");
          if (item.status === 1) break;
          await sleep(1000);
        }
        if (item.status !== 1) throw new DriverError("UPSTREAM", `upload failed, status: ${item.status}`);
        return { id: String(item.fileId), name: item.fileName ?? file.name, size, isDir: false, hash: { md5 } };
      },
    };
    return driver;
  },
});
