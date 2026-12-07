/**
 * 钉钉文档 (alidocs.dingtalk.com) driver. Id-based, cookie auth.
 * Port of OpenList's `AliDoc`. Uploads go to Aliyun OSS with STS credentials from `/box/api/v2/file/uploadinfo`.
 */
import { DriverError, chunkStream, defineDriver, errorFromStatus, fileBody, mimeFromName, sizedBody, type Driver, type Obj } from "@cf-pan/sdk";
import { abortMultipart, completeMultipart, initMultipart, ossOrigin, putObject, uploadPart, type OssCreds } from "./oss";

interface Config {
  rootFolderId: string;
  cookie: string;
}

interface ApiResp {
  status?: number;
  isSuccess?: boolean;
  message?: string;
  msg?: string;
}

interface Dentry {
  dentryType: string;
  dentryUuid: string;
  name: string;
  fileSize?: number;
  createdTime?: number;
  updatedTime?: number;
}

interface UploadInfo {
  fileUploadProtocolConfig?: { minPartSize?: number };
  stsSignatureInfo: {
    accelerateCname?: string;
    accessKeyId: string;
    accessKeySecret: string;
    accessToken: string;
    bucket: string;
    cname?: string;
    endPoint?: string;
    objectKey?: string;
  };
  uploadKey: string;
}

interface MpState {
  creds: OssCreds;
  ossUploadId: string;
  uploadKey: string;
  parent: string;
  name: string;
  size: number;
}

const API = "https://alidocs.dingtalk.com";
const UA = "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const MULTIPART_THRESHOLD = 16 * 1024 * 1024;
const DEFAULT_PART = 100 * 1024;
const MAX_PARTS = 10000;
/** Minimum part size this port uses (fewer subrequests than the 100 KB upstream minimum). */
const MIN_PART = 16 * 1024 * 1024;
const MAX_PART = 90 * 1024 * 1024;

const calcPartSize = (size: number, min?: number) => {
  let part = min && min > 0 ? min : DEFAULT_PART;
  if (size > 0) part = Math.max(part, Math.ceil(size / MAX_PARTS));
  return part;
};

export default defineDriver<Config>({
  manifest: {
    name: "alidoc",
    displayName: "钉钉文档",
    version: "1.0.0",
    sdk: 1,
    description: "DingTalk Docs (钉钉文档 / alidocs.dingtalk.com) file space via the web API.",
    openlist: ["AliDoc"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "rootFolderId",
        label: "根目录 ID",
        type: "string",
        required: true,
        help: "文件夹的 dentryUuid（打开文件夹后从网址 `alidocs.dingtalk.com/i/nodes/<id>` 获取）。",
      },
      { key: "cookie", label: "Cookie", type: "text", secret: true, required: true, help: "钉钉文档网页 Cookie" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const cookie = () => (c.cookie ?? "").trim();

    function check(res: Response, r: ApiResp | undefined) {
      const msg = r?.message || r?.msg || "";
      if (!res.ok) throw errorFromStatus(res.status, msg || `http error: ${res.status}`);
      if (!r?.isSuccess || r.status !== 200) {
        const st = r?.status ?? 0;
        throw st >= 400 && st < 500 ? errorFromStatus(st, msg || "request failed") : new DriverError("UPSTREAM", msg || "request failed");
      }
    }

    async function api<T = unknown>(method: "GET" | "POST", path: string, opts: { query?: Record<string, string>; body?: unknown } = {}): Promise<T> {
      const u = new URL(API + path);
      for (const [k, v] of Object.entries(opts.query ?? {})) u.searchParams.set(k, v);
      const headers: Record<string, string> = {
        cookie: cookie(),
        accept: "application/json, text/plain, */*",
        referer: API + "/",
        origin: API,
        "user-agent": UA,
      };
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      const res = await ctx.fetch(u.toString(), { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
      const text = await res.text();
      let data: (ApiResp & { data?: T }) | undefined;
      try {
        data = text ? JSON.parse(text) : undefined;
      } catch {
        if (res.ok) throw new DriverError("UNAUTHORIZED", "unexpected non-JSON response (cookie expired?)");
      }
      check(res, data);
      return data!.data as T;
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const toObj = (d: Dentry): Obj => {
      const isDir = d.dentryType === "folder";
      return {
        id: d.dentryUuid,
        name: d.name,
        size: d.fileSize ?? 0,
        isDir,
        modified: d.updatedTime && d.updatedTime > 0 ? d.updatedTime : undefined,
        created: d.createdTime && d.createdTime > 0 ? d.createdTime : undefined,
        mime: isDir ? undefined : mimeFromName(d.name),
      };
    };

    async function uploadInfo(parent: string, name: string, size: number, multipart: boolean): Promise<UploadInfo> {
      const info = await api<UploadInfo>("POST", "/box/api/v2/file/uploadinfo", {
        body: {
          uploadType: "STS_SIGNATURE",
          supportUploadTypes: ["STS_SIGNATURE", "HTTP_TO_CENTER"],
          parentDentryUuid: parent,
          fileSize: size,
          name,
          multipart,
        },
      });
      if (!info?.stsSignatureInfo?.bucket?.trim()) throw new DriverError("UPSTREAM", "empty upload bucket");
      return info;
    }

    function creds(info: UploadInfo): OssCreds {
      const sts = info.stsSignatureInfo;
      const objectKey = sts.objectKey?.trim() || info.uploadKey?.trim();
      if (!objectKey) throw new DriverError("UPSTREAM", "empty upload object key");
      let endpoint = sts.endPoint?.trim() ?? "";
      let cname = false;
      if (!endpoint) {
        endpoint = sts.cname?.trim() || sts.accelerateCname?.trim() || "";
        cname = true;
      }
      if (!endpoint) throw new DriverError("UPSTREAM", "empty upload endpoint");
      return {
        origin: ossOrigin(endpoint, sts.bucket, cname),
        bucket: sts.bucket,
        objectKey,
        accessKeyId: sts.accessKeyId,
        accessKeySecret: sts.accessKeySecret,
        securityToken: sts.accessToken,
      };
    }

    async function commit(parent: string, name: string, size: number, uploadKey: string) {
      if (!uploadKey?.trim()) throw new DriverError("UPSTREAM", "empty upload key");
      await api("POST", "/box/api/v2/file/commit", {
        body: {
          parentDentryUuid: parent,
          uploadKey: uploadKey.trim(),
          fileSize: size,
          name,
          toPrevDentryUuid: null,
          toNextDentryUuid: null,
          batchId: crypto.randomUUID(),
          batchUploadType: 1,
          batchParentDentryUuid: parent,
        },
      });
    }

    /** Upload info, re-requested with multipart=true when the file is larger than one part (as OpenList does). */
    async function prepare(parent: string, name: string, size: number) {
      let multipart = size > MULTIPART_THRESHOLD;
      let info = await uploadInfo(parent, name, size, multipart);
      if (!multipart && size > calcPartSize(size, info.fileUploadProtocolConfig?.minPartSize)) {
        multipart = true;
        info = await uploadInfo(parent, name, size, true);
      }
      return { info, multipart };
    }

    const partSizeFor = (size: number, info: UploadInfo) =>
      Math.min(MAX_PART, Math.max(MIN_PART, calcPartSize(size, info.fileUploadProtocolConfig?.minPartSize)));

    const driver: Driver = {
      async init() {
        if (!cookie()) throw new DriverError("INVALID_CONFIG", "cookie is empty");
        if (!c.rootFolderId?.trim()) throw new DriverError("INVALID_CONFIG", "root folder id is empty");
        await api("GET", "/portal/api/v1/mine/info");
      },

      async root() {
        return { id: c.rootFolderId.trim(), name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const r = await api<{ children?: Dentry[] }>("GET", "/box/api/v2/dentry/list", {
          query: {
            dentryUuid: id(dir),
            withParentAncestors: "true",
            orderType: "SORT_KEY",
            sortType: "desc",
            listDentrySource: "2",
            pageSize: "1000",
          },
        });
        return (r?.children ?? []).filter((d) => d.dentryUuid?.trim() && d.name?.trim()).map(toObj);
      },

      async link(file) {
        if (file.isDir) throw new DriverError("NOT_SUPPORTED", "alidoc does not support directory links");
        const r = await api<{ ossUrlPreSignatureInfo?: { preSignUrls?: string[] } }>("GET", "/box/api/v2/file/download", {
          query: {
            dentryUuid: id(file),
            version: "1",
            supportDownloadTypes: "URL_PRE_SIGNATURE,HTTP_TO_CENTER",
            downloadType: "URL_PRE_SIGNATURE",
          },
        });
        const url = r?.ossUrlPreSignatureInfo?.preSignUrls?.[0];
        if (!url) throw new DriverError("UPSTREAM", "empty download url");
        return { url, headers: { "User-Agent": UA, Referer: API + "/" }, expiresAt: Date.now() + 5 * 60_000 };
      },

      async mkdir(parent, name) {
        await api("POST", "/box/api/v2/dentry/createfolder", {
          body: { dentryType: "folder", name, parentDentryUuid: id(parent), conflictHandleStrategy: "auto_rename" },
        });
      },

      async move(obj, dst) {
        await api("POST", "/box/api/v2/dentry/move", { body: { targetParentDentryUuid: id(dst), sourceDentryUuid: id(obj), operateFrom: 1 } });
      },

      async rename(obj, newName) {
        await api("POST", "/box/api/v2/dentry/rename", { body: { dentryUuid: id(obj), name: newName } });
      },

      async copy(obj, dst) {
        await api("POST", "/box/api/v2/dentry/copy", {
          body: { sourceDentryUuid: id(obj), targetParentDentryUuid: id(dst), operateFrom: 1, onlyCopyMeta: false },
        });
      },

      async remove(obj) {
        await api("POST", "/box/api/v1/dentry/recycle", { body: { dentryUuid: id(obj) } });
      },

      async put(dir, file) {
        const { body, size } = await fileBody(file);
        const parent = id(dir);
        const { info, multipart } = await prepare(parent, file.name, size);
        const cr = creds(info);
        if (!multipart) {
          await putObject(ctx.fetch, cr, body, size);
        } else {
          const ossId = await initMultipart(ctx.fetch, cr);
          const parts: { partNumber: number; etag: string }[] = [];
          try {
            let n = 0;
            for await (const chunk of chunkStream(new Response(body).body!, partSizeFor(size, info))) {
              n++;
              parts.push({ partNumber: n, etag: await uploadPart(ctx.fetch, cr, ossId, n, chunk, chunk.byteLength) });
            }
            await completeMultipart(ctx.fetch, cr, ossId, parts);
          } catch (e) {
            await abortMultipart(ctx.fetch, cr, ossId).catch(() => {});
            throw e;
          }
        }
        await commit(parent, file.name, size, info.uploadKey);
      },

      // uploadId = random key of an MpState kept in ctx.state.
      multipart: {
        async init(dir, name, size) {
          const parent = id(dir);
          const info = await uploadInfo(parent, name, size, true);
          const cr = creds(info);
          const ossUploadId = await initMultipart(ctx.fetch, cr);
          const uploadId = crypto.randomUUID();
          const st: MpState = { creds: cr, ossUploadId, uploadKey: info.uploadKey, parent, name, size };
          await ctx.state.set(`mp:${uploadId}`, st, 86400);
          return { uploadId, partSize: partSizeFor(size, info) };
        },
        async part(_dir, _name, uploadId, partNumber, body, size) {
          const st = await ctx.state.get<MpState>(`mp:${uploadId}`);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          const fl = await sizedBody(body, size);
          return { etag: await uploadPart(ctx.fetch, st.creds, st.ossUploadId, partNumber, fl.body, size) };
        },
        async complete(_dir, _name, uploadId, parts) {
          const st = await ctx.state.get<MpState>(`mp:${uploadId}`);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          await completeMultipart(ctx.fetch, st.creds, st.ossUploadId, parts);
          await commit(st.parent, st.name, st.size, st.uploadKey);
          await ctx.state.delete(`mp:${uploadId}`);
        },
        async abort(_dir, _name, uploadId) {
          const st = await ctx.state.get<MpState>(`mp:${uploadId}`);
          if (!st) return;
          await abortMultipart(ctx.fetch, st.creds, st.ossUploadId).catch(() => {});
          await ctx.state.delete(`mp:${uploadId}`);
        },
      },
    };
    return driver;
  },
});
