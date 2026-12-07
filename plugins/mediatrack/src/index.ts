/**
 * MediaTrack (mediatrack.cn) driver. Id-based.
 *
 * Uploads go to Tencent COS (S3-compatible, accelerate endpoint) with temporary credentials
 * issued by MediaTrack, then the asset is registered with its MD5.
 */
import { DriverError, defineDriver, errorFromStatus, fileBody, hashThrough, mimeFromName, sizedBody, toHex, type Driver, type FileStream, type Obj } from "@cf-pan/sdk";
import { Md5, type Md5State } from "./md5";
import { rfc3986, signedHeaders, type Credentials } from "./sigv4";

interface Config {
  accessToken: string;
  projectId: string;
  rootFolderId: string;
  orderBy: "updated_at" | "title" | "size";
  orderDesc: boolean;
}

interface Asset {
  id: string;
  title: string;
  size: string;
  created_at?: string;
  updated_at?: string;
  file?: { cover?: string; src?: string } | null;
}

interface UploadToken {
  credentials: { TmpSecretId: string; TmpSecretKey: string; Token: string };
  object: string;
  bucket: string;
  region: string;
}

interface Session {
  cred: Credentials;
  objectUrl: string;
  uploadId: string;
  src: string;
  dirId: string;
  name: string;
  mime: string;
  size: number;
  md5: Md5State;
  lastPart: number;
}

const JAYCE = "https://jayce.api.mediatrack.cn";
const KAYN = "https://kayn.api.mediatrack.cn";
const COS_ENDPOINT = "cos.accelerate.myqcloud.com";
const MiB = 1024 * 1024;
const UA = "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";

export default defineDriver<Config>({
  manifest: {
    name: "mediatrack",
    displayName: "MediaTrack",
    version: "1.0.0",
    sdk: 1,
    description: "MediaTrack (mediatrack.cn) media asset storage.",
    openlist: ["MediaTrack"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "accessToken", label: "Access token", type: "password", required: true, help: "Bearer token of a logged-in mediatrack.cn session (browser DevTools → `Authorization` header)." },
      { key: "projectId", label: "Project ID", type: "string" },
      { key: "rootFolderId", label: "Root folder ID", type: "string", help: "Asset id of the folder to mount." },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "title",
        options: ["updated_at", "title", "size"].map((v) => ({ label: v, value: v })),
      },
      { key: "orderDesc", label: "Order descending", type: "boolean", default: false },
    ],
  },

  create(ctx) {
    const c = ctx.config;

    async function request<T = any>(url: string, method = "GET", body?: unknown): Promise<T> {
      const res = await ctx.fetch(url, {
        method,
        headers: { "user-agent": UA, authorization: `Bearer ${c.accessToken}`, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data: { status?: string; message?: string } & Record<string, any> = {};
      try {
        data = JSON.parse(text);
      } catch {}
      if (data.status !== "SUCCESS") {
        const msg = data.message || text.slice(0, 300) || res.statusText;
        throw res.ok ? new DriverError("UPSTREAM", msg) : errorFromStatus(res.status, msg);
      }
      return data as T;
    }

    const toObj = (f: Asset, parentId: string): Obj => {
      const isDir = !f.file;
      return {
        id: f.id,
        name: f.title,
        size: Number.parseInt(f.size, 10) || 0,
        isDir,
        modified: f.updated_at ? Date.parse(f.updated_at) : undefined,
        created: f.created_at ? Date.parse(f.created_at) : undefined,
        mime: isDir ? undefined : mimeFromName(f.title),
        thumb: f.file?.cover ? "https://nano.mtres.cn/" + f.file.cover : undefined,
        extra: { parentId },
      };
    };

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    async function uploadToken(): Promise<{ src: string; cred: Credentials; objectUrl: string }> {
      const src = "assets/" + crypto.randomUUID();
      const r = await request<{ data: UploadToken }>(`${JAYCE}/v3/storage/tokens/asset?src=${encodeURIComponent(src)}`);
      const d = r.data;
      return {
        src,
        cred: { accessKeyId: d.credentials.TmpSecretId, secretAccessKey: d.credentials.TmpSecretKey, sessionToken: d.credentials.Token, region: d.region },
        objectUrl: `https://${d.bucket}.${COS_ENDPOINT}/${d.object.split("/").map(rfc3986).join("/")}`,
      };
    }

    async function cos(method: string, url: string, cred: Credentials, body?: BodyInit, extra: Record<string, string> = {}): Promise<Response> {
      const res = await ctx.fetch(url, { method, headers: await signedHeaders(method, url, cred, extra), body });
      if (!res.ok) {
        const text = await res.text();
        throw errorFromStatus(res.status, /<Message>([^<]*)<\/Message>/.exec(text)?.[1] || text.slice(0, 300) || res.statusText);
      }
      return res;
    }

    async function register(dirId: string, name: string, mime: string, size: number, src: string, hash: string) {
      await request(`${JAYCE}/v3/assets/${dirId}/children`, "POST", {
        category: 0,
        description: name,
        hash,
        mime,
        size,
        src,
        title: name,
        type: 0,
      });
    }

    const sessionKey = (uploadId: string) => `mp:${uploadId}`;
    async function session(uploadId: string): Promise<Session> {
      const s = await ctx.state.get<Session>(sessionKey(uploadId));
      if (!s) throw new DriverError("NOT_FOUND", "upload session expired");
      return s;
    }

    const driver: Driver = {
      async init() {
        await request("https://kayle.api.mediatrack.cn/users");
      },

      async root() {
        return { id: c.rootFolderId || "", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const parentId = id(dir);
        const sort = c.orderBy ? (c.orderDesc ? "-" : "") + c.orderBy : "";
        const out: Obj[] = [];
        for (let page = 1; ; page++) {
          const q = new URLSearchParams({ page: String(page), size: "50", sort });
          const r = await request<{ data: { assets: Asset[] | null } }>(`${JAYCE}/v4/assets/${parentId}/children?${q}`);
          const assets = r.data?.assets ?? [];
          if (assets.length === 0) break;
          for (const a of assets) out.push(toObj(a, parentId));
        }
        return out;
      },

      async link(file) {
        const q = new URLSearchParams({ asset_id: id(file), source_type: "project", password: "", source_id: c.projectId ?? "" });
        const r = await request<{ data: { token: string } }>(`${KAYN}/v1/download_token/asset?${q}`);
        const url = `${KAYN}/v1/download/redirect?token=${encodeURIComponent(r.data.token)}`;
        const res = await ctx.fetch(url, { redirect: "manual", headers: { "user-agent": UA } });
        await res.body?.cancel();
        const location = res.headers.get("location");
        if (res.status === 302 && location) return { url: location, expiresAt: Date.now() + 60_000 };
        return { url };
      },

      async mkdir(parent, name) {
        await request(`${JAYCE}/v3/assets/${id(parent)}/children`, "POST", { type: 1, title: name });
      },

      async rename(obj, newName) {
        await request(`${JAYCE}/v3/assets/${id(obj)}`, "PUT", { title: newName });
      },

      async move(obj, dst) {
        await request(`${JAYCE}/v4/assets/batch/move`, "POST", { parent_id: id(dst), ids: [id(obj)] });
      },

      async copy(obj, dst) {
        await request(`${JAYCE}/v4/assets/batch/clone`, "POST", { parent_id: id(dst), ids: [id(obj)] });
      },

      async remove(obj) {
        const parentId = obj.extra?.parentId as string | undefined;
        if (parentId === undefined) throw new DriverError("INTERNAL", "object has no parent id");
        await request(`${JAYCE}/v4/assets/batch/delete`, "DELETE", { origin_id: parentId, ids: [id(obj)] });
      },

      async put(dir, file: FileStream) {
        const { src, cred, objectUrl } = await uploadToken();
        const hashed = hashThrough("MD5", file.stream);
        const { body, size } = await fileBody({ ...file, stream: hashed.stream });
        await cos("PUT", objectUrl, cred, body);
        const mime = file.mime || mimeFromName(file.name);
        await register(id(dir), file.name, mime, size, src, toHex(await hashed.digest));
      },

      multipart: {
        async init(dir, name, size, mime) {
          const { src, cred, objectUrl } = await uploadToken();
          const res = await cos("POST", `${objectUrl}?uploads`, cred);
          const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(await res.text())?.[1];
          if (!uploadId) throw new DriverError("UPSTREAM", "COS did not return an upload id");
          const partSize = Math.min(90 * MiB, Math.max(20 * MiB, Math.ceil(size / 9999 / MiB) * MiB));
          const s: Session = { cred, objectUrl, uploadId, src, dirId: id(dir), name, mime: mime || mimeFromName(name), size, md5: new Md5().state(), lastPart: 0 };
          await ctx.state.set(sessionKey(uploadId), s, 86400);
          return { uploadId, partSize };
        },

        async part(_dir, _name, uploadId, partNumber, body, size) {
          const s = await session(uploadId);
          // Parts arrive in order; a re-sent part was already hashed.
          const fresh = partNumber === s.lastPart + 1;
          const md5 = new Md5(s.md5);
          const stream = fresh
            ? body.pipeThrough(
                new TransformStream<Uint8Array, Uint8Array>({
                  transform(chunk, ctl) {
                    md5.update(chunk);
                    ctl.enqueue(chunk);
                  },
                }),
              )
            : body;
          const sized = await sizedBody(stream, size);
          const url = `${s.objectUrl}?partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`;
          const res = await cos("PUT", url, s.cred, sized.body);
          const etag = res.headers.get("etag") ?? "";
          if (fresh) await ctx.state.set(sessionKey(uploadId), { ...s, md5: md5.state(), lastPart: partNumber }, 86400);
          return { etag };
        },

        async complete(_dir, _name, uploadId, parts) {
          const s = await session(uploadId);
          const xml =
            "<CompleteMultipartUpload>" +
            [...parts]
              .sort((a, b) => a.partNumber - b.partNumber)
              .map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${p.etag.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</ETag></Part>`)
              .join("") +
            "</CompleteMultipartUpload>";
          const res = await cos("POST", `${s.objectUrl}?uploadId=${encodeURIComponent(uploadId)}`, s.cred, xml, { "content-type": "application/xml" });
          const text = await res.text();
          if (text.includes("<Error>")) throw new DriverError("UPSTREAM", /<Message>([^<]*)<\/Message>/.exec(text)?.[1] || "complete multipart upload failed");
          await register(s.dirId, s.name, s.mime, s.size, s.src, new Md5(s.md5).hex());
          await ctx.state.delete(sessionKey(uploadId));
        },

        async abort(_dir, _name, uploadId) {
          const s = await ctx.state.get<Session>(sessionKey(uploadId));
          if (!s) return;
          await cos("DELETE", `${s.objectUrl}?uploadId=${encodeURIComponent(uploadId)}`, s.cred);
          await ctx.state.delete(sessionKey(uploadId));
        },
      },
    };
    return driver;
  },
});
