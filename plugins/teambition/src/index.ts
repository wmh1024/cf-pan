/**
 * Teambition (project files) driver. Id-based: folders are "collections", files are "works".
 * Authenticated with the browser Cookie of a logged-in session.
 */
import { DriverError, chunkStream, defineDriver, errorFromStatus, fileBody, mimeFromName, sizedBody, type Driver, type Obj } from "@cf-pan/sdk";
import { encodeKey, signS3, type S3Creds } from "./sigv4";

interface Config {
  region: "china" | "international";
  cookie: string;
  projectId: string;
  rootFolderId: string;
  orderBy: string;
  orderDirection: string;
  useS3UploadMethod: boolean;
}

interface Collection {
  _id: string;
  title: string;
  updated?: string;
}

interface Work {
  _id: string;
  fileName: string;
  fileSize: number;
  fileKey?: string;
  fileCategory?: string;
  downloadUrl?: string;
  thumbnailUrl?: string;
  thumbnail?: string;
  updated?: string;
  previewUrl?: string;
}

interface FileUpload {
  fileKey: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  fileCategory: string;
  imageWidth: number;
  imageHeight: number;
  involveMembers: unknown[];
  source: string;
  visible: string;
  _parentId: string;
}

interface ChunkUpload extends FileUpload {
  chunks: number;
  chunkSize: number;
}

interface UploadToken {
  sdk: {
    endpoint: string;
    region: string;
    s3ForcePathStyle: boolean;
    credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string };
  };
  upload: { Bucket: string; Key: string; ContentDisposition: string; ContentType: string };
  token: string;
  downloadUrl: string;
}

/** Server-side state of an in-progress multipart upload (kept in ctx.state, never sent to clients). */
type Session =
  | { kind: "s3"; url: string; uploadId: string; creds: S3Creds; token: string }
  | { kind: "chunk"; auth: string; file: FileUpload; chunks: number };

const SMALL_UPLOAD = 20971520;

export default defineDriver<Config>({
  manifest: {
    name: "teambition",
    displayName: "Teambition",
    version: "1.0.0",
    sdk: 1,
    description: "Teambition project files (China and international regions).",
    openlist: ["Teambition"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      {
        key: "region",
        label: "Region",
        type: "select",
        required: true,
        default: "china",
        options: [
          { label: "china", value: "china" },
          { label: "international", value: "international" },
        ],
      },
      { key: "cookie", label: "Cookie", type: "password", required: true, help: "Copy the `Cookie` request header from a logged-in teambition.com browser session." },
      { key: "projectId", label: "Project ID", type: "string", required: true, help: "The id in the project URL: `/project/<id>/works/…`." },
      { key: "rootFolderId", label: "Root folder id", type: "string", required: true, help: "Id of the project's root collection (from the URL `/works/<id>`)." },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "fileName",
        options: ["fileName", "fileSize", "updated", "created"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "Asc",
        options: ["Asc", "Desc"].map((v) => ({ label: v, value: v })),
      },
      { key: "useS3UploadMethod", label: "Use S3 upload method", type: "boolean", default: true },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const intl = () => c.region === "international";
    const site = () => (intl() ? "https://us.teambition.com" : "https://www.teambition.com");
    const tcs = () => `https://${intl() ? "us-tcs" : "tcs"}.teambition.net`;

    async function request(pathname: string, method = "GET", body?: unknown, query?: Record<string, string>): Promise<string> {
      const u = new URL(site() + pathname);
      for (const [k, v] of Object.entries(query ?? {})) u.searchParams.set(k, v);
      const headers: Record<string, string> = { cookie: c.cookie };
      if (body !== undefined) headers["content-type"] = "application/json";
      const res = await ctx.fetch(u.toString(), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      if (!res.ok) {
        let message = text.slice(0, 300) || res.statusText;
        try {
          const e = JSON.parse(text) as { name?: string; message?: string };
          if (e.name) message = e.message || e.name;
        } catch {}
        throw errorFromStatus(res.status, message);
      }
      return text;
    }
    const requestJson = async <T>(pathname: string, method = "GET", body?: unknown, query?: Record<string, string>) => {
      const t = await request(pathname, method, body, query);
      return (t ? JSON.parse(t) : {}) as T;
    };

    async function pages<T>(pathname: string, parentId: string, each: (x: T) => void) {
      for (let page = 1; ; page++) {
        const items = await requestJson<T[]>(pathname, "GET", undefined, {
          _parentId: parentId,
          _projectId: c.projectId,
          order: (c.orderBy || "fileName") + (c.orderDirection || "Asc"),
          count: "50",
          page: String(page),
        });
        if (!Array.isArray(items) || items.length === 0) return;
        items.forEach(each);
      }
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };
    const pre = (o: Obj) => (o.isDir ? "/api/collections/" : "/api/works/");

    /** The upload service token ("strikerAuth"). */
    async function strikerAuth(): Promise<string> {
      let token = "";
      if (intl()) {
        token = between(await request("/projects"), "strikerAuth&quot;:&quot;", "&quot;,&quot;phoneForLogin");
      } else {
        token = (await requestJson<{ strikerAuth?: string }>("/api/v2/users/me")).strikerAuth ?? "";
      }
      if (!token) throw new DriverError("UNAUTHORIZED", "could not obtain upload token (cookie expired?)");
      return token;
    }

    async function tcsFetch(url: string, init: RequestInit): Promise<Response> {
      const res = await ctx.fetch(url, init);
      if (!res.ok) throw errorFromStatus(res.status, `upload failed: ${(await res.text()).slice(0, 300)}`);
      return res;
    }

    async function finishUpload(file: FileUpload, parentId: string) {
      const work: FileUpload = {
        fileKey: file.fileKey,
        fileName: file.fileName,
        fileType: file.fileType,
        fileSize: file.fileSize,
        fileCategory: file.fileCategory,
        imageWidth: file.imageWidth,
        imageHeight: file.imageHeight,
        involveMembers: [],
        source: file.source,
        visible: "members",
        _parentId: parentId,
      };
      await request("/api/works", "POST", { works: [work], _parentId: parentId });
    }

    async function postUpload(name: string, mime: string, data: ArrayBuffer, auth: string): Promise<FileUpload> {
      const form = new FormData();
      form.set("name", name);
      form.set("type", mime);
      form.set("size", String(data.byteLength));
      form.set("lastModifiedDate", chinaDate());
      form.set("file", new File([data], name, { type: mime }));
      return (await (await tcsFetch(`${tcs()}/upload`, { method: "POST", headers: { authorization: auth }, body: form })).json()) as FileUpload;
    }

    async function chunkInit(name: string, size: number, auth: string): Promise<ChunkUpload> {
      const res = await tcsFetch(`${tcs()}/upload/chunk`, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ fileName: name, fileSize: size, lastUpdated: new Date().toISOString() }),
      });
      const r = (await res.json()) as ChunkUpload;
      if (!r.fileKey || !r.chunks) throw new DriverError("UPSTREAM", "chunk upload session not created");
      return r;
    }

    const referer = () => (intl() ? "https://us.teambition.com/" : "https://www.teambition.com/");

    async function chunkPart(fileKey: string, n: number, chunks: number, body: BodyInit, auth: string) {
      await tcsFetch(`${tcs()}/upload/chunk/${encodeURIComponent(fileKey)}?chunk=${n}&chunks=${chunks}`, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/octet-stream", referer: referer() },
        body,
      });
    }

    async function chunkMerge(fileKey: string, auth: string) {
      await tcsFetch(`${tcs()}/upload/chunk/${encodeURIComponent(fileKey)}`, { method: "POST", headers: { authorization: auth } });
    }

    // ---- S3 upload method ----

    async function uploadToken(name: string, size: number, mime: string): Promise<UploadToken> {
      return requestJson<UploadToken>("/api/awos/upload-token", "POST", {
        category: "work",
        fileName: name,
        fileSize: size,
        fileType: mime,
        payload: { involveMembers: [], visible: "members" },
        scope: "project:" + c.projectId,
      });
    }

    function s3Target(t: UploadToken): { url: string; creds: S3Creds } {
      let ep = t.sdk.endpoint.replace(/\/+$/, "");
      if (!/^https?:\/\//.test(ep)) ep = "https://" + ep;
      const e = new URL(ep);
      const key = encodeKey(t.upload.Key);
      const url = t.sdk.s3ForcePathStyle
        ? `${e.origin}/${encodeURIComponent(t.upload.Bucket)}/${key}`
        : `${e.protocol}//${t.upload.Bucket}.${e.host}/${key}`;
      const cr = t.sdk.credentials;
      return { url, creds: { accessKeyId: cr.accessKeyId, secretAccessKey: cr.secretAccessKey, sessionToken: cr.sessionToken, region: t.sdk.region || "us-east-1" } };
    }

    async function s3(method: string, url: string, creds: S3Creds, headers: Record<string, string>, body?: BodyInit): Promise<Response> {
      const res = await ctx.fetch(url, { method, headers: await signS3(method, url, headers, creds), body });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromStatus(res.status, `S3 upload failed: ${xmlTag(text, "Message") || xmlTag(text, "Code") || text.slice(0, 300)}`);
      }
      return res;
    }

    const objHeaders = (t: UploadToken) => {
      const h: Record<string, string> = {};
      if (t.upload.ContentType) h["content-type"] = t.upload.ContentType;
      if (t.upload.ContentDisposition) h["content-disposition"] = t.upload.ContentDisposition;
      return h;
    };

    async function s3Finish(token: string, parentId: string) {
      await request("/api/works", "POST", { fileTokens: [token], involveMembers: [], visible: "members", works: [], _parentId: parentId });
    }

    const stateKey = (uploadId: string) => `upload:${uploadId}`;

    const driver: Driver = {
      async init() {
        await request("/api/v2/roles");
      },

      async root() {
        return { id: c.rootFolderId, name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        const parentId = id(dir);
        await pages<Collection>("/api/collections", parentId, (col) => {
          if (!col.title) return;
          out.push({ id: col._id, name: col.title, size: 0, isDir: true, modified: time(col.updated) });
        });
        await pages<Work>("/api/works", parentId, (w) => {
          out.push({
            id: w._id,
            name: w.fileName,
            size: w.fileSize ?? 0,
            isDir: false,
            modified: time(w.updated),
            mime: mimeFromName(w.fileName),
            thumb: w.thumbnail || undefined,
            extra: { downloadUrl: w.downloadUrl ?? "" },
          });
        });
        return out;
      },

      async link(file) {
        let url = (file.extra?.downloadUrl as string | undefined) ?? "";
        if (!url) throw new DriverError("NOT_FOUND", "file has no download url");
        const res = await ctx.fetch(url, { redirect: "manual" });
        await res.body?.cancel();
        if (res.status === 302) url = res.headers.get("location") || url;
        return { url };
      },

      async mkdir(parent, name) {
        await request("/api/collections", "POST", {
          objectType: "collection",
          _projectId: c.projectId,
          _creatorId: "",
          created: "",
          updated: "",
          title: name,
          color: "blue",
          description: "",
          workCount: 0,
          collectionType: "",
          recentWorks: [],
          _parentId: id(parent),
          subCount: null,
        });
      },

      async move(obj, dst) {
        await request(pre(obj) + id(obj) + "/move", "PUT", { _parentId: id(dst) });
      },

      async rename(obj, newName) {
        await request(pre(obj) + id(obj), "PUT", obj.isDir ? { title: newName } : { fileName: newName });
      },

      async copy(obj, dst) {
        await request(pre(obj) + id(obj) + "/fork", "PUT", { _parentId: id(dst) });
      },

      async remove(obj) {
        await request(pre(obj) + id(obj) + "/archive", "POST");
      },

      async put(dir, file) {
        const mime = file.mime || mimeFromName(file.name);
        if (c.useS3UploadMethod !== false) {
          const { body, size } = await fileBody(file);
          const t = await uploadToken(file.name, size, mime);
          const { url, creds } = s3Target(t);
          await s3("PUT", url, creds, { ...objHeaders(t), "content-length": String(size) }, body);
          return s3Finish(t.token, id(dir));
        }
        const auth = await strikerAuth();
        const { body, size } = await fileBody(file);
        if (size <= SMALL_UPLOAD) {
          return finishUpload(await postUpload(file.name, mime, await new Response(body).arrayBuffer(), auth), id(dir));
        }
        const s = await chunkInit(file.name, size, auth);
        let n = 0;
        for await (const chunk of chunkStream(new Response(body).body!, s.chunkSize)) {
          n++;
          await chunkPart(s.fileKey, n, s.chunks, chunk, auth);
        }
        await chunkMerge(s.fileKey, auth);
        return finishUpload(s, id(dir));
      },

      multipart: {
        async init(_dir, name, size, mime) {
          const uploadId = crypto.randomUUID();
          let session: Session;
          let partSize: number;
          if (c.useS3UploadMethod !== false) {
            const t = await uploadToken(name, size, mime || mimeFromName(name));
            const { url, creds } = s3Target(t);
            const xml = await (await s3("POST", url + "?uploads", creds, objHeaders(t))).text();
            const s3Id = xmlTag(xml, "UploadId").replace(/&amp;/g, "&");
            if (!s3Id) throw new DriverError("UPSTREAM", "no UploadId in response");
            session = { kind: "s3", url, uploadId: s3Id, creds, token: t.token };
            partSize = 20 * 1024 * 1024;
          } else {
            const auth = await strikerAuth();
            const s = await chunkInit(name, size, auth);
            session = { kind: "chunk", auth, file: s, chunks: s.chunks };
            partSize = s.chunkSize;
          }
          await ctx.state.set(stateKey(uploadId), session, 86400);
          return { uploadId, partSize };
        },

        async part(_dir, _name, uploadId, partNumber, body, size) {
          const s = await ctx.state.get<Session>(stateKey(uploadId));
          if (!s) throw new DriverError("NOT_FOUND", "upload session expired");
          const fl = await sizedBody(body, size);
          if (s.kind === "s3") {
            const u = `${s.url}?partNumber=${partNumber}&uploadId=${encodeURIComponent(s.uploadId)}`;
            const res = await s3("PUT", u, s.creds, { "content-length": String(size) }, fl.body);
            const etag = res.headers.get("etag");
            if (!etag) throw new DriverError("UPSTREAM", "no ETag for uploaded part");
            return { etag };
          }
          await chunkPart(s.file.fileKey, partNumber, s.chunks, fl.body, s.auth);
          return { etag: String(partNumber) };
        },

        async complete(dir, _name, uploadId, parts) {
          const s = await ctx.state.get<Session>(stateKey(uploadId));
          if (!s) throw new DriverError("NOT_FOUND", "upload session expired");
          if (s.kind === "s3") {
            const xml = `<CompleteMultipartUpload>${[...parts]
              .sort((a, b) => a.partNumber - b.partNumber)
              .map((x) => `<Part><PartNumber>${x.partNumber}</PartNumber><ETag>${escapeXml(x.etag)}</ETag></Part>`)
              .join("")}</CompleteMultipartUpload>`;
            const res = await s3("POST", `${s.url}?uploadId=${encodeURIComponent(s.uploadId)}`, s.creds, { "content-type": "application/xml" }, xml);
            const text = await res.text();
            if (/<Error>/.test(text)) throw new DriverError("UPSTREAM", xmlTag(text, "Message") || "complete failed");
            await s3Finish(s.token, id(dir));
          } else {
            await chunkMerge(s.file.fileKey, s.auth);
            await finishUpload(s.file, id(dir));
          }
          await ctx.state.delete(stateKey(uploadId));
        },

        async abort(_dir, _name, uploadId) {
          const s = await ctx.state.get<Session>(stateKey(uploadId));
          await ctx.state.delete(stateKey(uploadId));
          if (s?.kind === "s3") await s3("DELETE", `${s.url}?uploadId=${encodeURIComponent(s.uploadId)}`, s.creds, {});
        },
      },
    };
    return driver;
  },
});

function between(str: string, start: string, end: string): string {
  const n = str.indexOf(start);
  if (n === -1) return "";
  const rest = str.slice(n + start.length);
  const m = rest.indexOf(end);
  return m === -1 ? "" : rest.slice(0, m);
}

function time(s?: string): number | undefined {
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) && t > 0 ? t : undefined;
}

/** `Mon Jan 02 2006 15:04:05 GMT+0800 (中国标准时间)` in UTC+8, as sent by OpenList. */
function chinaDate(): string {
  const d = new Date(Date.now() + 8 * 3600_000);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const p = (n: number) => String(n).padStart(2, "0");
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${p(d.getUTCDate())} ${d.getUTCFullYear()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} GMT+0800 (中国标准时间)`;
}

function xmlTag(xml: string, name: string): string {
  const m = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? m[1] : "";
}

function escapeXml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
