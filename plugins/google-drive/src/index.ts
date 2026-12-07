/**
 * Google Drive driver (Drive API v3). Id-based: the host resolves paths by walking `list()`.
 * Google-native documents (Docs/Sheets/…) have no binary content and are hidden.
 */
import { chunkStream, fileBody, sizedBody, DriverError, defineDriver, fetchJson, mimeFromName, oauthTokenManager, type Driver, type FetchJsonInit, type Obj } from "@cf-pan/sdk";

interface Config {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  rootFolderId: string;
  useTrash: boolean;
}

const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";
/** Resumable chunk size: must be a multiple of 256 KiB. */
const CHUNK = 256 * 1024 * 32; // 8 MiB
const FIELDS = "id,name,mimeType,size,modifiedTime,createdTime,thumbnailLink,md5Checksum,sha1Checksum,sha256Checksum,shortcutDetails";

interface GFile {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  createdTime?: string;
  thumbnailLink?: string;
  md5Checksum?: string;
  sha1Checksum?: string;
  sha256Checksum?: string;
  shortcutDetails?: { targetId: string; targetMimeType: string };
}

export default defineDriver<Config>({
  manifest: {
    name: "google-drive",
    displayName: "Google Drive",
    version: "1.0.0",
    sdk: 1,
    description: "Google Drive (My Drive and shared drives) via the Drive v3 API.",
    openlist: ["GoogleDrive"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "clientId", label: "Client ID", type: "string", required: true },
      { key: "clientSecret", label: "Client secret", type: "password", required: true },
      { key: "refreshToken", label: "Refresh token", type: "password", required: true },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "root", help: "`root` for My Drive, or a folder / shared-drive id." },
      { key: "useTrash", label: "Move to trash instead of deleting", type: "boolean", default: true },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const tokens = oauthTokenManager(ctx, { tokenUrl: "https://oauth2.googleapis.com/token" });

    async function authHeaders(force = false) {
      return { authorization: `Bearer ${await tokens.token(force)}` };
    }

    async function api<T = any>(url: string, init: FetchJsonInit = {}): Promise<T> {
      const full = url.startsWith("http") ? url : API + url;
      for (let attempt = 0; ; attempt++) {
        const headers = new Headers(init.headers);
        headers.set("authorization", (await authHeaders(attempt > 0)).authorization);
        try {
          return await fetchJson<T>(ctx.fetch, full, {
            ...init,
            headers,
            query: { supportsAllDrives: true, ...init.query },
          });
        } catch (e) {
          if (attempt === 0 && e instanceof DriverError && e.code === "UNAUTHORIZED") continue;
          throw e;
        }
      }
    }

    const toObj = (f: GFile): Obj => {
      const target = f.mimeType === SHORTCUT && f.shortcutDetails ? f.shortcutDetails : undefined;
      const mime = target?.targetMimeType ?? f.mimeType;
      const isDir = mime === FOLDER;
      const hash: Record<string, string> = {};
      if (f.md5Checksum) hash.md5 = f.md5Checksum;
      if (f.sha1Checksum) hash.sha1 = f.sha1Checksum;
      if (f.sha256Checksum) hash.sha256 = f.sha256Checksum;
      return {
        id: target?.targetId ?? f.id,
        name: f.name,
        size: Number(f.size ?? 0),
        isDir,
        modified: f.modifiedTime ? Date.parse(f.modifiedTime) : undefined,
        created: f.createdTime ? Date.parse(f.createdTime) : undefined,
        mime: isDir ? undefined : mime || mimeFromName(f.name),
        thumb: f.thumbnailLink,
        hash: Object.keys(hash).length ? hash : undefined,
      };
    };

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    async function startResumable(dir: Obj, name: string, size: number, mime?: string): Promise<string> {
      const headers: Record<string, string> = {
        ...(await authHeaders()),
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": mime || mimeFromName(name),
      };
      if (size >= 0) headers["x-upload-content-length"] = String(size);
      const res = await ctx.fetch(`${UPLOAD}?uploadType=resumable&supportsAllDrives=true`, {
        method: "POST",
        headers,
        body: JSON.stringify({ name, parents: [id(dir)] }),
      });
      const loc = res.headers.get("location");
      if (!res.ok || !loc) throw new DriverError("UPSTREAM", `resumable upload init failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      return loc;
    }

    /** PUT one chunk of a resumable upload. Returns the final file on the last chunk. */
    async function putChunk(session: string, data: Uint8Array | ReadableStream<Uint8Array>, offset: number, length: number, total: number | "*") {
      let body: BodyInit = data as BodyInit;
      if (data instanceof ReadableStream) {
        const fl = await sizedBody(data, length);
        body = fl.body;
      }
      const range = length > 0 ? `bytes ${offset}-${offset + length - 1}/${total}` : `bytes */${total}`;
      const res = await ctx.fetch(session, { method: "PUT", headers: { "content-range": range, "content-length": String(length) }, body });
      if (res.status === 308) return undefined;
      if (!res.ok) throw new DriverError("UPSTREAM", `upload chunk failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      return (await res.json()) as GFile;
    }

    const driver: Driver = {
      async init() {
        await tokens.token();
      },

      async root() {
        return { id: c.rootFolderId || "root", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        let pageToken: string | undefined;
        do {
          const r: { files: GFile[]; nextPageToken?: string } = await api("/files", {
            query: {
              q: `'${id(dir).replace(/'/g, "\\'")}' in parents and trashed = false`,
              fields: `nextPageToken,files(${FIELDS})`,
              pageSize: 1000,
              includeItemsFromAllDrives: true,
              pageToken,
            },
          });
          for (const f of r.files) {
            const mime = f.mimeType === SHORTCUT ? f.shortcutDetails?.targetMimeType : f.mimeType;
            // Native Google Docs have no downloadable bytes; hide them.
            if (mime?.startsWith("application/vnd.google-apps.") && mime !== FOLDER) continue;
            out.push(toObj(f));
          }
          pageToken = r.nextPageToken;
        } while (pageToken);
        return out;
      },

      async link(file) {
        // Bearer header → host always proxies; host forwards Range itself.
        return {
          url: `${API}/files/${encodeURIComponent(id(file))}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`,
          headers: await authHeaders(),
          expiresAt: Date.now() + 30 * 60 * 1000,
        };
      },

      async mkdir(parent, name) {
        return toObj(
          await api<GFile>("/files", { method: "POST", query: { fields: FIELDS }, json: { name, mimeType: FOLDER, parents: [id(parent)] } }),
        );
      },

      async rename(obj, newName) {
        return toObj(await api<GFile>(`/files/${id(obj)}`, { method: "PATCH", query: { fields: FIELDS }, json: { name: newName } }));
      },

      async move(obj, dst) {
        const cur = await api<{ parents?: string[] }>(`/files/${id(obj)}`, { query: { fields: "parents" } });
        return toObj(
          await api<GFile>(`/files/${id(obj)}`, {
            method: "PATCH",
            query: { addParents: id(dst), removeParents: (cur.parents ?? []).join(",") || undefined, fields: FIELDS },
            json: {},
          }),
        );
      },

      async copy(obj, dst) {
        if (obj.isDir) throw new DriverError("NOT_SUPPORTED", "Google Drive cannot copy folders");
        return toObj(await api<GFile>(`/files/${id(obj)}/copy`, { method: "POST", query: { fields: FIELDS }, json: { parents: [id(dst)] } }));
      },

      async remove(obj) {
        if (c.useTrash !== false) {
          await api(`/files/${id(obj)}`, { method: "PATCH", json: { trashed: true } });
          return;
        }
        const res = await ctx.fetch(`${API}/files/${encodeURIComponent(id(obj))}?supportsAllDrives=true`, {
          method: "DELETE",
          headers: await authHeaders(),
        });
        if (!res.ok && res.status !== 404) throw new DriverError("UPSTREAM", `delete failed: HTTP ${res.status}`);
      },

      async put(dir, file) {
        const { body: sized, size: total } = await fileBody(file);
        const stream = new Response(sized).body!;
        const session = await startResumable(dir, file.name, total, file.mime);
        if (total === 0) {
          const f = await putChunk(session, new Uint8Array(0), 0, 0, 0);
          return f ? toObj(f) : undefined;
        }
        let offset = 0;
        let result: GFile | undefined;
        for await (const chunk of chunkStream(stream, CHUNK)) {
          result = await putChunk(session, chunk, offset, chunk.byteLength, total);
          offset += chunk.byteLength;
        }
        return result ? toObj(result) : undefined;
      },

      // Parts must be uploaded in order. uploadId = "<size>|<session url>"
      multipart: {
        async init(dir, name, size, mime) {
          const session = await startResumable(dir, name, size, mime);
          return { uploadId: `${size}|${session}`, partSize: CHUNK };
        },
        async part(_dir, _name, uploadId, partNumber, body, size) {
          const i = uploadId.indexOf("|");
          await putChunk(uploadId.slice(i + 1), body, (partNumber - 1) * CHUNK, size, Number(uploadId.slice(0, i)));
          return { etag: String(partNumber) };
        },
        async complete() {
          // Finalised by the last chunk.
        },
        async abort(_dir, _name, uploadId) {
          await ctx.fetch(uploadId.slice(uploadId.indexOf("|") + 1), { method: "DELETE" }).catch(() => {});
        },
      },
    };
    return driver;
  },
});
