/**
 * 超星小组网盘 (ChaoXing group drive) driver. Id-based; the root folder id is "-1".
 *
 * Logs in with username/password (AES-CBC encrypted, like the web login) to obtain a cookie,
 * cached for 12 hours. Downloads need the cookie + Referer, so they are always proxied.
 */
import { DriverError, defineDriver, errorFromStatus, fileBody, mimeFromName, toBase64, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  userName: string;
  password: string;
  bbsid: string;
  rootFolderId: string;
  cookie: string;
}

type Json = Record<string, any>;

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch";
/** OpenList's base.RestyClient user agent, used by its API helper. */
const BASE_UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const REFERER = "https://chaoxing.com/";
const API = "https://groupweb.chaoxing.com";
const DOWNLOAD_API = "https://noteyd.chaoxing.com";
const UPLOAD_CONFIG_URL = "https://noteyd.chaoxing.com/pc/files/getUploadConfig";
const UPLOAD_URL = "https://pan-yz.chaoxing.com/upload";
const LOGIN_URL = "https://passport2.chaoxing.com/fanyalogin";
const TRANSFER_KEY = "u2oh6Vu^HWe4_AES";
const COOKIE_TTL = 12 * 3600;

/** AES-128-CBC, key = IV = TRANSFER_KEY, PKCS#7 padding, base64. */
async function encryptByAes(message: string, key: string): Promise<string> {
  const k = new TextEncoder().encode(key);
  const ck = await crypto.subtle.importKey("raw", k, "AES-CBC", false, ["encrypt"]);
  const ct = await crypto.subtle.encrypt({ name: "AES-CBC", iv: k.slice(0, 16) }, ck, new TextEncoder().encode(message));
  return toBase64(ct);
}

/** Go's url.QueryEscape: keeps A-Za-z0-9-_.~, space → '+', everything else %XX. */
function goQueryEscape(s: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(s)) {
    const ch = String.fromCharCode(b);
    if (/[A-Za-z0-9\-_.~]/.test(ch)) out += ch;
    else if (b === 0x20) out += "+";
    else out += "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

/** Numbers arrive as numbers or numeric strings. */
const intStr = (v: unknown): number => {
  const n = typeof v === "number" ? v : parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? n : 0;
};

/** uploadDate: ms timestamp (number or string) or "YYYY-MM-DD HH:mm[:ss]" (UTC). */
function parseUploadDate(v: unknown): number | undefined {
  if (typeof v === "number") return v || undefined;
  const s = String(v ?? "");
  if (/^-?\d+$/.test(s)) return +s || undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] ?? 0)) : undefined;
}

function fileToObj(f: Json): Obj {
  const c: Json = f.content ?? {};
  if (c.folderName) {
    return { id: String(f.id), name: c.folderName, size: 0, isDir: true, modified: f.inserttime || undefined };
  }
  // Files uploaded from the mobile app have no fileId; objectId is the same value.
  const fileId = c.fileId || c.objectId || "";
  const name = String(c.name ?? "");
  return {
    id: `${f.id}$${fileId}`,
    name,
    size: intStr(c.size),
    isDir: false,
    modified: parseUploadDate(c.uploadDate),
    mime: mimeFromName(name),
  };
}

/** Upload-done param, serialised with the field order and zero values of OpenList's struct. */
const PARAM_FIELDS: [string, unknown][] = [
  ["disableOpt", false], ["resid", 0], ["crc", ""], ["puid", 0], ["isfile", false], ["pantype", ""],
  ["size", 0], ["name", ""], ["objectId", ""], ["restype", ""], ["uploadDate", 0], ["modifyDate", 0],
  ["uploadDateFormat", ""], ["residstr", ""], ["suffix", ""], ["preview", ""], ["thumbnail", ""],
  ["creator", 0], ["duration", 0], ["isImg", false], ["previewUrl", ""], ["filetype", ""], ["filepath", ""],
  ["sort", 0], ["topsort", 0], ["resTypeValue", 0], ["extinfo", ""],
];

export default defineDriver<Config>({
  manifest: {
    name: "chaoxing",
    displayName: "超星小组盘",
    version: "1.0.0",
    sdk: 1,
    description: "超星 (ChaoXing) group drive. Single file limit 2 GB, no total quota.",
    openlist: ["ChaoXingGroupDrive"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "userName", label: "用户名", type: "string", required: true, help: "超星用户名" },
      { key: "password", label: "密码", type: "password", required: true },
      {
        key: "bbsid",
        label: "bbsid",
        type: "string",
        required: true,
        help: "登录超星后进入个人空间 → 小组，新建小组并点进去，URL 中的 bbsid 参数",
      },
      { key: "rootFolderId", label: "根文件夹 ID", type: "string", default: "-1" },
      { key: "cookie", label: "Cookie", type: "password", help: "可不填，程序会自动登录获取" },
    ],
  },

  create(ctx) {
    const c = ctx.config;

    async function login(): Promise<string> {
      const form = new FormData();
      form.append("uname", await encryptByAes(c.userName, TRANSFER_KEY));
      form.append("password", await encryptByAes(c.password, TRANSFER_KEY));
      form.append("t", "true");
      const res = await ctx.fetch(LOGIN_URL, { method: "POST", body: form });
      await res.body?.cancel();
      const cookies = res.headers.getSetCookie().map((s) => s.split(";")[0].trim()).filter((s) => s.includes("="));
      if (!cookies.length) throw new DriverError("UNAUTHORIZED", "login failed: no cookie returned (wrong username/password?)");
      return cookies.join("; ");
    }

    let inflight: Promise<string> | null = null;
    /** Cookie from a fresh login (cached 12h like OpenList's cron); falls back to the configured cookie if login fails. */
    async function cookie(force = false): Promise<string> {
      if (!force) {
        const cached = await ctx.state.get<string>("cookie");
        if (cached) return cached;
      }
      inflight ??= (async () => {
        let ck: string;
        try {
          ck = await login();
        } catch (e) {
          if (!c.cookie) throw e;
          ctx.log.warn("chaoxing login failed, using the configured cookie");
          ck = c.cookie;
        }
        await ctx.state.set("cookie", ck, COOKIE_TTL);
        if (ck !== c.cookie) await ctx.saveConfig({ cookie: ck });
        return ck;
      })().finally(() => (inflight = null));
      return inflight;
    }

    /**
     * GET/POST helper. A non-JSON answer (login page) means the cookie is stale: log in again once.
     * Only used for requests whose failure leaves nothing half-done, so the retry is safe.
     */
    async function request<T = Json>(url: string, query?: Record<string, string>, method = "GET", ua = BASE_UA): Promise<T> {
      const u = new URL(url);
      if (query) for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      for (let attempt = 0; ; attempt++) {
        const res = await ctx.fetch(u.toString(), {
          method,
          headers: {
            cookie: await cookie(attempt > 0),
            accept: "application/json, text/plain, */*",
            referer: REFERER,
            "user-agent": ua,
          },
        });
        const text = await res.text();
        if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
        try {
          return JSON.parse(text) as T;
        } catch {
          if (attempt === 0) continue;
          throw new DriverError("UNAUTHORIZED", "unexpected non-JSON response (cookie expired?)");
        }
      }
    }

    const api = <T = Json>(path: string, query: Record<string, string>) => request<T>(API + path, query);

    const check = (r: Json, ok: boolean) => {
      if (!ok) throw new DriverError("UPSTREAM", `error:${typeof r.msg === "string" ? r.msg : JSON.stringify(r.msg ?? r.result)}`);
    };

    const recId = (o: Obj) => (o.id ?? "").split("$")[0];

    async function getFiles(parent: string): Promise<Json[]> {
      const folders = await api("/pc/resource/getResourceList", { bbsid: c.bbsid, folderId: parent, recType: "1" });
      if (folders.result !== 1) throw new DriverError("UPSTREAM", `error code is:${folders.result}`);
      const files = await api("/pc/resource/getResourceList", { bbsid: c.bbsid, folderId: parent, recType: "2" });
      return [...(folders.list ?? []), ...(files.list ?? [])];
    }

    async function remove(obj: Obj) {
      const r = obj.isDir
        ? await api("/pc/resource/deleteResourceFolder", { bbsid: c.bbsid, folderIds: obj.id ?? "" })
        : await api("/pc/resource/deleteResourceFile", { bbsid: c.bbsid, recIds: recId(obj) });
      check(r, r.result === 1);
    }

    const driver: Driver = {
      async init() {
        await cookie();
      },

      async root() {
        return { id: c.rootFolderId || "-1", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        return (await getFiles(dir.id ?? "-1")).map(fileToObj);
      },

      async link(file) {
        const fileId = (file.id ?? "").split("$")[1];
        if (!fileId) throw new DriverError("NOT_FOUND", "file id missing");
        const r = await request<Json>(`${DOWNLOAD_API}/screen/note_note/files/status/${encodeURIComponent(fileId)}`, undefined, "POST", UA);
        if (!r.download) throw new DriverError("UPSTREAM", `no download url: ${r.msg ?? ""}`);
        return {
          url: r.download,
          headers: { cookie: await cookie(), referer: REFERER, "user-agent": UA },
          expiresAt: Date.now() + 10 * 60_000,
        };
      },

      async mkdir(parent, name) {
        const r = await api("/pc/resource/addResourceFolder", { bbsid: c.bbsid, name, pid: parent.id ?? "-1" });
        check(r, r.result === 1);
      },

      async move(obj, dst) {
        const q: Record<string, string> = obj.isDir
          ? { bbsid: c.bbsid, folderIds: obj.id ?? "", targetId: dst.id ?? "-1" }
          : { bbsid: c.bbsid, recIds: recId(obj), targetId: dst.id ?? "-1" };
        const r = await api("/pc/resource/moveResource", q);
        check(r, r.status === true);
      },

      async rename(obj, newName) {
        if (!obj.isDir) throw new DriverError("NOT_SUPPORTED", "此网盘不支持修改文件名");
        const r = await api("/pc/resource/updateResourceFolderName", { bbsid: c.bbsid, folderId: obj.id ?? "", name: newName });
        check(r, r.result === 1);
      },

      remove,

      async put(dir, file) {
        const pid = dir.id ?? "-1";
        // Upstream does not overwrite: remember an existing same-name file and delete it after a successful upload.
        const existing = (await getFiles(pid)).map(fileToObj).find((o) => !o.isDir && o.name === file.name);

        const cfg = await request<Json>(UPLOAD_CONFIG_URL);
        if (cfg.result !== 1) throw new DriverError("UPSTREAM", "get upload data error");
        const token = String(cfg.msg?.token ?? "");
        const puid = String(cfg.msg?.puid ?? 0);

        const { body: data, size } = await fileBody(file);
        const boundary = "----cfpan" + crypto.randomUUID().replace(/-/g, "");
        const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        const enc = new TextEncoder();
        const head = enc.encode(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${esc(file.name)}"\r\n` +
            `Content-Type: application/octet-stream\r\n\r\n`,
        );
        const tail = enc.encode(
          `\r\n--${boundary}\r\nContent-Disposition: form-data; name="_token"\r\n\r\n${token}\r\n` +
            `--${boundary}\r\nContent-Disposition: form-data; name="puid"\r\n\r\n${puid}\r\n--${boundary}--\r\n`,
        );
        const fl = new FixedLengthStream(head.byteLength + size + tail.byteLength);
        (async () => {
          const w = fl.writable.getWriter();
          await w.write(head);
          if (data instanceof ArrayBuffer) await w.write(new Uint8Array(data));
          else {
            const reader = data.getReader();
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              await w.write(value);
            }
          }
          await w.write(tail);
          await w.close();
        })().catch((e) => fl.writable.abort(e).catch(() => {}));

        const res = await ctx.fetch(UPLOAD_URL, {
          method: "POST",
          headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
          body: fl.readable,
        });
        // resid is an int64 that may exceed 2^53: keep its digits as a string.
        const text = (await res.text()).replace(/"resid"\s*:\s*(-?\d+)/g, '"resid":"$1"');
        let up: Json;
        try {
          up = JSON.parse(text);
        } catch {
          throw errorFromStatus(res.ok ? 502 : res.status, `upload failed: ${text.slice(0, 200)}`);
        }
        if (up.msg !== "success") throw new DriverError("UPSTREAM", `upload failed: ${up.msg ?? text.slice(0, 200)}`);

        const d: Json = up.data ?? {};
        const param: Json = {};
        for (const [k, zero] of PARAM_FIELDS) param[k] = d[k] ?? zero;
        const params = JSON.stringify({ cataid: "100000019", key: up.objectId ?? "", param }).replace(
          /"resid":"(-?\d+)"/g,
          '"resid":$1',
        );
        // OpenList escapes the JSON itself and then the query encoder escapes it again.
        const r = await api("/pc/resource/addResource", {
          bbsid: c.bbsid,
          pid,
          type: "yunpan",
          params: goQueryEscape(`[${params}]`),
        });
        check(r, r.result === 1);
        if (existing) await remove(existing);
      },
    };
    return driver;
  },
});
