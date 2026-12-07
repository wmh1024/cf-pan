/**
 * Misskey Drive driver (id-based). Port of OpenList `drivers/misskey`.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type FileStream, type Obj } from "@cf-pan/sdk";

interface Config {
  endpoint: string;
  accessToken: string;
}

interface MFile {
  id: string;
  createdAt: string;
  name: string;
  type: string;
  md5: string;
  size: number;
  url: string;
  thumbnailUrl: string | null;
}

interface MFolder {
  id: string;
  createdAt: string;
  name: string;
  parentId: string | null;
}

const PAGE = 100;
const enc = new TextEncoder();

const time = (s?: string) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isFinite(t) ? t : undefined;
};

const fileObj = (f: MFile): Obj => ({
  id: f.id,
  name: f.name,
  size: f.size ?? 0,
  isDir: false,
  created: time(f.createdAt),
  mime: f.type || mimeFromName(f.name),
  thumb: f.thumbnailUrl || undefined,
  hash: f.md5 ? { md5: f.md5 } : undefined,
});

const folderObj = (f: MFolder): Obj => ({ id: f.id, name: f.name, size: 0, isDir: true, created: time(f.createdAt) });

/** Root folder → null (Misskey's root has no id). */
const folderId = (dir: Obj) => (dir.id ? dir.id : null);

export default defineDriver<Config>({
  manifest: {
    name: "misskey",
    displayName: "Misskey",
    version: "1.0.0",
    sdk: 1,
    description: "Misskey drive of an account on any Misskey instance.",
    openlist: ["Misskey"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "endpoint", label: "Endpoint", type: "url", required: true, default: "https://misskey.io" },
      {
        key: "accessToken",
        label: "Access token",
        type: "password",
        required: true,
        help: "Settings → API → Generate access token, with drive read/write permissions.",
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const endpoint = (c.endpoint ?? "").replace(/\/+$/, "");
    if (!endpoint || !c.accessToken) throw new DriverError("INVALID_CONFIG", "endpoint and access token are required");

    async function check(res: Response): Promise<string> {
      const text = await res.text();
      if (res.ok) return text;
      let msg = text.slice(0, 300) || res.statusText;
      let code = "";
      try {
        const e = JSON.parse(text).error;
        code = e?.code ?? "";
        msg = e?.message ? `${e.code}: ${e.message}` : msg;
      } catch {}
      if (code.startsWith("NO_SUCH_")) throw new DriverError("NOT_FOUND", msg);
      if (code === "CREDENTIAL_REQUIRED" || code === "AUTHENTICATION_FAILED") throw new DriverError("UNAUTHORIZED", msg);
      if (code === "RATE_LIMIT_EXCEEDED") throw new DriverError("RATE_LIMITED", msg);
      throw errorFromStatus(res.status, msg);
    }

    async function request<T = unknown>(path: string, body: Record<string, unknown> = {}): Promise<T> {
      const res = await ctx.fetch(`${endpoint}/api/drive${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${c.accessToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const text = await check(res);
      return (text ? JSON.parse(text) : undefined) as T;
    }

    /** Page through a Misskey list endpoint with `untilId` (newest first). */
    async function all<T extends { id: string }>(path: string, dir: Obj): Promise<T[]> {
      const out: T[] = [];
      let untilId: string | undefined;
      for (;;) {
        const page = await request<T[]>(path, { folderId: folderId(dir), limit: PAGE, untilId });
        out.push(...page);
        if (page.length < PAGE) return out;
        untilId = page[page.length - 1].id;
      }
    }

    async function list(dir: Obj): Promise<Obj[]> {
      const [files, folders] = await Promise.all([all<MFile>("/files", dir), all<MFolder>("/folders", dir)]);
      return [...files.map(fileObj), ...folders.map(folderObj)];
    }

    const show = (file: Obj) => request<MFile>("/files/show", { fileId: file.id });

    async function mkdir(parent: Obj, name: string): Promise<Obj> {
      return folderObj(await request<MFolder>("/folders/create", { parentId: folderId(parent), name }));
    }

    async function copy(src: Obj, dstDir: Obj): Promise<Obj | void> {
      if (src.isDir) {
        const folder = await mkdir(dstDir, src.name);
        for (const o of await list(src)) await copy(o, folder);
        return folder;
      }
      const f = await show(src);
      // Misskey fetches the URL asynchronously; the API returns no file object.
      await request("/files/upload-from-url", { url: f.url, folderId: folderId(dstDir) });
    }

    async function remove(obj: Obj): Promise<void> {
      if (!obj.isDir) {
        await request("/files/delete", { fileId: obj.id });
        return;
      }
      // Misskey refuses to delete non-empty folders.
      for (const o of await list(obj)) await remove(o);
      await request("/folders/delete", { folderId: obj.id });
    }

    /** multipart/form-data body for /files/create; streams the file when its size is known. */
    async function form(dir: Obj, file: FileStream) {
      const boundary = "----cfpan" + crypto.randomUUID().replace(/-/g, "");
      const fields: Record<string, string> = { name: file.name, comment: "", isSensitive: "false", force: "false" };
      const fid = folderId(dir);
      if (fid) fields.folderId = fid;
      const quoted = file.name.replace(/["\r\n\\]/g, (ch) => encodeURIComponent(ch));
      let head = "";
      for (const [k, v] of Object.entries(fields)) head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
      head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quoted}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
      const pre = enc.encode(head);
      const post = enc.encode(`\r\n--${boundary}--\r\n`);
      const contentType = `multipart/form-data; boundary=${boundary}`;
      if (file.size < 0) {
        const data = new Uint8Array(await new Response(file.stream).arrayBuffer());
        const buf = new Uint8Array(pre.length + data.length + post.length);
        buf.set(pre, 0);
        buf.set(data, pre.length);
        buf.set(post, pre.length + data.length);
        return { body: buf.buffer as ArrayBuffer, contentType };
      }
      const fl = new FixedLengthStream(pre.length + file.size + post.length);
      (async () => {
        const w = fl.writable.getWriter();
        try {
          await w.write(pre);
          const r = file.stream.getReader();
          for (;;) {
            const { done, value } = await r.read();
            if (done) break;
            await w.write(value);
          }
          await w.write(post);
          await w.close();
        } catch (e) {
          await w.abort(e).catch(() => {});
        }
      })();
      return { body: fl.readable, contentType };
    }

    const driver: Driver = {
      async root() {
        return { id: "", name: "", size: 0, isDir: true };
      },

      list,

      async link(file) {
        const f = await show(file);
        if (!f.url) throw new DriverError("UPSTREAM", "file has no url");
        return { url: f.url };
      },

      mkdir,

      async move(obj, dstDir) {
        if (obj.isDir) return folderObj(await request<MFolder>("/folders/update", { folderId: obj.id, parentId: folderId(dstDir) }));
        return fileObj(await request<MFile>("/files/update", { fileId: obj.id, folderId: folderId(dstDir) }));
      },

      async rename(obj, newName) {
        if (obj.isDir) return folderObj(await request<MFolder>("/folders/update", { folderId: obj.id, name: newName }));
        return fileObj(await request<MFile>("/files/update", { fileId: obj.id, name: newName }));
      },

      copy,
      remove,

      async put(dir, file) {
        const { body, contentType } = await form(dir, file);
        const res = await ctx.fetch(`${endpoint}/api/drive/files/create`, {
          method: "POST",
          headers: { authorization: `Bearer ${c.accessToken}`, "content-type": contentType },
          body,
        });
        return fileObj(JSON.parse(await check(res)) as MFile);
      },
    };
    return driver;
  },
});
