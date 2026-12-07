/**
 * Dropbox driver (API v2). Path-based; `rootPath` is prepended to every path.
 */
import { chunkStream, fileBody, sizedBody, DriverError, defineDriver, mimeFromName, normalizePath, oauthTokenManager, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  rootPath: string;
}

const RPC = "https://api.dropboxapi.com/2";
const CONTENT = "https://content.dropboxapi.com/2";
const SIMPLE_UPLOAD_MAX = 150 * 1024 * 1024;
/** Upload-session chunk size (must be a multiple of 4 MiB for concurrent sessions; we upload sequentially). */
const CHUNK = 16 * 1024 * 1024;

interface Entry {
  ".tag": "file" | "folder" | "deleted";
  id: string;
  name: string;
  path_display?: string;
  size?: number;
  server_modified?: string;
  client_modified?: string;
  content_hash?: string;
}

export default defineDriver<Config>({
  manifest: {
    name: "dropbox",
    displayName: "Dropbox",
    version: "1.0.0",
    sdk: 1,
    description: "Dropbox via API v2 (refresh-token auth with your own app key/secret).",
    openlist: ["Dropbox"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "clientId", label: "App key", type: "string", required: true },
      { key: "clientSecret", label: "App secret", type: "password", required: true },
      { key: "refreshToken", label: "Refresh token", type: "password", required: true, help: "Obtained with `token_access_type=offline`." },
      { key: "rootPath", label: "Root path", type: "string", default: "/" },
    ],
  },

  create(ctx) {
    const rootPath = normalizePath(ctx.config.rootPath || "/");
    const tokens = oauthTokenManager(ctx, { tokenUrl: "https://api.dropboxapi.com/oauth2/token" });

    /** Mount-relative path → Dropbox API path ("" is the Dropbox root). */
    const dbx = (p: string) => {
      const full = normalizePath(rootPath + "/" + p);
      return full === "/" ? "" : full;
    };
    const pathOf = (o: Obj) => dbx(o.path ?? "/");
    const child = (dir: Obj, name: string) => dbx(`${dir.path ?? "/"}/${name}`);

    /** Dropbox answers most logical errors with 409 + `error_summary`. */
    async function raise(res: Response): Promise<never> {
      const text = await res.text();
      let summary = text;
      try {
        summary = JSON.parse(text).error_summary ?? text;
      } catch {}
      if (res.status === 401) throw new DriverError("UNAUTHORIZED", summary);
      if (res.status === 429) throw new DriverError("RATE_LIMITED", summary);
      if (res.status === 409) {
        if (summary.includes("not_found")) throw new DriverError("NOT_FOUND", summary);
        if (summary.includes("conflict")) throw new DriverError("ALREADY_EXISTS", summary);
      }
      throw new DriverError("UPSTREAM", `HTTP ${res.status}: ${summary.slice(0, 300)}`);
    }

    async function call(url: string, init: (token: string) => RequestInit): Promise<Response> {
      for (let attempt = 0; ; attempt++) {
        const res = await ctx.fetch(url, init(await tokens.token(attempt > 0)));
        if (res.ok) return res;
        if (res.status === 401 && attempt === 0) continue;
        return raise(res);
      }
    }

    async function rpc<T = any>(endpoint: string, body: unknown): Promise<T> {
      const res = await call(`${RPC}${endpoint}`, (t) => ({
        method: "POST",
        headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      }));
      return (await res.json()) as T;
    }

    async function content<T = any>(endpoint: string, arg: unknown, body: BodyInit | null, length: number): Promise<T> {
      const res = await call(`${CONTENT}${endpoint}`, (t) => ({
        method: "POST",
        headers: {
          authorization: `Bearer ${t}`,
          "content-type": "application/octet-stream",
          "content-length": String(length),
          "dropbox-api-arg": headerJson(arg),
        },
        body,
      }));
      const text = await res.text();
      return (text ? JSON.parse(text) : undefined) as T;
    }

    const toObj = (e: Entry): Obj => ({
      id: e.id,
      name: e.name,
      size: e.size ?? 0,
      isDir: e[".tag"] === "folder",
      modified: e.server_modified ? Date.parse(e.server_modified) : undefined,
      mime: e[".tag"] === "folder" ? undefined : mimeFromName(e.name),
      hash: e.content_hash ? { dropbox: e.content_hash } : undefined,
    });

    async function session(stream: ReadableStream<Uint8Array>, total: number, path: string): Promise<Entry> {
      let sessionId: string | undefined;
      let offset = 0;
      for await (const chunk of chunkStream(stream, CHUNK)) {
        if (!sessionId) {
          sessionId = (await content<{ session_id: string }>("/files/upload_session/start", { close: false }, chunk, chunk.byteLength)).session_id;
        } else {
          await content("/files/upload_session/append_v2", { cursor: { session_id: sessionId, offset }, close: false }, chunk, chunk.byteLength);
        }
        offset += chunk.byteLength;
      }
      if (!sessionId) throw new DriverError("INTERNAL", "empty upload");
      return content<Entry>(
        "/files/upload_session/finish",
        { cursor: { session_id: sessionId, offset: total }, commit: { path, mode: "overwrite", autorename: false, mute: true } },
        null,
        0,
      );
    }

    const driver: Driver = {
      async init() {
        await tokens.token();
      },

      async list(dir) {
        const out: Obj[] = [];
        let r = await rpc<{ entries: Entry[]; cursor: string; has_more: boolean }>("/files/list_folder", { path: pathOf(dir), limit: 2000 });
        for (;;) {
          for (const e of r.entries) if (e[".tag"] !== "deleted") out.push(toObj(e));
          if (!r.has_more) break;
          r = await rpc("/files/list_folder/continue", { cursor: r.cursor });
        }
        return out;
      },

      async get(path) {
        const p = dbx(path);
        if (p === "") return { name: "", size: 0, isDir: true };
        try {
          return toObj(await rpc<Entry>("/files/get_metadata", { path: p }));
        } catch (e) {
          if (e instanceof DriverError && e.code === "NOT_FOUND") return null;
          throw e;
        }
      },

      async link(file) {
        const r = await rpc<{ link: string }>("/files/get_temporary_link", { path: pathOf(file) });
        return { url: r.link, expiresAt: Date.now() + 3.5 * 3600 * 1000 };
      },

      async mkdir(parent, name) {
        const r = await rpc<{ metadata: Entry }>("/files/create_folder_v2", { path: child(parent, name), autorename: false });
        return toObj({ ...r.metadata, ".tag": "folder" });
      },

      async rename(obj, newName) {
        const parent = (obj.path ?? "/").replace(/\/[^/]*$/, "") || "/";
        const r = await rpc<{ metadata: Entry }>("/files/move_v2", { from_path: pathOf(obj), to_path: dbx(`${parent}/${newName}`) });
        return toObj(r.metadata);
      },

      async move(obj, dst) {
        const r = await rpc<{ metadata: Entry }>("/files/move_v2", { from_path: pathOf(obj), to_path: child(dst, obj.name) });
        return toObj(r.metadata);
      },

      async copy(obj, dst) {
        const r = await rpc<{ metadata: Entry }>("/files/copy_v2", { from_path: pathOf(obj), to_path: child(dst, obj.name) });
        return toObj(r.metadata);
      },

      async remove(obj) {
        await rpc("/files/delete_v2", { path: pathOf(obj) });
      },

      async put(dir, file) {
        const path = child(dir, file.name);
        const { body: sized, size: total } = await fileBody(file);
        if (total <= SIMPLE_UPLOAD_MAX) {
          return toObj(await content<Entry>("/files/upload", { path, mode: "overwrite", autorename: false, mute: true }, sized, total));
        }
        return toObj(await session(new Response(sized).body!, total, path));
      },

      // Parts must be uploaded sequentially. uploadId = "<size>|<session id>"
      multipart: {
        async init(_dir, _name, size) {
          const r = await content<{ session_id: string }>("/files/upload_session/start", { close: false }, new Uint8Array(0), 0);
          return { uploadId: `${size}|${r.session_id}`, partSize: CHUNK };
        },
        async part(_dir, _name, uploadId, partNumber, body, size) {
          const sessionId = uploadId.slice(uploadId.indexOf("|") + 1);
          const fl = await sizedBody(body, size);
          await content(
            "/files/upload_session/append_v2",
            { cursor: { session_id: sessionId, offset: (partNumber - 1) * CHUNK }, close: false },
            fl.body,
            size,
          );
          return { etag: String(partNumber) };
        },
        async complete(dir, name, uploadId) {
          const i = uploadId.indexOf("|");
          const r = await content<Entry>(
            "/files/upload_session/finish",
            {
              cursor: { session_id: uploadId.slice(i + 1), offset: Number(uploadId.slice(0, i)) },
              commit: { path: child(dir, name), mode: "overwrite", autorename: false, mute: true },
            },
            null,
            0,
          );
          return toObj(r);
        },
      },
    };
    return driver;
  },
});

/** Dropbox-API-Arg must be ASCII: escape everything above 0x7e as \uXXXX. */
function headerJson(v: unknown): string {
  return JSON.stringify(v).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}
