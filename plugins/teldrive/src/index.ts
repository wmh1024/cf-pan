/**
 * Teldrive (self-hosted Telegram-backed drive) driver. Path-based listing; mutations use file ids.
 *
 * Auth: the `access_token=…` cookie of a logged-in Teldrive web session.
 * Downloads go through `/api/files/{id}/{name}` with the cookie (proxied), or — with
 * "use share link" — through a public share URL that the browser can be redirected to.
 */
import {
  chunkStream,
  DriverError,
  defineDriver,
  errorFromStatus,
  md5Hex,
  mimeFromName,
  sizedBody,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";

interface Config {
  url: string;
  rootPath: string;
  cookie: string;
  useShareLink: boolean;
  chunkSize: number;
  randomChunkName: boolean;
}

interface TdObject {
  id: string;
  name: string;
  type: string;
  mimeType?: string;
  parentId?: string;
  size?: number;
  encrypted?: boolean;
  updatedAt?: string;
}

interface ListResp {
  items: TdObject[] | null;
  meta: { count: number; totalPages: number; currentPage: number };
}

interface FilePart {
  name: string;
  partId: number;
  partNo: number;
  channelId?: number;
  size?: number;
  encrypted?: boolean;
  salt?: string;
}

interface ShareObj {
  id: string;
  protected?: boolean;
  expiresAt?: string;
}

/** State carried in the opaque multipart upload id. */
interface UploadState {
  fileId: string;
  size: number;
  partSize: number;
}

const MiB = 1024 * 1024;
const MAX_RETRIES = 3;

export default defineDriver<Config>({
  manifest: {
    name: "teldrive",
    displayName: "Teldrive",
    version: "1.0.0",
    sdk: 1,
    description: "Teldrive — Telegram-backed self-hosted drive.",
    openlist: ["Teldrive"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "url", label: "URL", type: "url", required: true, placeholder: "https://teldrive.example.com" },
      { key: "rootPath", label: "Root folder path", type: "string", default: "/" },
      {
        key: "cookie",
        label: "Cookie",
        type: "password",
        required: true,
        help: "access_token=xxx — copy the `access_token` cookie from a logged-in Teldrive web session.",
      },
      {
        key: "useShareLink",
        label: "Use share link",
        type: "boolean",
        default: false,
        help: "Create share link when getting link to support 302. If disabled, downloads are proxied by the Worker.",
      },
      { key: "chunkSize", label: "Chunk size (MiB)", type: "number", default: 10, help: "Chunk size in MiB (max 90)." },
      { key: "randomChunkName", label: "Random chunk name", type: "boolean", default: true, help: "Random chunk name" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const base = (c.url ?? "").replace(/\/+$/, "");
    const cookie = (c.cookie ?? "").trim();
    if (!base) throw new DriverError("INVALID_CONFIG", "url is required");
    if (!cookie.startsWith("access_token=")) throw new DriverError("INVALID_CONFIG", "cookie must start with 'access_token='");
    const rootPath = "/" + (c.rootPath ?? "").split("/").filter(Boolean).join("/");
    const chunkSize = Math.min(90, Math.max(1, Number(c.chunkSize) || 10)) * MiB;

    const join = (dir: string, name: string) => (dir === "/" ? "" : dir) + "/" + name;
    /** Mount-relative path → Teldrive absolute path. */
    const real = (o: Obj | string) => {
      const p = typeof o === "string" ? o : (o.path ?? "/");
      if (p === "/") return rootPath;
      return rootPath === "/" ? p : rootPath + p;
    };
    const splitPath = (p: string): [string, string] => {
      const i = p.lastIndexOf("/");
      return [i <= 0 ? "/" : p.slice(0, i), p.slice(i + 1)];
    };

    async function request<T = unknown>(
      method: string,
      uri: string,
      opts: { query?: Record<string, string>; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {},
    ): Promise<T> {
      let u = base + uri;
      if (opts.query) u += "?" + new URLSearchParams(opts.query).toString();
      const headers: Record<string, string> = { cookie, accept: "application/json", ...opts.headers };
      let body = opts.body;
      if (opts.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(opts.json);
      }
      const res = await ctx.fetch(u, { method, headers, body });
      const text = await res.text();
      if (!res.ok) {
        let msg = text.slice(0, 300) || res.statusText;
        try {
          const e = JSON.parse(text) as { code?: number; message?: string };
          if (e.message) msg = `${e.message} (code ${e.code ?? res.status})`;
        } catch {}
        throw errorFromStatus(res.status, `[Teldrive] ${msg}`);
      }
      return (text ? JSON.parse(text) : undefined) as T;
    }

    const toObj = (f: TdObject): Obj => {
      const isDir = f.type === "folder";
      return {
        id: f.id,
        name: f.name,
        size: isDir ? 0 : (f.size ?? 0),
        isDir,
        modified: f.updatedAt ? Date.parse(f.updatedAt) : undefined,
        mime: isDir ? undefined : f.mimeType || mimeFromName(f.name),
      };
    };

    async function listReal(dirPath: string): Promise<Obj[]> {
      const page = (n: number) =>
        request<ListResp>("GET", "/api/files", { query: { path: dirPath, limit: "500", page: String(n) } });
      const first = await page(1);
      const total = first.meta?.totalPages ?? 0;
      if (total < 1) return [];
      const items = [...(first.items ?? [])];
      for (let start = 2; start <= total; start += 8) {
        const batch = [];
        for (let i = start; i < Math.min(start + 8, total + 1); i++) batch.push(page(i));
        for (const r of await Promise.all(batch)) items.push(...(r.items ?? []));
      }
      return items.map(toObj);
    }

    /** `operation=find` lookup of an exact child; null when absent. */
    async function findFile(dirPath: string, name: string, isFolder: boolean): Promise<Obj | null> {
      const r = await request<ListResp>("GET", "/api/files", {
        query: { path: dirPath, name, type: isFolder ? "folder" : "file", operation: "find" },
      });
      const f = r.items?.[0];
      return f ? toObj(f) : null;
    }

    const removeIds = (ids: string[]) => request("POST", "/api/files/delete", { json: { ids } });

    /** Folder id for a directory Obj; the mount root carries none, so look it up. */
    async function dirId(dir: Obj): Promise<string> {
      if (dir.id) return dir.id;
      const p = real(dir);
      if (p === "/") return "";
      const [parent, name] = splitPath(p);
      const f = await findFile(parent, name, true);
      if (!f?.id) throw new DriverError("NOT_FOUND", `folder ${p} not found`);
      return f.id;
    }

    async function partName(fileName: string, partNo: number, totalParts: number) {
      if (c.randomChunkName !== false) return md5Hex(crypto.randomUUID());
      return totalParts > 1 ? `${fileName}.part.${String(partNo).padStart(3, "0")}` : fileName;
    }

    async function uploadPart(fileId: string, fileName: string, partNo: number, name: string, body: BodyInit, size: number) {
      const part = await request<FilePart>("POST", `/api/uploads/${encodeURIComponent(fileId)}`, {
        query: { partName: name, partNo: String(partNo), fileName },
        headers: { "content-type": "application/octet-stream", "content-length": String(size) },
        body,
      });
      if (!part?.name) throw new DriverError("UPSTREAM", `[Teldrive] upload chunk ${partNo} failed: part info missing`);
      return part;
    }

    /** Upload an in-memory chunk, retrying with backoff (the bytes are buffered, so retry is safe). */
    async function uploadBufferedPart(fileId: string, fileName: string, partNo: number, totalParts: number, chunk: Uint8Array<ArrayBuffer>) {
      for (let attempt = 1; ; attempt++) {
        try {
          return await uploadPart(fileId, fileName, partNo, await partName(fileName, partNo, totalParts), chunk, chunk.byteLength);
        } catch (e) {
          if (attempt >= MAX_RETRIES) throw e;
          await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
        }
      }
    }

    const deleteUpload = (fileId: string) =>
      request("DELETE", `/api/uploads/${encodeURIComponent(fileId)}`).catch(() => undefined);

    /** Replace any same-named file, then register the uploaded parts as a file. */
    async function finishFile(dirPath: string, name: string, fileId: string, expectedParts: number, size: number) {
      const remote = (await request<FilePart[] | null>("GET", `/api/uploads/${encodeURIComponent(fileId)}`)) ?? [];
      if (remote.length !== expectedParts)
        throw new DriverError("UPSTREAM", `[Teldrive] file parts count mismatch: expected ${expectedParts}, got ${remote.length}`);
      remote.sort((a, b) => a.partNo - b.partNo);
      const existing = await findFile(dirPath, name, false);
      if (existing?.id) await removeIds([existing.id]);
      await request("POST", "/api/files", {
        json: { name, type: "file", path: dirPath, parts: remote.map((p) => ({ id: p.partId, salt: p.salt })), size },
      });
    }

    async function touch(dirPath: string, name: string) {
      const existing = await findFile(dirPath, name, false);
      if (existing?.id) await removeIds([existing.id]);
      await request("POST", "/api/files", { json: { name, type: "file", path: dirPath } });
    }

    async function copyFile(src: Obj, dstPath: string) {
      const existing = await findFile(dstPath, src.name, src.isDir);
      if (existing?.id) await removeIds([existing.id]);
      await request("POST", `/api/files/${encodeURIComponent(src.id!)}/copy`, {
        json: { newName: src.name, destination: dstPath },
      });
    }

    async function copyTree(src: Obj, srcPath: string, dstPath: string): Promise<void> {
      if (!src.isDir) return copyFile(src, dstPath);
      const children = await listReal(srcPath);
      await request("POST", "/api/files/mkdir", { json: { path: join(dstPath, src.name) } });
      const newDst = join(dstPath, src.name);
      for (const child of children) await copyTree(child, join(srcPath, child.name), newDst);
    }

    async function getShare(fileId: string): Promise<ShareObj | null> {
      try {
        const s = await request<ShareObj>("GET", `/api/files/${encodeURIComponent(fileId)}/share`);
        return s?.id ? s : null;
      } catch (e) {
        if (e instanceof DriverError && (e.code === "NOT_FOUND" || e.code === "UPSTREAM")) return null;
        throw e;
      }
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("NOT_SUPPORTED", "operation not supported on the mount root");
      return o.id;
    };

    const driver: Driver = {
      async list(dir) {
        return listReal(real(dir));
      },

      async link(file) {
        const fid = id(file);
        if (c.useShareLink) {
          let share = await getShare(fid);
          if (!share) {
            const expiresAt = new Date(Date.now() + 3600_000).toISOString();
            await request("POST", `/api/files/${encodeURIComponent(fid)}/share`, { json: { expiresAt } });
            share = await getShare(fid);
            if (!share) throw new DriverError("UPSTREAM", "[Teldrive] failed to create share link");
          }
          const exp = share.expiresAt ? Date.parse(share.expiresAt) : NaN;
          return {
            url: `${base}/api/shares/${encodeURIComponent(share.id)}/files/${encodeURIComponent(fid)}/${encodeURIComponent(file.name)}`,
            expiresAt: Number.isFinite(exp) && exp > 0 ? exp : undefined,
          };
        }
        return {
          url: `${base}/api/files/${encodeURIComponent(fid)}/${encodeURIComponent(file.name)}`,
          headers: { cookie },
        };
      },

      async mkdir(parent, name) {
        await request("POST", "/api/files/mkdir", { json: { path: join(real(parent), name) } });
      },

      async rename(obj, newName) {
        await request("PATCH", `/api/files/${encodeURIComponent(id(obj))}`, { json: { name: newName } });
      },

      async move(obj, dstDir) {
        await request("POST", "/api/files/move", { json: { ids: [id(obj)], destinationParent: await dirId(dstDir) } });
      },

      async copy(obj, dstDir) {
        id(obj);
        await copyTree(obj, real(obj), real(dstDir));
      },

      async remove(obj) {
        await removeIds([id(obj)]);
      },

      async put(dir, file) {
        const dirPath = real(dir);
        const fileId = crypto.randomUUID();
        try {
          // Look one chunk ahead so we know whether the current chunk is the last one
          // (needed for part naming when the size is unknown).
          const it = chunkStream(file.stream, chunkSize);
          let cur = await it.next();
          if (cur.done) return touch(dirPath, file.name);
          const knownParts = file.size > 0 ? Math.ceil(file.size / chunkSize) : 0;
          let partNo = 0;
          let total = 0;
          while (!cur.done) {
            const next = await it.next();
            partNo++;
            const totalParts = knownParts || (next.done && partNo === 1 ? 1 : partNo + 1);
            await uploadBufferedPart(fileId, file.name, partNo, totalParts, cur.value);
            total += cur.value.byteLength;
            cur = next;
          }
          await finishFile(dirPath, file.name, fileId, partNo, total);
        } finally {
          await deleteUpload(fileId);
        }
      },

      multipart: {
        async init(_dir, _name, size) {
          const st: UploadState = { fileId: crypto.randomUUID(), size, partSize: chunkSize };
          return { uploadId: JSON.stringify(st), partSize: chunkSize };
        },

        async part(_dir, name, uploadId, partNumber, body, size) {
          const st = JSON.parse(uploadId) as UploadState;
          const totalParts = Math.max(1, Math.ceil(st.size / st.partSize));
          const sized = await sizedBody(body, size);
          const p = await uploadPart(st.fileId, name, partNumber, await partName(name, partNumber, totalParts), sized.body, sized.size);
          return { etag: String(p.partId) };
        },

        async complete(dir, name, uploadId, parts) {
          const st = JSON.parse(uploadId) as UploadState;
          try {
            if (st.size === 0) await touch(real(dir), name);
            else await finishFile(real(dir), name, st.fileId, parts.length, st.size);
          } finally {
            await deleteUpload(st.fileId);
          }
        },

        async abort(_dir, _name, uploadId) {
          await deleteUpload((JSON.parse(uploadId) as UploadState).fileId);
        },
      },
    };
    return driver;
  },
});
