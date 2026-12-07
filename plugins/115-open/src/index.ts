/**
 * 115 Open (115开放平台) driver. Id-based, with a path fast-path through `folder/get_info`.
 *
 * Refresh tokens are single use: every refresh rotates both tokens, which are persisted
 * immediately (config + state).
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, sha1Hex, toBase64, type Driver, type Obj } from "@cf-pan/sdk";
import { ossRequest, type OssCreds } from "./oss";

interface Config {
  rootFolderId: string;
  orderBy: string;
  orderDirection: string;
  limitRate: number;
  pageSize: number;
  accessToken: string;
  refreshToken: string;
}

const API = "https://proapi.115.com";
const API_REFRESH_TOKEN = "https://passportapi.115.com/open/refreshToken";
const API_USER_INFO = API + "/open/user/info";
const API_UPLOAD_GET_TOKEN = API + "/open/upload/get_token";
const API_UPLOAD_INIT = API + "/open/upload/init";
const API_MKDIR = API + "/open/folder/add";
const API_GET_FILES = API + "/open/ufile/files";
const API_FOLDER_INFO = API + "/open/folder/get_info";
const API_COPY = API + "/open/ufile/copy";
const API_MOVE = API + "/open/ufile/move";
const API_DOWNURL = API + "/open/ufile/downurl";
const API_UPDATE = API + "/open/ufile/update";
const API_DELETE = API + "/open/ufile/delete";

/** OpenList base.UserAgent */
const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const PRE_HASH_SIZE = 128 * 1024;
const PART_SIZE = 20 * 1024 * 1024; // calPartSize() for files up to 128 GB

/** An API-level error (`state: false`); `apiCode` 430004 means "object not found". */
class ApiError extends DriverError {
  constructor(
    readonly apiCode: number,
    message: string,
  ) {
    super(apiCode === 430004 ? "NOT_FOUND" : String(apiCode).startsWith("401") || apiCode === 99 ? "UNAUTHORIZED" : "UPSTREAM", `code: ${apiCode}, message: ${message}`);
  }
}
/** sdk.ErrObjectNotFound: code 430004 or an empty array from `folder/get_info`. */
const OBJECT_NOT_FOUND = () => new ApiError(430004, "object not found");
const isObjectNotFound = (e: unknown) => e instanceof ApiError && e.apiCode === 430004;

interface File115 {
  fid: string;
  pid?: string;
  fc: string;
  fn: string;
  pc?: string;
  upt?: number;
  uppt?: number;
  sha1?: string;
  fs?: number;
  thumb?: string;
}

interface FolderInfo {
  file_id?: string;
  file_name?: string;
  file_category?: string;
  pick_code?: string;
  sha1?: string;
  size_byte?: number;
  utime?: string;
  ptime?: string;
  paths?: { file_id: string; file_name: string }[];
}

const toObj = (f: File115): Obj => {
  const isDir = f.fc === "0";
  return {
    id: f.fid,
    name: f.fn,
    size: Number(f.fs) || 0,
    isDir,
    modified: f.upt ? Number(f.upt) * 1000 : undefined,
    created: f.uppt ? Number(f.uppt) * 1000 : undefined,
    mime: isDir ? undefined : mimeFromName(f.fn),
    thumb: f.thumb || undefined,
    hash: f.sha1 ? { sha1: f.sha1.toLowerCase() } : undefined,
    extra: { pc: f.pc ?? "", pid: f.pid ?? "" },
  };
};

/** path.Clean for absolute paths. */
function clean(p: string): string {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return "/" + out.join("/");
}
const join = (...parts: string[]) => clean(parts.join("/"));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default defineDriver<Config>({
  manifest: {
    name: "115-open",
    displayName: "115开放平台",
    version: "1.0.0",
    sdk: 1,
    description: "115 Cloud through the official open platform API.",
    openlist: ["115 Open"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        options: ["file_name", "file_size", "user_utime", "file_type"].map((v) => ({ label: v, value: v })),
      },
      { key: "orderDirection", label: "Order direction", type: "select", options: ["asc", "desc"].map((v) => ({ label: v, value: v })) },
      { key: "limitRate", label: "Limit rate", type: "number", default: 1, help: "limit all api request rate ([limit]r/1s)" },
      { key: "pageSize", label: "Page size", type: "number", default: 200, help: "list api per page size of 115open driver" },
      { key: "accessToken", label: "Access token", type: "password", required: true },
      {
        key: "refreshToken",
        label: "Refresh token",
        type: "password",
        required: true,
        help: "From the OpenList 115 Open token page. Refresh tokens are single use and rotated automatically.",
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    let parentPath = "/";
    let refreshing: Promise<string> | null = null;

    const interval = Number(c.limitRate) > 0 ? 1000 / Number(c.limitRate) : 0;
    let nextAt = 0;
    async function waitLimit() {
      if (!interval) return;
      const now = Date.now();
      const at = Math.max(now, nextAt);
      nextAt = at + interval;
      if (at > now) await sleep(at - now);
    }

    const rootId = () => c.rootFolderId || "0";
    const pageSize = () => {
      const n = Number(c.pageSize);
      return n <= 0 ? 200 : Math.min(n, 1150);
    };

    async function tokens() {
      const s = await ctx.state.get<{ accessToken: string; refreshToken: string }>("tokens");
      return { accessToken: s?.accessToken || c.accessToken || "", refreshToken: s?.refreshToken || c.refreshToken || "" };
    }

    async function doRefresh(): Promise<string> {
      const cur = await tokens();
      if (!cur.refreshToken) throw new DriverError("UNAUTHORIZED", "missing refresh token");
      const res = await ctx.fetch(API_REFRESH_TOKEN, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ refresh_token: cur.refreshToken }).toString(),
      });
      const r = (await res.json().catch(() => ({}))) as {
        code?: number;
        message?: string;
        error?: string;
        errno?: number;
        data?: { access_token?: string; refresh_token?: string };
      };
      if (r.code) throw new DriverError("UNAUTHORIZED", `refresh token failed: code: ${r.code}, message: ${r.message}`);
      if (r.error) throw new DriverError("UNAUTHORIZED", `refresh token failed: error: ${r.error}, errno: ${r.errno}`);
      if (!res.ok) throw errorFromStatus(res.status, "refresh token failed");
      // Keep the last usable value when a field is missing from the response.
      const next = { accessToken: r.data?.access_token || cur.accessToken, refreshToken: r.data?.refresh_token || cur.refreshToken };
      await ctx.state.set("tokens", next);
      await ctx.saveConfig(next);
      return next.accessToken;
    }
    const refresh = () => (refreshing ??= doRefresh().finally(() => (refreshing = null)));

    /**
     * sdk authRequest: Bearer token, form/query values with empty ones dropped, `state`
     * check, and one token refresh on code 99 / 401xxxxx.
     */
    async function auth<T = any>(
      url: string,
      method: "GET" | "POST",
      params: Record<string, string> = {},
      opts: { raw?: boolean; ua?: string } = {},
    ): Promise<T> {
      const form = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== ""));
      for (let retried = false; ; retried = true) {
        const { accessToken } = await tokens();
        const headers: Record<string, string> = {};
        if (accessToken) headers.authorization = `Bearer ${accessToken}`;
        if (opts.ua) headers["user-agent"] = opts.ua;
        if (method === "POST") headers["content-type"] = "application/x-www-form-urlencoded";
        const qs = method === "GET" && form.toString() ? `?${form}` : "";
        const res = await ctx.fetch(url + qs, { method, headers, body: method === "POST" ? form.toString() : undefined });
        const text = await res.text();
        let r: { state?: boolean; code?: number; message?: string; data?: unknown };
        try {
          r = JSON.parse(text);
        } catch {
          throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300) || res.statusText);
        }
        if (!r.state) {
          const code = Number(r.code) || 0;
          if (!retried && (code === 99 || String(code).startsWith("401"))) {
            await refresh();
            continue;
          }
          throw new ApiError(code, r.message ?? "");
        }
        return (opts.raw ? r : r.data) as T;
      }
    }

    /** folder/get_info: data is an object, `null`, or an empty array (not found). */
    function folderInfo(data: unknown): FolderInfo {
      if (Array.isArray(data)) {
        if (!data.length) throw OBJECT_NOT_FOUND();
        return data[0] as FolderInfo;
      }
      return (data ?? {}) as FolderInfo;
    }
    const infoByPath = async (path: string) => folderInfo(await auth(API_FOLDER_INFO, "POST", { path }));

    async function listId(cid: string): Promise<Obj[]> {
      const out: Obj[] = [];
      const size = pageSize();
      for (let offset = 0; ; offset += size) {
        await waitLimit();
        const r = await auth<{ data: File115[] | null; count: number }>(
          API_GET_FILES,
          "GET",
          {
            cid,
            limit: String(size),
            offset: String(offset),
            asc: c.orderDirection === "asc" ? "1" : "0",
            o: c.orderBy ?? "",
            custom_order: "0",
            stdir: "0",
            star: "0",
            cur: "0",
            show_dir: "1",
          },
          { raw: true },
        );
        const page = r.data ?? [];
        for (const f of page) out.push(toObj(f));
        if (out.length >= Number(r.count) || !page.length) break;
      }
      return out;
    }

    async function getFromParent(path: string, id: string): Promise<Obj> {
      path = clean(path);
      const i = path.lastIndexOf("/");
      const parent = clean(path.slice(0, i) || "/");
      const name = path.slice(i + 1);
      let parentId = rootId();
      if (parent !== clean(parentPath)) {
        await waitLimit();
        try {
          const info = await infoByPath(parent);
          parentId = info.file_id ?? "";
        } catch (e) {
          if (!isObjectNotFound(e)) throw e;
          parentId = (await getFromParent(parent, "")).id!;
        }
      }
      const files = await listId(parentId);
      const hit = files.find((f) => (id ? f.id === id : f.name === name));
      if (!hit) throw OBJECT_NOT_FOUND();
      return hit;
    }

    const oid = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    async function ossUpload(buf: Uint8Array<ArrayBuffer>, init: Record<string, any>) {
      const cb = Array.isArray(init.callback) ? init.callback[0] : init.callback;
      let creds: OssCreds & { endpoint: string };
      const loadToken = async () => {
        await waitLimit();
        const t = await auth<{ endpoint: string; AccessKeySecret: string; SecurityToken: string; AccessKeyId: string }>(API_UPLOAD_GET_TOKEN, "GET");
        creds = { endpoint: t.endpoint, accessKeyId: t.AccessKeyId, accessKeySecret: t.AccessKeySecret, securityToken: t.SecurityToken };
      };
      await loadToken();
      /** Retry once with a fresh STS token when OSS reports SecurityTokenExpired. */
      const withToken = async <T>(op: () => Promise<T>): Promise<T> => {
        try {
          return await op();
        } catch (e) {
          if (!(e instanceof DriverError) || !e.message.includes("SecurityTokenExpired")) throw e;
          await loadToken();
          return op();
        }
      };
      const oss = (method: string, sub: Record<string, string>, headers?: Record<string, string>, body?: BodyInit) =>
        ossRequest(ctx.fetch, { endpoint: creds.endpoint, bucket: String(init.bucket), object: String(init.object), method, creds, sub, headers, body });

      const initRes = await withToken(() => oss("POST", { uploads: "", sequential: "" }));
      const uploadId = /<UploadId>([^<]*)<\/UploadId>/.exec(await initRes.text())?.[1];
      if (!uploadId) throw new DriverError("UPSTREAM", "OSS InitiateMultipartUpload returned no upload id");

      const total = buf.byteLength;
      const count = Math.max(1, Math.ceil(total / PART_SIZE));
      const parts: string[] = [];
      for (let n = 1; n <= count; n++) {
        const part = buf.subarray((n - 1) * PART_SIZE, Math.min(n * PART_SIZE, total));
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
          try {
            const res = await withToken(() => oss("PUT", { partNumber: String(n), uploadId }, undefined, part));
            await res.body?.cancel();
            parts.push(res.headers.get("etag") ?? "");
            lastErr = undefined;
            break;
          } catch (e) {
            lastErr = e;
          }
        }
        if (lastErr) throw lastErr;
      }
      const xml =
        "<CompleteMultipartUpload>" +
        parts.map((etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${etag.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</ETag></Part>`).join("") +
        "</CompleteMultipartUpload>";
      const done = await withToken(() =>
        oss(
          "POST",
          { uploadId },
          {
            "content-type": "application/xml",
            "x-oss-callback": toBase64(new TextEncoder().encode(String(cb?.callback ?? ""))),
            "x-oss-callback-var": toBase64(new TextEncoder().encode(String(cb?.callback_var ?? ""))),
          },
          xml,
        ),
      );
      await done.body?.cancel();
    }

    const driver: Driver = {
      async init() {
        const t = await tokens();
        if (!t.accessToken && !t.refreshToken) throw new DriverError("INVALID_CONFIG", "access token or refresh token is required");
        if (!t.accessToken) await refresh();
        await auth(API_USER_INFO, "GET");

        parentPath = "/";
        if (rootId() !== "0") {
          const info = folderInfo(await auth(API_FOLDER_INFO, "GET", { file_id: rootId() }));
          if (info.file_id !== "0") parentPath = join(parentPath, info.file_name ?? "");
          for (const p of [...(info.paths ?? [])].reverse()) {
            parentPath = p.file_id === "0" ? join("/", parentPath) : join("/", p.file_name, parentPath);
          }
        }
      },

      async root() {
        return { id: rootId(), name: "", size: 0, isDir: true };
      },

      async get(path) {
        await waitLimit();
        const full = join(parentPath, path);
        try {
          let info: FolderInfo;
          try {
            info = await infoByPath(full);
          } catch (e) {
            if (isObjectNotFound(e)) return await getFromParent(full, "");
            // Any other API-level error: the path cannot be resolved.
            if (e instanceof ApiError) return null;
            throw e;
          }
          if (!info.file_id) return null;
          const upt = Number.parseInt(info.utime ?? "", 10) || 0;
          const isDir = info.file_category === "0";
          if (!isDir && upt <= 0) return await getFromParent(full, info.file_id);
          const uppt = Number.parseInt(info.ptime ?? "", 10) || 0;
          return toObj({
            fid: info.file_id,
            fn: info.file_name ?? "",
            fc: info.file_category ?? "",
            sha1: info.sha1,
            pc: info.pick_code,
            fs: info.size_byte,
            upt,
            uppt,
          });
        } catch (e) {
          if (isObjectNotFound(e)) return null;
          throw e;
        }
      },

      list: (dir) => listId(oid(dir)),

      async link(file, args) {
        await waitLimit();
        const ua = args.userAgent || DEFAULT_UA;
        const pc = String(file.extra?.pc ?? "");
        const r = await auth<Record<string, { url?: { url?: string } }>>(API_DOWNURL, "POST", { pick_code: pc }, { ua });
        const url = r?.[oid(file)]?.url?.url;
        if (!url) throw new DriverError("UPSTREAM", "can't get link");
        return { url, headers: { "User-Agent": ua } };
      },

      async mkdir(parent, name) {
        await waitLimit();
        const r = await auth<{ file_id: string }>(API_MKDIR, "POST", { pid: oid(parent), file_name: name });
        const now = Math.floor(Date.now() / 1000);
        return toObj({ fid: r.file_id, pid: oid(parent), fn: name, fc: "0", upt: now, uppt: now });
      },

      async move(obj, dst) {
        await waitLimit();
        await auth(API_MOVE, "POST", { file_ids: oid(obj), to_cid: oid(dst) });
      },

      async rename(obj, newName) {
        await waitLimit();
        await auth(API_UPDATE, "POST", { file_id: oid(obj), file_name: newName });
      },

      async copy(obj, dst) {
        await waitLimit();
        await auth(API_COPY, "POST", { pid: oid(dst), file_id: oid(obj), no_dupli: "1" });
      },

      async remove(obj) {
        await waitLimit();
        await auth(API_DELETE, "POST", { file_ids: oid(obj), parent_id: String(obj.extra?.pid ?? "") });
      },

      async put(dir, file) {
        await waitLimit();
        // upload/init needs the SHA1 of the whole file, so it is buffered in memory.
        const ab = await new Response(file.stream).arrayBuffer();
        const buf = new Uint8Array(ab);
        const sha1 = (await sha1Hex(ab)).toUpperCase();
        const preId = (await sha1Hex(buf.subarray(0, Math.min(PRE_HASH_SIZE, buf.byteLength)))).toUpperCase();
        const base = { file_name: file.name, file_size: String(buf.byteLength), target: `U_1_${oid(dir)}`, fileid: sha1, preid: preId };

        let init = await auth<Record<string, any>>(API_UPLOAD_INIT, "POST", base);
        if (Number(init.status) === 2) return;
        // Two-way verification: SHA1 of the byte range in sign_check ("start-end", inclusive).
        if ([6, 7, 8].includes(Number(init.status))) {
          const [start, end] = String(init.sign_check ?? "").split("-").map((s) => Number.parseInt(s, 10));
          if (Number.isNaN(start) || Number.isNaN(end)) throw new DriverError("UPSTREAM", "bad sign_check from upload/init");
          const signVal = (await sha1Hex(buf.subarray(start, end + 1))).toUpperCase();
          init = await auth<Record<string, any>>(API_UPLOAD_INIT, "POST", { ...base, sign_key: String(init.sign_key ?? ""), sign_val: signVal });
          if (Number(init.status) === 2) return;
        }
        await ossUpload(buf, init);
      },
    };
    return driver;
  },
});
