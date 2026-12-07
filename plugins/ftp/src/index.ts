/**
 * FTP driver over Cloudflare's outbound TCP sockets (`cloudflare:sockets`).
 * Path based. Every call opens its own control connection (Workers cannot share sockets
 * between requests). Downloads are streamed through the Worker with REST-based Range support.
 */
import { DriverError, defineDriver, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";
import { charset } from "./charset";
import { FtpConn, ftpError, type Entry, type TlsMode } from "./client";

interface Config {
  address: string;
  encoding: string;
  username: string;
  password: string;
  tls: TlsMode;
  cwdList: boolean;
  rootFolderPath: string;
}

export default defineDriver<Config>({
  manifest: {
    name: "ftp",
    displayName: "FTP",
    version: "1.0.0",
    sdk: 1,
    description:
      "FTP / FTPS server via Cloudflare TCP sockets. The server must be reachable from the public Internet: Workers cannot connect to private or LAN IP addresses.",
    openlist: ["FTP"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "address",
        label: "Address",
        type: "string",
        required: true,
        placeholder: "ftp.example.com:21",
        help: "host[:port]. Must be a public host — Cloudflare Workers cannot reach private/LAN IPs (10.x, 192.168.x, 127.x…). Passive mode only; the PASV address is ignored and the control host is reused.",
      },
      { key: "encoding", label: "Encoding", type: "string", required: true, default: "UTF-8", help: "Filename charset of the server, e.g. UTF-8, GBK, Big5, Shift_JIS." },
      { key: "username", label: "Username", type: "string", required: true },
      { key: "password", label: "Password", type: "password", required: true },
      {
        key: "tls",
        label: "TLS",
        type: "select",
        default: "off",
        options: [
          { label: "None (plain FTP)", value: "off" },
          { label: "Explicit (AUTH TLS)", value: "explicit" },
          { label: "Implicit (FTPS, usually port 990)", value: "implicit" },
        ],
        help: "With TLS, data connections use PROT P. Servers that require TLS session reuse on data connections (e.g. vsftpd require_ssl_reuse=YES) are not supported.",
      },
      { key: "cwdList", label: "CWD before list", type: "boolean", default: false, help: "enter directory before listing" },
      { key: "rootFolderPath", label: "Root folder path", type: "string", default: "/" },
    ],
  },

  create(ctx) {
    const cs = charset(ctx.config.encoding ?? "");
    const addr = (ctx.config.address ?? "").trim().replace(/^ftps?:\/\//i, "").replace(/\/.*$/, "");
    const m = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(addr);
    if (!m) throw new DriverError("INVALID_CONFIG", "invalid address");
    const tls: TlsMode = ctx.config.tls === "explicit" || ctx.config.tls === "implicit" ? ctx.config.tls : "off";
    const opts = {
      host: m[1].replace(/^\[|\]$/g, ""),
      port: m[2] ? Number(m[2]) : tls === "implicit" ? 990 : 21,
      username: ctx.config.username,
      password: ctx.config.password,
      tls,
      cs,
    };
    const root = "/" + (ctx.config.rootFolderPath ?? "/").replace(/^\/+|\/+$/g, "");

    /** Mount-relative path → server path. */
    const full = (p: string) => (root === "/" ? p : p === "/" ? root : root + p);
    const pathOf = (o: Obj) => full(o.path ?? "/");
    const join = (dir: string, name: string) => (dir === "/" ? "" : dir) + "/" + name;
    const parentOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";

    async function withConn<T>(fn: (c: FtpConn) => Promise<T>): Promise<T> {
      const c = await FtpConn.open(opts);
      try {
        return await fn(c);
      } finally {
        c.close();
      }
    }

    const toObj = (e: Entry): Obj => ({
      name: e.name,
      size: e.isDir ? 0 : e.size,
      isDir: e.isDir,
      modified: e.modified,
      mime: e.isDir ? undefined : mimeFromName(e.name),
    });

    async function listOn(c: FtpConn, dir: string): Promise<Entry[]> {
      if (!ctx.config.cwdList) return c.list(dir);
      await c.ok("CWD", dir, [250, 200]);
      return c.list();
    }

    async function removeTree(c: FtpConn, dir: string) {
      for (const e of await listOn(c, dir)) {
        const p = join(dir, e.name);
        if (e.isDir) await removeTree(c, p);
        else await c.ok("DELE", p, [250, 200]);
      }
      await c.ok("RMD", dir, [250, 200]);
    }

    async function renameOn(c: FtpConn, from: string, to: string) {
      const r = await c.cmd("RNFR", from);
      if (r.code !== 350) throw ftpError(r, "RNFR");
      await c.ok("RNTO", to, [250, 200]);
    }

    const driver: Driver = {
      async init() {
        await withConn(async () => {});
      },

      async list(dir) {
        return withConn(async (c) => (await listOn(c, pathOf(dir))).map(toObj));
      },

      async get(path) {
        if (path === "/") return { name: "", size: 0, isDir: true };
        const p = full(path);
        const name = path.slice(path.lastIndexOf("/") + 1);
        return withConn(async (c) => {
          const st = await c.stat(p);
          if (st === null) return null;
          if (st) return { ...toObj(st), name };
          let entries: Entry[];
          try {
            entries = await listOn(c, parentOf(p));
          } catch (e) {
            if (e instanceof DriverError && e.code === "NOT_FOUND") return null;
            throw e;
          }
          const hit = entries.find((e) => e.name === name);
          return hit ? toObj(hit) : null;
        });
      },

      async link(file, args) {
        const total = file.size;
        const offset = Math.min(args.range?.offset ?? 0, total);
        const length = args.range?.length !== undefined ? Math.min(args.range.length, total - offset) : total - offset;
        const c = await FtpConn.open(opts);
        let data: Socket;
        try {
          data = await c.transfer("RETR", pathOf(file), offset || undefined);
        } catch (e) {
          c.close();
          throw e;
        }
        const reader = data.readable.getReader() as ReadableStreamDefaultReader<Uint8Array>;
        let left = length;
        const done = () => {
          reader.releaseLock();
          data.close().catch(() => {});
          c.close();
        };
        const body = new ReadableStream<Uint8Array>({
          async pull(ctrl) {
            if (left <= 0) {
              ctrl.close();
              done();
              return;
            }
            const { done: eof, value } = await reader.read();
            if (eof) {
              if (left > 0) ctrl.error(new DriverError("UPSTREAM", "FTP transfer ended early"));
              else ctrl.close();
              done();
              return;
            }
            const chunk = value.length > left ? value.subarray(0, left) : value;
            left -= chunk.length;
            ctrl.enqueue(chunk);
          },
          cancel() {
            done();
          },
        });
        return {
          body,
          size: length,
          contentType: mimeFromName(file.name),
          range: args.range ? { offset, length, total } : undefined,
        };
      },

      async mkdir(parent, name) {
        await withConn((c) => c.ok("MKD", join(pathOf(parent), name), [257, 250]));
      },

      async rename(obj, newName) {
        const p = pathOf(obj);
        await withConn((c) => renameOn(c, p, join(parentOf(p), newName)));
      },

      async move(obj, dstDir) {
        await withConn((c) => renameOn(c, pathOf(obj), join(pathOf(dstDir), obj.name)));
      },

      async remove(obj) {
        await withConn((c) => (obj.isDir ? removeTree(c, pathOf(obj)) : c.ok("DELE", pathOf(obj), [250, 200])));
      },

      async put(dir, file) {
        await withConn(async (c) => {
          const data = await c.transfer("STOR", join(pathOf(dir), file.name));
          try {
            await file.stream.pipeTo(data.writable);
          } finally {
            data.close().catch(() => {});
          }
          await c.finish("STOR");
        });
      },
    };
    return driver;
  },
});
