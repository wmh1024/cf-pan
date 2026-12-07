/**
 * 城通网盘 (CtFile) driver, through the CtFile OpenAPI (REST v1, POST JSON + session token).
 * Id-based: folder ids look like "d123", file ids like "f456"; the root is "d0".
 */
import { DriverError, defineDriver, md5Hex, type Driver, type FileStream, type Obj } from "@cf-pan/sdk";

interface Config {
  session: string;
  cloudType: "public" | "private";
  baseUrl: string;
  orderBy: "name" | "size" | "time";
  orderDirection: "asc" | "desc";
  userAgent: string;
  rootFolderId: string;
}

type Json = Record<string, any>;

const DEFAULT_BASE_URL = "https://rest.ctfile.com/v1";
const DEFAULT_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const ROOT_FOLDER_ID = "d0";
const MAX_LIST_PAGES = 500;
/** The upload ticket needs the MD5 of the whole file up front, so uploads are buffered in memory. */
const MAX_UPLOAD = 90 * 1024 * 1024;
const SESSION_EXPIRED = "session expired (401); regenerate the session token under 开放接口登录密钥管理";

class ApiError extends Error {
  constructor(
    readonly code: number,
    readonly apiMessage: string,
    readonly raw: Json,
  ) {
    super(`CtFile API error (code=${code}): ${apiMessage}`);
  }
}

const toInt = (v: unknown): number => {
  if (typeof v === "number") return Math.trunc(v);
  if (typeof v === "string") {
    const n = parseInt(v, 10);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
};
const toStr = (v: unknown): string => (v == null ? "" : String(v));

/** "d123" → "123", "f456" → "456"; other ids unchanged. */
const stripIdPrefix = (id: string) => (/^[df]\d/.test(id) ? id.slice(1) : id);

const normFolder = (id: string | undefined) => (!id || id === "0" ? ROOT_FOLDER_ID : id);

/** CtFile dates: unix seconds (number or string) or "YYYY-MM-DD HH:mm:ss" (UTC). */
function parseDate(v: unknown): number | undefined {
  if (typeof v === "number") return v > 0 ? v * 1000 : undefined;
  if (typeof v !== "string" || !v) return undefined;
  if (/^\d+$/.test(v)) return +v > 0 ? +v * 1000 : undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})Z?$/.exec(v);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function toDriverError(e: ApiError): DriverError {
  const msg = e.message;
  if (e.code === 401) return new DriverError("UNAUTHORIZED", SESSION_EXPIRED);
  if (e.code === 403) return new DriverError("FORBIDDEN", msg);
  if (e.code === 404) return new DriverError("NOT_FOUND", msg);
  if (e.code === 409) return new DriverError("ALREADY_EXISTS", msg);
  if (e.code === 429) return new DriverError("RATE_LIMITED", msg);
  return new DriverError("UPSTREAM", msg);
}

/** Read a stream fully into one buffer (pre-allocated when the size is known). */
async function readAll(file: FileStream): Promise<Uint8Array> {
  if (file.size < 0) {
    const buf = new Uint8Array(await new Response(file.stream).arrayBuffer());
    if (buf.byteLength > MAX_UPLOAD) throw new DriverError("FORBIDDEN", `file too large for this driver (max ${MAX_UPLOAD} bytes)`);
    return buf;
  }
  const out = new Uint8Array(file.size);
  let n = 0;
  const reader = file.stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > out.byteLength) throw new DriverError("INTERNAL", "upload stream longer than declared size");
    out.set(value, n);
    n += value.byteLength;
  }
  if (n !== out.byteLength) throw new DriverError("INTERNAL", "upload stream shorter than declared size");
  return out;
}

export default defineDriver<Config>({
  manifest: {
    name: "ctfile",
    displayName: "城通网盘",
    version: "1.0.0",
    sdk: 1,
    description: "城通网盘 (CtFile) through the official OpenAPI with a session token.",
    openlist: ["CtFile"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "session",
        label: "Session",
        type: "password",
        required: true,
        help: "OpenAPI session token, generated in the CtFile backend under 「开放接口登录密钥管理」.",
      },
      {
        key: "cloudType",
        label: "Cloud type",
        type: "select",
        default: "public",
        options: [
          { label: "public", value: "public" },
          { label: "private", value: "private" },
        ],
      },
      { key: "baseUrl", label: "Base URL", type: "url", default: DEFAULT_BASE_URL, help: "API base URL" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "name",
        options: ["name", "size", "time"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "asc",
        options: ["asc", "desc"].map((v) => ({ label: v, value: v })),
      },
      { key: "userAgent", label: "User agent", type: "string", default: DEFAULT_UA },
      { key: "rootFolderId", label: "Root folder ID", type: "string", default: "0" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const ns = () => (c.cloudType === "private" ? "private" : "public");
    const baseUrl = () => (c.baseUrl || "").replace(/\/+$/, "") || DEFAULT_BASE_URL;
    const ua = () => c.userAgent || DEFAULT_UA;
    const orderby = () => {
      const keys: Record<string, string> = { name: "az", size: "big", time: "new" };
      const rev: Record<string, string> = { az: "za", big: "small", new: "old" };
      const base = keys[c.orderBy] ?? "az";
      return c.orderDirection === "desc" ? rev[base] : base;
    };

    /** POST JSON with the session; retries network errors, HTTP 429/5xx and code 429. */
    async function post(path: string, body: Json = {}): Promise<Json> {
      const session = (c.session || "").trim();
      if (!session) throw new DriverError("INVALID_CONFIG", "session is not configured");
      const data = JSON.stringify({ ...body, session });
      let last = "";
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await sleep(300 * attempt);
        let res: Response;
        try {
          res = await ctx.fetch(baseUrl() + path, {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json", "user-agent": ua() },
            body: data,
          });
        } catch (e) {
          last = e instanceof Error ? e.message : String(e);
          continue;
        }
        if (res.status === 429 || res.status >= 500) {
          await res.body?.cancel();
          last = `HTTP ${res.status}`;
          continue;
        }
        const text = await res.text();
        let result: Json;
        try {
          result = JSON.parse(text);
        } catch {
          throw new DriverError("UPSTREAM", `${path}: non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}`);
        }
        const code = toInt(result.code);
        if (code === 401) throw new DriverError("UNAUTHORIZED", SESSION_EXPIRED);
        if (code === 429) {
          last = "rate limited (code 429)";
          continue;
        }
        return result;
      }
      if (last.startsWith("HTTP 429") || last.startsWith("rate limited")) throw new DriverError("RATE_LIMITED", `${path}: ${last}`);
      throw new DriverError("UPSTREAM", `${path} failed after retries: ${last}`);
    }

    /** `post` + require code 200 (a missing code counts as success). Throws ApiError otherwise. */
    async function callRaw(path: string, body?: Json): Promise<Json> {
      const result = await post(path, body);
      if ("code" in result) {
        const code = toInt(result.code);
        if (code !== 200) throw new ApiError(code, toStr(result.message), result);
      }
      return result;
    }

    const wrap = async <T>(p: Promise<T>): Promise<T> => {
      try {
        return await p;
      } catch (e) {
        throw e instanceof ApiError ? toDriverError(e) : e;
      }
    };

    const call = (path: string, body?: Json) => wrap(callRaw(path, body));

    /** Single-id endpoint: try one id form, on 400/404 retry with the other (with/without d/f prefix). */
    async function callWithId(path: string, idKey: string, id: string, extra: Json, prefer: "raw" | "stripped") {
      const stripped = stripIdPrefix(id);
      const [primary, secondary] = prefer === "stripped" ? [stripped, id] : [id, stripped];
      try {
        return await callRaw(path, { ...extra, [idKey]: primary });
      } catch (e) {
        if (e instanceof ApiError && (e.code === 400 || e.code === 404) && primary !== secondary)
          return call(path, { ...extra, [idKey]: secondary });
        throw e instanceof ApiError ? toDriverError(e) : e;
      }
    }

    /** Multi-id endpoint: comma-separated string first, JSON array on 400/404/405. */
    async function callWithIds(path: string, ids: string[], extra: Json = {}) {
      try {
        return await callRaw(path, { ...extra, ids: ids.join(",") });
      } catch (e) {
        if (e instanceof ApiError && (e.code === 400 || e.code === 404 || e.code === 405)) return call(path, { ...extra, ids });
        throw e instanceof ApiError ? toDriverError(e) : e;
      }
    }

    const id = (o: Obj) => o.id ?? "";

    async function listFolders(folderId: string): Promise<Obj[]> {
      const r = await call(`/${ns()}/folder/list`, { folder_id: normFolder(folderId), orderby: orderby() });
      const items: unknown[] = Array.isArray(r.results) ? r.results : [];
      const out: Obj[] = [];
      for (const m of items) {
        if (!m || typeof m !== "object") continue;
        const f = m as Json;
        const t = parseDate(f.date);
        out.push({ id: toStr(f.key), name: toStr(f.name), size: 0, isDir: true, modified: t, created: t });
      }
      return out;
    }

    async function listFiles(folderId: string): Promise<Obj[]> {
      const out: Obj[] = [];
      let start = 0;
      let prevFirst = "";
      for (let page = 0; page < MAX_LIST_PAGES; page++) {
        const r = await call(`/${ns()}/file/list`, { folder_id: normFolder(folderId), start, orderby: orderby() });
        const items: unknown[] = Array.isArray(r.results) ? r.results : [];
        if (items.length === 0) break;
        // Guard against the server ignoring `start`.
        const first = items[0] && typeof items[0] === "object" ? toStr((items[0] as Json).key) : "";
        if (page > 0 && first === prevFirst) break;
        prevFirst = first;
        for (const m of items) {
          if (!m || typeof m !== "object") continue;
          const f = m as Json;
          const t = parseDate(f.date);
          out.push({ id: toStr(f.key), name: toStr(f.name), size: toInt(f.size), isDir: false, modified: t, created: t });
        }
        start += items.length;
      }
      return out;
    }

    /** POST name + filesize + file as multipart/form-data to the presigned upload URL. */
    async function multipartUpload(uploadUrl: string, name: string, content: Uint8Array) {
      const boundary = "----cfpan" + crypto.randomUUID().replace(/-/g, "");
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
      const enc = new TextEncoder();
      const head = enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${name}\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="filesize"\r\n\r\n${content.byteLength}\r\n` +
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${esc(name)}"\r\n` +
          `Content-Type: application/octet-stream\r\n\r\n`,
      );
      const tail = enc.encode(`\r\n--${boundary}--\r\n`);
      const total = head.byteLength + content.byteLength + tail.byteLength;
      const fl = new FixedLengthStream(total);
      (async () => {
        const w = fl.writable.getWriter();
        await w.write(head);
        await w.write(content);
        await w.write(tail);
        await w.close();
      })().catch(() => {});
      const res = await ctx.fetch(uploadUrl, {
        method: "POST",
        headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "user-agent": ua() },
        body: fl.readable,
      });
      const text = await res.text();
      if (res.status !== 200) throw new DriverError("UPSTREAM", `upload HTTP ${res.status}: ${text.slice(0, 200)}`);
      let r: Json;
      try {
        r = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `upload returned non-JSON: ${text.slice(0, 200)}`);
      }
      const code = toInt(r.code);
      if (code !== 200) throw new DriverError("UPSTREAM", `upload failed (code=${code}): ${toStr(r.message)}`);
    }

    const driver: Driver = {
      async init() {
        if (!(c.session || "").trim())
          throw new DriverError("INVALID_CONFIG", "session is required; generate one in the CtFile backend under 「开放接口登录密钥管理」");
        await call("/user/info/profile");
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const folderId = id(dir) || ROOT_FOLDER_ID;
        const folders = await listFolders(folderId);
        const files = await listFiles(folderId);
        return [...folders, ...files];
      },

      async link(file) {
        const r = await callWithId(`/${ns()}/file/fetch_url`, "file_id", id(file), {}, "stripped");
        const url = toStr(r.download_url);
        if (!url) throw new DriverError("UPSTREAM", "fetch_url returned empty download_url");
        return { url, headers: { "user-agent": ua() } };
      },

      async mkdir(parent, name) {
        let folderId: string;
        try {
          const r = await callRaw(`/${ns()}/folder/create`, {
            folder_id: normFolder(id(parent)),
            name,
            description: "",
            is_hidden: false,
          });
          folderId = toStr(r.folder_id) || toStr(r.path);
        } catch (e) {
          // 403 carrying a folder_id: the folder already exists.
          if (e instanceof ApiError && e.code === 403 && toStr(e.raw.folder_id)) folderId = toStr(e.raw.folder_id);
          else throw e instanceof ApiError ? toDriverError(e) : e;
        }
        const now = Date.now();
        return { id: folderId, name, size: 0, isDir: true, modified: now, created: now };
      },

      async rename(obj, newName) {
        if (obj.isDir) await callWithId(`/${ns()}/folder/modify_meta`, "folder_id", id(obj), { name: newName, is_rename: true }, "raw");
        else await callWithId(`/${ns()}/file/modify_meta`, "file_id", id(obj), { name: newName }, "stripped");
        return { ...obj, name: newName, path: undefined };
      },

      async move(obj, dst) {
        await callWithIds(`/${ns()}/file/move`, [id(obj)], { folder_id: normFolder(id(dst)) });
      },

      async copy(obj, dst) {
        await callWithIds(`/${ns()}/file/copy`, [id(obj)], { folder_id: normFolder(id(dst)) });
      },

      async remove(obj) {
        await callWithIds(`/${ns()}/file/delete`, [id(obj)]);
      },

      async put(dir, file) {
        if (file.size > MAX_UPLOAD) throw new DriverError("FORBIDDEN", `file too large for this driver (max ${MAX_UPLOAD} bytes)`);
        const content = await readAll(file);
        const md5 = await md5Hex(content);
        const size = content.byteLength;
        const r = await call(`/${ns()}/file/upload`, {
          folder_id: normFolder(id(dir)),
          checksum: `${md5}-${size}`,
          size,
          name: file.name,
        });
        if (toInt(r.exists) > 0) return; // instant upload (秒传)
        const uploadUrl = toStr(r.upload_url);
        if (!uploadUrl) throw new DriverError("UPSTREAM", "upload ticket returned no upload_url");
        await multipartUpload(uploadUrl, file.name, content);
      },
    };
    return driver;
  },
});
