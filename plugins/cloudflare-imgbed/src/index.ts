/**
 * CloudFlare ImgBed (MarSeventh/CloudFlare-ImgBed) driver.
 *
 * Path based. Directories only exist while they contain files, so `mkdir` creates a
 * "virtual" directory (kept in `ctx.state`) that disappears once a file is uploaded into it.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  encodePath,
  errorFromStatus,
  fileBody,
  mimeFromName,
  normalizePath,
  type Driver,
  type FileStream,
  type Obj,
} from "@cf-pan/sdk";
import { multipartFileBody } from "./form";

interface Config {
  rootPath: string;
  address: string;
  token: string;
  smallChannelName: string;
  largeChannelName: string;
  largeChannelType: "" | "huggingface" | "telegram" | "cfr2" | "s3" | "discord";
  uploadThread: number;
}

interface FileItem {
  name: string;
  metadata?: Record<string, unknown> | null;
}

interface ListResponse {
  files?: FileItem[] | null;
  directories?: string[] | null;
}

type UploadResp = { src: string; publicUrl?: string }[];

const LIST_API = "/api/manage/list";
const DELETE_API = "/api/manage/delete";
const UPLOAD_API = "/upload";
const LIST_PAGE_SIZE = 1000;
const DIRECT_THRESHOLD = 20 * 1024 * 1024;
const CHUNK_SIZE = 5 * 1024 * 1024;
const CHUNKED_TYPES = new Set(["telegram", "cfr2", "s3", "discord"]);
const VDIR_KEY = "virtualDirs";
const PUBLIC_PREFIX_KEY = "publicUrlPrefix";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function getInt(m: Record<string, unknown>, ...keys: string[]): number {
  for (const k of keys) {
    if (k in m) {
      const v = m[k];
      if (typeof v === "number") return Math.trunc(v);
      if (typeof v === "string") return parseInt(v, 10) || 0;
      return 0;
    }
  }
  return 0;
}

const baseName = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const parentOf = (p: string) => {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
};

export default defineDriver<Config>({
  manifest: {
    name: "cloudflare-imgbed",
    displayName: "CloudFlare ImgBed",
    version: "1.0.0",
    sdk: 1,
    description: "Files hosted on a CloudFlare-ImgBed image hosting instance.",
    openlist: ["cloudflare_imgbed"],
    capabilities: { mkdir: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootPath", label: "Root path", type: "string", default: "/" },
      { key: "address", label: "Address", type: "url", required: true, placeholder: "https://img.example.com", help: "Backend API address of the image hosting service." },
      { key: "token", label: "Token", type: "password", required: true, help: "Authentication token (API token from the ImgBed admin panel)." },
      { key: "smallChannelName", label: "Small channel name", type: "string", help: "Channel name for regular files (typically <20MB)." },
      { key: "largeChannelName", label: "Large channel name", type: "string", help: "Channel name for large files." },
      {
        key: "largeChannelType",
        label: "Large channel type",
        type: "select",
        default: "",
        options: [
          { label: "(none)", value: "" },
          { label: "huggingface", value: "huggingface" },
          { label: "telegram", value: "telegram" },
          { label: "cfr2", value: "cfr2" },
          { label: "s3", value: "s3" },
          { label: "discord", value: "discord" },
        ],
        help: "telegram/cfr2/s3/discord use chunked upload (required for files over ~100 MB); others use a standard upload to the large channel.",
      },
      { key: "uploadThread", label: "Upload threads", type: "number", default: 3, help: "Kept for OpenList compatibility; uploads here are sequential." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const address = (c.address ?? "").replace(/\/+$/, "");
    if (!address) throw new DriverError("INVALID_CONFIG", "address is required");
    const rootPath = normalizePath(c.rootPath || "/");
    const full = (p?: string) => normalizePath(rootPath + "/" + (p ?? "/"));
    const auth = { authorization: `Bearer ${c.token}` };

    /** Request with retries on 429 / network errors and ImgBed `{error|message}` body parsing. */
    async function request<T>(
      method: string,
      path: string,
      opts: { query?: Record<string, string>; form?: Record<string, string>; json?: unknown } = {},
    ): Promise<T> {
      let url = address + path;
      if (opts.query) url += "?" + new URLSearchParams(opts.query).toString();
      const headers: Record<string, string> = { ...auth, accept: "application/json" };
      let body: string | undefined;
      if (opts.form) {
        headers["content-type"] = "application/x-www-form-urlencoded";
        body = new URLSearchParams(opts.form).toString();
      } else if (opts.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(opts.json);
      }
      for (let i = 0; i < 3; i++) {
        let res: Response;
        try {
          res = await ctx.fetch(url, { method, headers, body });
        } catch (e) {
          if (i < 2) {
            await sleep((i + 1) * 1000);
            continue;
          }
          throw new DriverError("UPSTREAM", (e as Error).message);
        }
        if (res.status === 429) {
          await res.body?.cancel();
          await sleep((i + 1) * 2000);
          continue;
        }
        const text = await res.text();
        let data: unknown;
        try {
          data = text ? JSON.parse(text) : undefined;
        } catch {
          data = undefined;
        }
        if (data && typeof data === "object" && !Array.isArray(data)) {
          const { error, message } = data as { error?: unknown; message?: unknown };
          const msg = (typeof error === "string" && error) || (typeof message === "string" && message) || "";
          if (msg) throw res.ok ? new DriverError("UPSTREAM", `API error: ${msg}`) : errorFromStatus(res.status, `API error: ${msg}`);
        }
        if (!res.ok) throw errorFromStatus(res.status, `HTTP ${res.status}`);
        return data as T;
      }
      throw new DriverError("RATE_LIMITED", "max retries exceeded");
    }

    async function virtualDirs(): Promise<string[]> {
      return (await ctx.state.get<string[]>(VDIR_KEY)) ?? [];
    }

    /** After an upload into a virtual dir, drop it and its virtual ancestors (they now exist for real). */
    async function settleVirtual(dirPath: string) {
      const set = new Set(await virtualDirs());
      let key = dirPath;
      let changed = false;
      while (set.delete(key)) {
        changed = true;
        key = parentOf(key);
      }
      if (changed) await ctx.state.set(VDIR_KEY, [...set]);
    }

    /** Handle `[{ src, publicUrl }]` from upload/merge: remember the public URL origin. */
    async function finishUpload(resp: UploadResp | undefined, dirPath: string) {
      if (!resp?.length || !resp[0].src) throw new DriverError("UPSTREAM", "no src returned");
      if (resp[0].publicUrl) {
        try {
          const u = new URL(resp[0].publicUrl);
          const prefix = `${u.protocol}//${u.host}`;
          if (prefix !== (await ctx.state.get<string>(PUBLIC_PREFIX_KEY))) await ctx.state.set(PUBLIC_PREFIX_KEY, prefix);
        } catch {
          // unparsable publicUrl: keep using the API address
        }
      }
      await settleVirtual(dirPath);
    }

    async function standardUpload(dirPath: string, file: FileStream) {
      let channel = c.smallChannelName;
      if (file.size >= DIRECT_THRESHOLD) channel = c.largeChannelName;
      if (!channel) throw new DriverError("INVALID_CONFIG", "channel name not configured");
      const qs = new URLSearchParams({ returnFormat: "default", channelName: channel, uploadFolder: dirPath, autoRetry: "true" });
      const form = await multipartFileBody(file);
      const res = await ctx.fetch(`${address}${UPLOAD_API}?${qs}`, {
        method: "POST",
        headers: { ...auth, "content-type": form.contentType },
        body: form.body,
      });
      const text = await res.text();
      if (res.status !== 200) throw errorFromStatus(res.status, `upload failed: ${text.slice(0, 300)}`);
      await finishUpload(JSON.parse(text) as UploadResp, dirPath);
    }

    interface ChunkSession {
      id: string;
      total: number;
      type: string;
      channel: string;
      mime: string;
    }

    async function chunkInit(name: string, size: number, mime: string): Promise<ChunkSession> {
      const type = c.largeChannelType;
      const channel = c.largeChannelName;
      if (!CHUNKED_TYPES.has(type)) {
        throw new DriverError("INVALID_CONFIG", "chunked upload needs large channel type telegram, cfr2, s3 or discord");
      }
      if (!channel) throw new DriverError("INVALID_CONFIG", "channel name not configured for chunked upload");
      const total = Math.max(1, Math.ceil(size / CHUNK_SIZE));
      const r = await request<{ success?: boolean; uploadId?: string }>("POST", UPLOAD_API, {
        query: { initChunked: "true", uploadChannel: type, channelName: channel },
        form: { originalFileName: name, originalFileType: mime, totalChunks: String(total) },
      });
      if (!r?.success || !r.uploadId) throw new DriverError("UPSTREAM", "initChunked returned no uploadId");
      return { id: r.uploadId, total, type, channel, mime };
    }

    async function chunkPart(s: ChunkSession, name: string, index: number, stream: ReadableStream<Uint8Array>, size: number) {
      const form = await multipartFileBody({ name, size, stream }, [
        ["uploadId", s.id],
        ["chunkIndex", String(index)],
        ["totalChunks", String(s.total)],
        ["originalFileName", name],
        ["originalFileType", s.mime],
      ]);
      const qs = new URLSearchParams({ chunked: "true", uploadChannel: s.type, channelName: s.channel });
      const res = await ctx.fetch(`${address}${UPLOAD_API}?${qs}`, {
        method: "POST",
        headers: { ...auth, "content-type": form.contentType },
        body: form.body,
      });
      if (res.status !== 200) {
        const text = await res.text();
        throw errorFromStatus(res.status, `chunk ${index} upload failed: ${text.slice(0, 300)}`);
      }
      await res.body?.cancel();
    }

    async function chunkMerge(s: ChunkSession, dirPath: string, name: string) {
      const resp = await request<UploadResp>("POST", UPLOAD_API, {
        query: { chunked: "true", merge: "true", uploadChannel: s.type, channelName: s.channel, returnFormat: "default", uploadFolder: dirPath },
        form: { uploadId: s.id, totalChunks: String(s.total), originalFileName: name, originalFileType: s.mime },
      });
      await finishUpload(resp, dirPath);
    }

    const driver: Driver = {
      async init() {
        await request("GET", LIST_API, { query: { start: "0", count: "1", dir: "/" } });
      },

      async list(dir) {
        const dirPath = full(dir.path);
        const dirSeen = new Set<string>();
        const fileSeen = new Set<string>();
        const out: Obj[] = [];
        for (let start = 0; ; start += LIST_PAGE_SIZE) {
          const r = await request<ListResponse>("GET", LIST_API, {
            query: { dir: dirPath, start: String(start), count: String(LIST_PAGE_SIZE) },
          });
          const dirs = r?.directories ?? [];
          const files = r?.files ?? [];
          if (!dirs.length && !files.length) break;
          for (const raw of dirs) {
            const p = "/" + raw.replace(/\/+$/, "");
            if (dirSeen.has(p)) continue;
            dirSeen.add(p);
            out.push({ name: baseName(p), size: 0, isDir: true });
          }
          for (const item of files) {
            if (fileSeen.has(item.name)) continue;
            fileSeen.add(item.name);
            const name = baseName(item.name.replace(/\/+$/, ""));
            const m = item.metadata ?? {};
            const ts = getInt(m, "TimeStamp");
            out.push({
              name,
              size: getInt(m, "FileSizeBytes", "File-Size"),
              isDir: false,
              modified: ts > 0 ? ts : undefined,
              mime: mimeFromName(name),
            });
          }
          if (dirs.length + files.length < LIST_PAGE_SIZE) break;
        }
        for (const v of await virtualDirs()) {
          if (parentOf(v) !== dirPath || v === dirPath || dirSeen.has(v)) continue;
          out.push({ name: baseName(v), size: 0, isDir: true, extra: { virtual: true } });
        }
        return out;
      },

      async link(file) {
        const p = encodePath(full(file.path));
        const prefix = await ctx.state.get<string>(PUBLIC_PREFIX_KEY);
        return { url: prefix ? prefix + p : `${address}/file${p}` };
      },

      async mkdir(parent, name) {
        const p = full(normalizePath((parent.path ?? "/") + "/" + name));
        const set = new Set(await virtualDirs());
        set.add(p);
        await ctx.state.set(VDIR_KEY, [...set]);
        return { name, size: 0, isDir: true, extra: { virtual: true } };
      },

      async remove(obj) {
        const p = full(obj.path);
        if (obj.extra?.virtual) {
          const set = new Set(await virtualDirs());
          set.delete(p);
          await ctx.state.set(VDIR_KEY, [...set]);
          return;
        }
        await request("POST", DELETE_API + encodePath(p), { query: { folder: String(obj.isDir) } });
      },

      async put(dir, file) {
        const dirPath = full(dir.path);
        if (file.size >= DIRECT_THRESHOLD && CHUNKED_TYPES.has(c.largeChannelType)) {
          const { body, size } = await fileBody(file);
          const mime = file.mime || mimeFromName(file.name);
          const s = await chunkInit(file.name, size, mime);
          let i = 0;
          for await (const chunk of chunkStream(new Response(body).body!, CHUNK_SIZE)) {
            await chunkPart(s, file.name, i++, new Response(chunk).body!, chunk.byteLength);
          }
          await chunkMerge(s, dirPath, file.name);
          return;
        }
        // Files below 20 MB, and large files on channels without chunked upload (incl. huggingface),
        // go through the standard upload endpoint.
        await standardUpload(dirPath, file);
      },

      // uploadId = JSON ChunkSession. Parts are 5 MiB, uploaded in order.
      multipart: {
        async init(_dir, name, size, mime) {
          const s = await chunkInit(name, size, mime || mimeFromName(name));
          return { uploadId: JSON.stringify(s), partSize: CHUNK_SIZE };
        },
        async part(_dir, name, uploadId, partNumber, body, size) {
          await chunkPart(JSON.parse(uploadId) as ChunkSession, name, partNumber - 1, body, size);
          return { etag: String(partNumber) };
        },
        async complete(dir, name, uploadId) {
          await chunkMerge(JSON.parse(uploadId) as ChunkSession, full(dir.path), name);
        },
      },
    };
    return driver;
  },
});
