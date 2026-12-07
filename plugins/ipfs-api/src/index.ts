/**
 * IPFS driver over the Kubo RPC API (`/api/v0/*`). Port of OpenList `drivers/ipfs_api`.
 *
 * Modes:
 * - `ipfs`: browse `/ipfs/<root path>` (root path is a CID path), read-only.
 * - `ipns`: browse `/ipns/<root path>`, read-only.
 * - `mfs`:  browse and write the node's Mutable File System.
 * Downloads are served by the configured HTTP gateway (`/ipfs/<cid>`).
 */
import { DriverError, defineDriver, joinPath, mimeFromName, type Driver, type FileStream, type Obj } from "@cf-pan/sdk";

interface Config {
  rootFolderPath: string;
  mode: "ipfs" | "ipns" | "mfs";
  endpoint: string;
  gateway: string;
}

interface LsLink {
  Name: string;
  Hash: string;
  Size: number;
  Type: number;
}

interface FilesStat {
  Hash: string;
  Size: number;
  Type: string;
}

const enc = new TextEncoder();

export default defineDriver<Config>({
  manifest: {
    name: "ipfs-api",
    displayName: "IPFS API",
    version: "1.0.0",
    sdk: 1,
    description: "IPFS through a Kubo RPC endpoint; read-only for ipfs/ipns paths, read-write in MFS mode.",
    openlist: ["IPFS API"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootFolderPath", label: "Root folder path", type: "string", default: "/", help: "In ipfs/ipns mode: `/<cid or name>[/sub/path]`. In mfs mode: an MFS path." },
      {
        key: "mode",
        label: "Mode",
        type: "select",
        required: true,
        default: "ipfs",
        options: [
          { label: "ipfs", value: "ipfs" },
          { label: "ipns", value: "ipns" },
          { label: "mfs", value: "mfs" },
        ],
        help: "Only `mfs` mode supports writing.",
      },
      {
        key: "endpoint",
        label: "Endpoint",
        type: "url",
        required: true,
        default: "http://127.0.0.1:5001",
        help: "Kubo RPC API address. Must be reachable from Cloudflare (not localhost).",
      },
      { key: "gateway", label: "Gateway", type: "url", required: true, default: "http://127.0.0.1:8080", help: "HTTP gateway used for downloads." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    if (!["ipfs", "ipns", "mfs"].includes(c.mode)) throw new DriverError("INVALID_CONFIG", "mode error");
    const endpoint = (c.endpoint ?? "").replace(/\/+$/, "");
    const gateway = (c.gateway ?? "").replace(/\/+$/, "");
    if (!endpoint || !gateway) throw new DriverError("INVALID_CONFIG", "endpoint and gateway are required");
    const root = joinPath(c.rootFolderPath || "/");
    /** Mount path → path on the node (MFS path, or path below /ipfs, /ipns). */
    const raw = (o: Obj | string) => joinPath(root, typeof o === "string" ? o : (o.path ?? "/"));

    async function rpc<T = unknown>(
      cmd: string,
      args: string[],
      opts: Record<string, string | boolean> = {},
      body?: { stream: ReadableStream<Uint8Array> | ArrayBuffer; contentType: string },
    ): Promise<T> {
      const qs = new URLSearchParams();
      for (const a of args) qs.append("arg", a);
      for (const [k, v] of Object.entries(opts)) qs.set(k, String(v));
      const res = await ctx.fetch(`${endpoint}/api/v0/${cmd}?${qs}`, {
        method: "POST",
        headers: body ? { "content-type": body.contentType } : undefined,
        body: body?.stream,
      });
      const text = await res.text();
      if (!res.ok) {
        let msg = text.slice(0, 300) || res.statusText;
        try {
          msg = JSON.parse(text).Message ?? msg;
        } catch {}
        if (/does not exist|not found|no link named/i.test(msg)) throw new DriverError("NOT_FOUND", msg);
        if (res.status === 401 || res.status === 403) throw new DriverError(res.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN", msg);
        throw new DriverError("UPSTREAM", `${cmd}: ${msg}`);
      }
      if (!text) return undefined as T;
      // `add` may stream several JSON objects; the last one is the result.
      const lines = text.trim().split("\n");
      return JSON.parse(lines[lines.length - 1]) as T;
    }

    const stat = (p: string) => rpc<FilesStat>("files/stat", [p]);

    async function ipfsPath(path: string): Promise<string> {
      if (c.mode === "ipfs") return joinPath("/ipfs", path);
      if (c.mode === "ipns") return joinPath("/ipns", path);
      return joinPath("/ipfs", (await stat(path)).Hash);
    }

    const mfsOnly = () => {
      if (c.mode !== "mfs") throw new DriverError("NOT_SUPPORTED", "only write in mfs mode");
    };
    const rmForce = (p: string) => rpc("files/rm", [p], { force: true }).catch(() => {});

    /** Multipart body equivalent to go-ipfs-api's `Add` (one unnamed file part). */
    async function addBody(file: FileStream) {
      const boundary = "----cfpan" + crypto.randomUUID().replace(/-/g, "");
      const head = enc.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename=""\r\nContent-Type: application/octet-stream\r\n\r\n`,
      );
      const tail = enc.encode(`\r\n--${boundary}--\r\n`);
      const contentType = `multipart/form-data; boundary=${boundary}`;
      if (file.size < 0) {
        const data = new Uint8Array(await new Response(file.stream).arrayBuffer());
        const buf = new Uint8Array(head.length + data.length + tail.length);
        buf.set(head, 0);
        buf.set(data, head.length);
        buf.set(tail, head.length + data.length);
        return { stream: buf.buffer as ArrayBuffer, contentType };
      }
      const fl = new FixedLengthStream(head.length + file.size + tail.length);
      (async () => {
        const w = fl.writable.getWriter();
        try {
          await w.write(head);
          const r = file.stream.getReader();
          for (;;) {
            const { done, value } = await r.read();
            if (done) break;
            await w.write(value);
          }
          await w.write(tail);
          await w.close();
        } catch (e) {
          await w.abort(e).catch(() => {});
        }
      })();
      return { stream: fl.readable, contentType };
    }

    const driver: Driver = {
      async list(dir) {
        const p = dir.id ? joinPath("/ipfs", dir.id) : await ipfsPath(raw(dir));
        const out = await rpc<{ Objects: { Links: LsLink[] | null }[] }>("ls", [p]);
        if (!out?.Objects || out.Objects.length !== 1) throw new DriverError("UPSTREAM", "bad response from server");
        return (out.Objects[0].Links ?? []).map(
          (f): Obj => ({
            id: f.Hash,
            name: f.Name,
            size: f.Size ?? 0,
            isDir: f.Type === 1,
            mime: f.Type === 1 ? undefined : mimeFromName(f.Name),
          }),
        );
      },

      async get(path) {
        const rp = raw(path);
        try {
          const f = await stat(await ipfsPath(rp));
          const isDir = f.Type === "directory";
          const name = path === "/" ? "" : path.slice(path.lastIndexOf("/") + 1);
          return { id: f.Hash, name, size: f.Size ?? 0, isDir, mime: isDir ? undefined : mimeFromName(name) };
        } catch (e) {
          if (e instanceof DriverError && e.code === "NOT_FOUND") return null;
          throw e;
        }
      },

      async link(file) {
        if (!file.id) throw new DriverError("NOT_FOUND", "missing cid");
        return { url: `${gateway}/ipfs/${encodeURIComponent(file.id)}?filename=${encodeURIComponent(file.name)}` };
      },

      async mkdir(parent, name) {
        mfsOnly();
        const p = joinPath(raw(parent), name);
        await rpc("files/mkdir", [p], { parents: true });
        const f = await stat(p);
        return { id: f.Hash, name, size: f.Size ?? 0, isDir: true };
      },

      async move(obj, dstDir) {
        mfsOnly();
        const src = raw(obj);
        await rmForce(joinPath(raw(dstDir), obj.name));
        await rpc("files/mv", [src, raw(dstDir)]);
      },

      async rename(obj, newName) {
        mfsOnly();
        const src = raw(obj);
        const dst = joinPath(src, "..", newName);
        await rmForce(dst);
        await rpc("files/mv", [src, dst]);
      },

      async copy(obj, dstDir) {
        mfsOnly();
        if (!obj.id) throw new DriverError("NOT_FOUND", "missing cid");
        const dst = joinPath(raw(dstDir), obj.name);
        await rmForce(dst);
        await rpc("files/cp", [joinPath("/ipfs", obj.id), dst], { parents: true });
      },

      async remove(obj) {
        mfsOnly();
        await rpc("files/rm", [raw(obj)], { force: true });
      },

      async put(dir, file) {
        mfsOnly();
        const out = await rpc<{ Hash: string }>("add", [], {}, await addBody(file));
        if (!out?.Hash) throw new DriverError("UPSTREAM", "add returned no hash");
        const dst = joinPath(raw(dir), file.name);
        await rmForce(dst);
        await rpc("files/cp", [joinPath("/ipfs", out.Hash), dst], { parents: true });
        return { id: out.Hash, name: file.name, size: file.size, isDir: false, mime: mimeFromName(file.name) };
      },
    };
    return driver;
  },
});
