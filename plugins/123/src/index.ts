/**
 * 123Pan (123云盘) driver using the web API with username/password login. Id-based.
 */
import { DriverError, defineDriver, errorFromStatus, md5Hex, type Driver, type Obj } from "@cf-pan/sdk";
import { s3PutObject } from "./s3";
import { WEB_UA, fileOf, getApi, rateLimiter, resolveDownload, toObj, type WebFile } from "./web";

interface Config {
  username: string;
  password: string;
  rootFolderId: string;
  accessToken: string;
  uploadThread: number;
  platform: string;
}

const MAIN_API = "https://yun.123pan.com/b/api";
const SIGN_IN = "https://login.123pan.com/api/user/sign_in";
const LOGOUT = MAIN_API + "/user/logout";
const USER_INFO = MAIN_API + "/user/info";
const FILE_LIST = MAIN_API + "/file/list/new";
const DOWNLOAD_INFO = MAIN_API + "/file/download_info";
const MKDIR = MAIN_API + "/file/upload_request";
const MOVE = MAIN_API + "/file/mod_pid";
const RENAME = MAIN_API + "/file/rename";
const TRASH = MAIN_API + "/file/trash";
const UPLOAD_REQUEST = MAIN_API + "/file/upload_request";
const UPLOAD_COMPLETE = MAIN_API + "/file/upload_complete";
const S3_PRESIGNED_URLS = MAIN_API + "/file/s3_repare_upload_parts_batch";
const S3_AUTH = MAIN_API + "/file/s3_upload_object/auth";
const UPLOAD_COMPLETE_V2 = MAIN_API + "/file/upload_complete/v2";

const CHUNK_SIZE = 16 * 1024 * 1024;
const EMAIL_RE = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;

interface UploadResp {
  data: {
    AccessKeyId: string;
    Bucket: string;
    Key: string;
    SecretAccessKey: string;
    SessionToken: string;
    FileId: number;
    Reuse: boolean;
    EndPoint: string;
    StorageNode: string;
    UploadId: string;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default defineDriver<Config>({
  manifest: {
    name: "123",
    displayName: "123云盘",
    version: "1.0.0",
    sdk: 1,
    description: "123Pan through the web API (username + password).",
    openlist: ["123Pan"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "username", label: "Username", type: "string", required: true, help: "Phone number, passport or email." },
      { key: "password", label: "Password", type: "password", required: true },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
      { key: "accessToken", label: "Access token", type: "password", help: "Optional. Filled in automatically after login." },
      { key: "uploadThread", label: "Upload threads", type: "number", default: 3, help: "the threads of upload" },
      { key: "platform", label: "Platform", type: "string", default: "web", help: "the platform header value, sent with API requests" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const listLimit = rateLimiter(700);
    let loginInflight: Promise<string> | null = null;

    async function token(): Promise<string> {
      return (await ctx.state.get<string>("access_token")) ?? c.accessToken ?? "";
    }

    async function login(): Promise<string> {
      const body = EMAIL_RE.test(c.username)
        ? { mail: c.username, password: c.password, type: 2 }
        : { passport: c.username, password: c.password, remember: true };
      const res = await ctx.fetch(SIGN_IN, {
        method: "POST",
        headers: {
          origin: "https://yun.123pan.com",
          referer: "https://yun.123pan.com/",
          "user-agent": "Dart/2.19(dart:io)-openlist",
          platform: "web",
          "app-version": "3",
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => ({}))) as { code?: number; message?: string; data?: { token?: string } };
      if (Number(data.code) !== 200 || !data.data?.token) throw new DriverError("UNAUTHORIZED", `login failed: ${data.message ?? `HTTP ${res.status}`}`);
      await ctx.state.set("access_token", data.data.token);
      return data.data.token;
    }

    const relogin = () => (loginInflight ??= login().finally(() => (loginInflight = null)));

    async function request<T = any>(
      url: string,
      method: "GET" | "POST",
      opts: { query?: Record<string, string>; body?: unknown; platform?: string } = {},
    ): Promise<T> {
      for (let retried = false; ; retried = true) {
        const res = await ctx.fetch(getApi(url, opts.query), {
          method,
          headers: {
            origin: "https://yun.123pan.com",
            referer: "https://yun.123pan.com/",
            authorization: "Bearer " + (await token()),
            "user-agent": WEB_UA,
            platform: opts.platform ?? (c.platform || "web"),
            "app-version": "3",
            ...(opts.body !== undefined ? { "content-type": "application/json" } : {}),
          },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        const text = await res.text();
        let data: { code?: number; message?: string };
        try {
          data = JSON.parse(text);
        } catch {
          throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300) || res.statusText);
        }
        const code = Number(data.code ?? 0);
        if (code === 0) return data as T;
        if (code === 401 && !retried) {
          await relogin();
          continue;
        }
        const msg = data.message || `code ${code}`;
        if (code === 401) throw new DriverError("UNAUTHORIZED", msg);
        if (code === 429) throw new DriverError("RATE_LIMITED", msg);
        throw new DriverError("UPSTREAM", msg);
      }
    }

    /** Upload through presigned part URLs (OpenList newUpload). */
    async function newUpload(up: UploadResp["data"], buf: Uint8Array<ArrayBuffer>) {
      const size = buf.byteLength;
      const chunkCount = size > CHUNK_SIZE ? Math.ceil(size / CHUNK_SIZE) : 1;
      // Single-chunk uploads may only ask for one URL, through the auth endpoint.
      const batchSize = chunkCount > 1 ? 10 : 1;
      const urlApi = chunkCount > 1 ? S3_PRESIGNED_URLS : S3_AUTH;
      const getUrls = async (start: number, end: number) =>
        (
          await request<{ data: { presignedUrls: Record<string, string> } }>(urlApi, "POST", {
            body: {
              bucket: up.Bucket,
              key: up.Key,
              partNumberEnd: end,
              partNumberStart: start,
              uploadId: up.UploadId,
              StorageNode: up.StorageNode,
            },
          })
        ).data.presignedUrls ?? {};
      const threads = Math.max(1, Math.min(chunkCount, Number(c.uploadThread) || 3));

      for (let i = 1; i <= chunkCount; i += batchSize) {
        const start = i;
        const end = Math.min(i + batchSize, chunkCount + 1);
        let urls = await getUrls(start, end);
        let refreshing: Promise<void> | null = null;
        const uploadPart = async (cur: number) => {
          const part = buf.subarray((cur - 1) * CHUNK_SIZE, Math.min(cur * CHUNK_SIZE, size));
          let lastErr: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
            const url = urls[String(cur)];
            if (!url) throw new DriverError("UPSTREAM", `upload url for part ${cur} is empty`);
            const res = await ctx.fetch(url, { method: "PUT", body: part });
            if (res.ok) {
              await res.body?.cancel();
              return;
            }
            const text = await res.text();
            if (res.status === 403) {
              refreshing ??= getUrls(cur, end)
                .then((u) => void (urls = u))
                .finally(() => (refreshing = null));
              await refreshing;
            }
            lastErr = new DriverError("UPSTREAM", `upload chunk ${cur} failed, status code: ${res.status} ${text.slice(0, 200)}`);
          }
          throw lastErr;
        };
        const queue = Array.from({ length: end - start }, (_, k) => start + k);
        await Promise.all(
          Array.from({ length: Math.min(threads, queue.length) }, async () => {
            for (let cur = queue.shift(); cur !== undefined; cur = queue.shift()) await uploadPart(cur);
          }),
        );
      }
      await request(UPLOAD_COMPLETE_V2, "POST", {
        body: {
          StorageNode: up.StorageNode,
          bucket: up.Bucket,
          fileId: up.FileId,
          fileSize: size,
          isMultipart: chunkCount > 1,
          key: up.Key,
          uploadId: up.UploadId,
        },
      });
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const driver: Driver = {
      async init() {
        await request(USER_INFO, "GET", { platform: "web" });
      },

      async drop() {
        await request(LOGOUT, "POST", { body: {} }).catch(() => {});
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        for (let page = 1; ; page++) {
          await listLimit();
          const r = await request<{ data: { Next: string; Total: number; InfoList: WebFile[] | null } }>(FILE_LIST, "GET", {
            query: {
              driveId: "0",
              limit: "100",
              next: "0",
              orderBy: "file_id",
              orderDirection: "desc",
              parentFileId: id(dir),
              trashed: "false",
              SearchData: "",
              Page: String(page),
              OnlyLookAbnormalFile: "0",
              event: "homeListFile",
              operateType: "4",
              inDirectSpace: "false",
            },
          });
          const list = r.data?.InfoList ?? [];
          for (const f of list) out.push(toObj(f));
          if (!list.length || r.data.Next === "-1") break;
        }
        return out;
      },

      async link(file) {
        const f = fileOf(file);
        const r = await request<{ data: { DownloadUrl: string } }>(DOWNLOAD_INFO, "POST", {
          body: {
            driveId: 0,
            etag: f.Etag,
            fileId: f.FileId,
            fileName: f.FileName,
            s3keyFlag: f.S3KeyFlag,
            size: f.Size,
            type: f.Type,
          },
        });
        return resolveDownload(ctx.fetch, r.data?.DownloadUrl ?? "");
      },

      async mkdir(parent, name) {
        await request(MKDIR, "POST", {
          body: { driveId: 0, etag: "", fileName: name, parentFileId: id(parent), size: 0, type: 1 },
        });
      },

      async move(obj, dst) {
        await request(MOVE, "POST", { body: { fileIdList: [{ FileId: id(obj) }], parentFileId: id(dst) } });
      },

      async rename(obj, newName) {
        await request(RENAME, "POST", { body: { driveId: 0, fileId: id(obj), fileName: newName } });
      },

      async remove(obj) {
        const f = fileOf(obj);
        const info = {
          FileName: f.FileName,
          Size: f.Size,
          UpdateAt: f.UpdateAt,
          FileId: f.FileId,
          Type: f.Type,
          Etag: f.Etag,
          S3KeyFlag: f.S3KeyFlag,
          DownloadUrl: f.DownloadUrl,
        };
        await request(TRASH, "POST", { body: { driveId: 0, operation: true, fileTrashInfoList: [info] } });
      },

      async put(dir, file) {
        // The upload request needs the file MD5 up front, so the file is buffered in memory.
        const ab = await new Response(file.stream).arrayBuffer();
        const buf = new Uint8Array(ab);
        const etag = await md5Hex(ab);
        const resp = await request<UploadResp>(UPLOAD_REQUEST, "POST", {
          body: {
            driveId: 0,
            duplicate: 2, // 2 = overwrite
            etag: etag.toLowerCase(),
            fileName: file.name,
            parentFileId: id(dir),
            size: buf.byteLength,
            type: 0,
          },
        });
        const up = resp.data;
        if (up.Reuse || !up.Key) return;
        if (!up.AccessKeyId || !up.SecretAccessKey || !up.SessionToken) {
          await newUpload(up, buf);
          return;
        }
        await s3PutObject(
          ctx.fetch,
          { accessKeyId: up.AccessKeyId, secretAccessKey: up.SecretAccessKey, sessionToken: up.SessionToken, endpoint: up.EndPoint, region: "123pan" },
          up.Bucket,
          up.Key,
          buf,
        );
        await request(UPLOAD_COMPLETE, "POST", { body: { fileId: up.FileId } });
      },
    };
    return driver;
  },
});
