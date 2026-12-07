/**
 * 夸克网盘 / UC网盘 (cookie, web API) driver. Id-based.
 * Port of OpenList's `quark_uc` package, which registers the same code as two drivers
 * ("Quark" and "UC"); here the `site` option selects between them.
 */
import { DriverError, defineDriver, digest, errorFromStatus, mimeFromName, toBase64, toHex, type Driver, type FileStream, type Obj } from "@cf-pan/sdk";

interface Config {
  site: "quark" | "uc";
  cookie: string;
  rootFolderId: string;
  orderBy: string;
  orderDirection: string;
  useTransCodingAddress: boolean;
  onlyListVideoFile: boolean;
}

interface SiteConf {
  ua: string;
  referer: string;
  api: string;
  pr: string;
}

const SITES: Record<Config["site"], SiteConf> = {
  quark: {
    ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch",
    referer: "https://pan.quark.cn",
    api: "https://drive.quark.cn/1/clouddrive",
    pr: "ucpro",
  },
  uc: {
    ua: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) uc-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch",
    referer: "https://drive.uc.cn",
    api: "https://pc-api.uc.cn/1/clouddrive",
    pr: "UCBrowser",
  },
};

const OSS_UA = "aliyun-sdk-js/6.6.1 Chrome 98.0.4758.80 on Windows 10 64-bit";
/** Uploads must be hashed (MD5+SHA1) before the first part is sent, so the file is buffered in memory. */
const MAX_PUT = 80 * 1024 * 1024;

interface QFile {
  fid: string;
  file_name: string;
  category: number;
  size: number;
  file: boolean;
  created_at: number;
  updated_at: number;
}

interface UpPre {
  data: {
    task_id: string;
    finish: boolean;
    upload_id: string;
    obj_key: string;
    upload_url: string;
    fid: string;
    bucket: string;
    callback: { callbackUrl: string; callbackBody: string };
    auth_info: string;
  };
  metadata: { part_size: number };
}

const unescapeHtml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|#39);/gi, (m, e: string) => {
    const l = e.toLowerCase();
    if (l === "amp") return "&";
    if (l === "lt") return "<";
    if (l === "gt") return ">";
    if (l === "quot") return '"';
    if (l === "apos") return "'";
    if (l.startsWith("#x")) return String.fromCodePoint(parseInt(l.slice(2), 16));
    if (l.startsWith("#")) return String.fromCodePoint(parseInt(l.slice(1), 10));
    return m;
  });

/** Replace or append `name=value` in a Cookie header string. */
function setCookie(cookie: string, name: string, value: string): string {
  const parts = cookie
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  let found = false;
  const out = parts.map((p) => {
    const i = p.indexOf("=");
    if (i > 0 && p.slice(0, i).trim() === name) {
      found = true;
      return `${name}=${value}`;
    }
    return p;
  });
  if (!found) out.push(`${name}=${value}`);
  return out.join("; ");
}

/** Read a whole upload into one buffer, refusing files above `max` bytes. */
async function readAll(file: FileStream, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooBig = () => new DriverError("NOT_SUPPORTED", `files above ${max >> 20} MiB cannot be uploaded to this storage (it needs the file hash before the upload starts)`);
  if (file.size > max) {
    await file.stream.cancel();
    throw tooBig();
  }
  const reader = file.stream.getReader();
  if (file.size >= 0) {
    const buf = new Uint8Array(file.size);
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > buf.length) throw new DriverError("UPSTREAM", "upload stream longer than declared size");
      buf.set(value, n);
      n += value.length;
    }
    if (n !== buf.length) throw new DriverError("UPSTREAM", "upload stream shorter than declared size");
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let o = 0;
  for (const ch of chunks) {
    buf.set(ch, o);
    o += ch.length;
  }
  return buf;
}

export default defineDriver<Config>({
  manifest: {
    name: "quark-uc",
    displayName: "夸克网盘 / UC网盘",
    version: "1.0.0",
    sdk: 1,
    description: "Quark Drive (夸克网盘) or UC Drive (UC网盘) with a web cookie.",
    openlist: ["Quark", "UC"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      {
        key: "site",
        label: "Site",
        type: "select",
        required: true,
        default: "quark",
        options: [
          { label: "夸克网盘 (Quark)", value: "quark" },
          { label: "UC网盘 (UC)", value: "uc" },
        ],
      },
      {
        key: "cookie",
        label: "Cookie",
        type: "text",
        secret: true,
        required: true,
        help: "Cookie of pan.quark.cn (Quark) or drive.uc.cn (UC) after logging in, copied from the browser dev tools.",
      },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "none",
        options: ["none", "file_type", "file_name", "updated_at"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "asc",
        options: ["asc", "desc"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "useTransCodingAddress",
        label: "Use transcoding address",
        type: "boolean",
        default: false,
        help: "You can watch the transcoded video and support 302 redirection (Quark only).",
      },
      { key: "onlyListVideoFile", label: "Only list video files", type: "boolean", default: false },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const site = SITES[c.site] ?? SITES.quark;
    const isQuark = c.site !== "uc";
    const transcoding = () => isQuark && !!c.useTransCodingAddress;

    async function updateCookies(res: Response) {
      let cookie = c.cookie;
      for (const sc of res.headers.getSetCookie()) {
        const m = /^\s*([^=;\s]+)=([^;]*)/.exec(sc);
        if (!m) continue;
        if (m[1] === "__puus" || (m[1] === "__pus" && transcoding())) cookie = setCookie(cookie, m[1], m[2]);
      }
      if (cookie !== c.cookie) await ctx.saveConfig({ cookie });
    }

    async function request<T = any>(
      method: "GET" | "POST",
      path: string,
      opts: { query?: Record<string, string>; body?: unknown; headers?: Record<string, string> } = {},
    ): Promise<T> {
      const u = new URL(site.api + path);
      u.searchParams.set("pr", site.pr);
      u.searchParams.set("fr", "pc");
      for (const [k, v] of Object.entries(opts.query ?? {})) u.searchParams.set(k, v);
      const headers: Record<string, string> = {
        cookie: c.cookie,
        accept: "application/json, text/plain, */*",
        referer: site.referer,
        ...opts.headers,
      };
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      const res = await ctx.fetch(u.toString(), { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
      await updateCookies(res);
      const text = await res.text();
      let data: any = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 200) || res.statusText);
      }
      const status = Number(data?.status ?? res.status);
      const code = Number(data?.code ?? 0);
      if (!res.ok || status >= 400 || code !== 0) {
        const msg: string = data?.message || `HTTP ${res.status}`;
        if (msg === "file is doloading[同名冲突]") throw new DriverError("ALREADY_EXISTS", msg);
        if (code === 31001 || /require login|login/i.test(msg)) throw new DriverError("UNAUTHORIZED", msg);
        throw errorFromStatus(status >= 400 ? status : res.status >= 400 ? res.status : 502, msg);
      }
      return data as T;
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const toObj = (f: QFile): Obj => {
      const name = unescapeHtml(f.file_name);
      return {
        id: f.fid,
        name,
        size: f.size ?? 0,
        isDir: !f.file,
        modified: f.updated_at || undefined,
        created: f.created_at || undefined,
        mime: f.file ? mimeFromName(name) : undefined,
        extra: { category: f.category },
      };
    };

    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    async function uploadAuth(pre: UpPre, authMeta: string): Promise<string> {
      const r = await request<{ data: { auth_key: string } }>("POST", "/file/upload/auth", {
        body: { auth_info: pre.data.auth_info, auth_meta: authMeta, task_id: pre.data.task_id },
      });
      return r.data.auth_key;
    }

    const ossUrl = (pre: UpPre) => `https://${pre.data.bucket}.${pre.data.upload_url.replace(/^https?:\/\//, "")}/${pre.data.obj_key}`;

    async function upPart(pre: UpPre, mime: string, partNumber: number, chunk: Uint8Array<ArrayBuffer>): Promise<string> {
      const time = new Date().toUTCString();
      const authKey = await uploadAuth(
        pre,
        `PUT\n\n${mime}\n${time}\nx-oss-date:${time}\nx-oss-user-agent:${OSS_UA}\n/${pre.data.bucket}/${pre.data.obj_key}?partNumber=${partNumber}&uploadId=${pre.data.upload_id}`,
      );
      const u = new URL(ossUrl(pre));
      u.searchParams.set("partNumber", String(partNumber));
      u.searchParams.set("uploadId", pre.data.upload_id);
      const res = await ctx.fetch(u.toString(), {
        method: "PUT",
        headers: {
          authorization: authKey,
          "content-type": mime,
          referer: "https://pan.quark.cn/",
          "x-oss-date": time,
          "x-oss-user-agent": OSS_UA,
        },
        body: chunk,
      });
      if (res.status !== 200) throw new DriverError("UPSTREAM", `up status: ${res.status}, error: ${(await res.text()).slice(0, 300)}`);
      await res.body?.cancel();
      return res.headers.get("etag") ?? "";
    }

    async function upCommit(pre: UpPre, etags: string[]) {
      const time = new Date().toUTCString();
      let body = `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>\n`;
      etags.forEach((e, i) => (body += `<Part>\n<PartNumber>${i + 1}</PartNumber>\n<ETag>${e}</ETag>\n</Part>\n`));
      body += "</CompleteMultipartUpload>";
      const contentMd5 = toBase64(await digest("MD5", body));
      const callback = toBase64(
        new TextEncoder().encode(JSON.stringify({ callbackUrl: pre.data.callback.callbackUrl, callbackBody: pre.data.callback.callbackBody })),
      );
      const authKey = await uploadAuth(
        pre,
        `POST\n${contentMd5}\napplication/xml\n${time}\nx-oss-callback:${callback}\nx-oss-date:${time}\nx-oss-user-agent:${OSS_UA}\n/${pre.data.bucket}/${pre.data.obj_key}?uploadId=${pre.data.upload_id}`,
      );
      const u = new URL(ossUrl(pre));
      u.searchParams.set("uploadId", pre.data.upload_id);
      const res = await ctx.fetch(u.toString(), {
        method: "POST",
        headers: {
          authorization: authKey,
          "content-md5": contentMd5,
          "content-type": "application/xml",
          referer: "https://pan.quark.cn/",
          "x-oss-callback": callback,
          "x-oss-date": time,
          "x-oss-user-agent": OSS_UA,
        },
        body,
      });
      if (res.status !== 200) throw new DriverError("UPSTREAM", `up status: ${res.status}, error: ${(await res.text()).slice(0, 300)}`);
      await res.body?.cancel();
    }

    const driver: Driver = {
      async init() {
        if (!c.cookie) throw new DriverError("INVALID_CONFIG", "cookie is required");
        await request("GET", "/config");
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        const size = 100;
        const query: Record<string, string> = {
          pdir_fid: id(dir),
          _size: String(size),
          _fetch_total: "1",
          fetch_all_file: "1",
          fetch_risk_file_name: "1",
        };
        if (c.orderBy && c.orderBy !== "none") query._sort = `file_type:asc,${c.orderBy}:${c.orderDirection || "asc"}`;
        for (let page = 1; ; page++) {
          query._page = String(page);
          const r = await request<{ data: { list: QFile[] }; metadata: { _total: number } }>("GET", "/file/sort", { query });
          for (const f of r.data?.list ?? []) {
            if (c.onlyListVideoFile && f.file && f.category !== 1) continue;
            out.push(toObj(f));
          }
          if (page * size >= (r.metadata?._total ?? 0)) break;
        }
        return out;
      },

      async link(file) {
        if (transcoding() && file.extra?.category === 1 && file.size > 0) {
          const r = await request<{ data: { video_list?: { video_info?: { url?: string } }[] } }>("POST", "/file/v2/play/project", {
            headers: { "user-agent": site.ua },
            body: { fid: id(file), resolutions: "low,normal,high,super,2k,4k", supports: "fmp4_av,m3u8,dolby_vision" },
          });
          const url = r.data?.video_list?.find((v) => v.video_info?.url)?.video_info?.url;
          if (!url) throw new DriverError("NOT_FOUND", "no link found");
          return { url, expiresAt: Date.now() + 10 * 60_000 };
        }
        const r = await request<{ data: { download_url: string }[] }>("POST", "/file/download", {
          headers: { "user-agent": site.ua },
          body: { fids: [id(file)] },
        });
        const url = r.data?.[0]?.download_url;
        if (!url) throw new DriverError("UPSTREAM", "no download url");
        return {
          url,
          headers: { Cookie: c.cookie, Referer: site.referer, "User-Agent": site.ua },
          expiresAt: Date.now() + 10 * 60_000,
        };
      },

      async mkdir(parent, name) {
        await request("POST", "/file", { body: { dir_init_lock: false, dir_path: "", file_name: name, pdir_fid: id(parent) } });
        await sleep(1000);
      },

      async move(obj, dst) {
        await request("POST", "/file/move", { body: { action_type: 1, exclude_fids: [], filelist: [id(obj)], to_pdir_fid: id(dst) } });
      },

      async rename(obj, newName) {
        await request("POST", "/file/rename", { body: { fid: id(obj), file_name: newName } });
      },

      async remove(obj) {
        await request("POST", "/file/delete", { body: { action_type: 1, exclude_fids: [], filelist: [id(obj)] } });
      },

      async put(dir, file) {
        const buf = await readAll(file, MAX_PUT);
        const mime = file.mime || mimeFromName(file.name);
        const [md5, sha1] = await Promise.all([digest("MD5", buf), digest("SHA-1", buf)]);
        const now = Date.now();
        const pre = await request<UpPre>("POST", "/file/upload/pre", {
          body: {
            ccp_hash_update: true,
            dir_name: "",
            file_name: file.name,
            format_type: mime,
            l_created_at: now,
            l_updated_at: now,
            pdir_fid: id(dir),
            size: buf.length,
          },
        });
        const hash = await request<{ data: { finish: boolean } }>("POST", "/file/update/hash", {
          body: { md5: toHex(md5), sha1: toHex(sha1), task_id: pre.data.task_id },
        });
        if (hash.data?.finish) return;
        const partSize = pre.metadata.part_size;
        if (!(partSize > 0)) throw new DriverError("UPSTREAM", "invalid part size");
        const etags: string[] = [];
        for (let off = 0, n = 1; off < buf.length; off += partSize, n++) {
          etags.push(await upPart(pre, mime, n, buf.subarray(off, Math.min(off + partSize, buf.length))));
        }
        await upCommit(pre, etags);
        await request("POST", "/file/upload/finish", { body: { obj_key: pre.data.obj_key, task_id: pre.data.task_id } });
        await sleep(1000);
      },
    };
    return driver;
  },
});
