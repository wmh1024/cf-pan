/**
 * Chunk: store files split into fixed-size parts on another cf-pan path
 * (port of OpenList's Chunk driver, same on-disk layout).
 *
 * A chunked file `name` is a folder `<chunkPrefix>name` holding parts `0<ext>`, `1<ext>`, …
 * and optional `hash_<algo>_<hex><ext>` marker files. Downloads concatenate the parts
 * (with Range support); uploads split the stream into parts.
 */
import {
  DriverError,
  basename,
  defineDriver,
  dirname,
  hashThrough,
  joinPath,
  normalizePath,
  toHex,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";
import { openRange } from "./range";

interface Config {
  remotePath: string;
  partSize: number;
  chunkLargeFileOnly: boolean;
  chunkPrefix: string;
  customExt: string;
  storeHash: boolean;
  numListWorkers: number;
  showHidden: boolean;
}

const HASH_NAMES = new Set(["md5", "sha1", "sha256"]);
const MAX_MULTIPART_PART = 90 * 1024 * 1024;

interface Parts {
  sizes: number[];
  total: number;
  first?: Obj;
  hash: Record<string, string>;
}

/** Run `fn` over `items` with at most `n` in flight, keeping order. */
async function mapLimit<T, R>(items: T[], n: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
  return out;
}

/** Reads exact byte counts from a stream. */
class ByteReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private pending: Uint8Array = new Uint8Array(0);
  private done = false;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  /** Up to `size` bytes without copying when possible; empty at end of stream. */
  async read(size: number): Promise<Uint8Array> {
    while (!this.pending.length && !this.done) {
      const r = await this.reader.read();
      if (r.done) this.done = true;
      else this.pending = r.value;
    }
    const out = this.pending.subarray(0, size);
    this.pending = this.pending.subarray(out.length);
    return out;
  }

  /** Exactly `size` bytes (fewer only at end of stream), buffered. */
  async readFull(size: number): Promise<Uint8Array<ArrayBuffer>> {
    const buf = new Uint8Array(size);
    let len = 0;
    while (len < size) {
      const b = await this.read(size - len);
      if (!b.length) break;
      buf.set(b, len);
      len += b.length;
    }
    return buf.subarray(0, len);
  }

  /** A stream of exactly the next `size` bytes. */
  take(size: number): ReadableStream<Uint8Array> {
    let left = size;
    return new ReadableStream<Uint8Array>({
      pull: async (ctrl) => {
        if (left === 0) return ctrl.close();
        const b = await this.read(left);
        if (!b.length) return ctrl.error(new DriverError("UPSTREAM", "upload stream ended early"));
        left -= b.length;
        ctrl.enqueue(b.slice());
      },
    });
  }
}

export default defineDriver<Config>({
  manifest: {
    name: "chunk",
    displayName: "Chunk",
    version: "1.0.0",
    sdk: 1,
    description: "Split files into fixed-size parts stored on another cf-pan path.",
    openlist: ["Chunk"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "remotePath", label: "Remote path", type: "string", required: true, placeholder: "/r2/chunks", help: "Absolute cf-pan path where the parts are stored (on another mount, not inside this one)." },
      { key: "partSize", label: "Part size", type: "number", required: true, placeholder: "20971520", help: "bytes. Keep it ≤ 94371840 (90 MiB) so browsers can upload large files in parts." },
      { key: "chunkLargeFileOnly", label: "Chunk large file only", type: "boolean", default: false, help: "chunk only if file size > part_size" },
      { key: "chunkPrefix", label: "Chunk prefix", type: "string", default: "[openlist_chunk]", help: "the prefix of chunk folder" },
      { key: "customExt", label: "Custom ext", type: "string", default: "", help: "Extension appended to every part file name, e.g. `.bin`." },
      { key: "storeHash", label: "Store hash", type: "boolean", default: true, help: "Store the file MD5 as a `hash_md5_…` marker next to the parts (single-request uploads only)." },
      { key: "numListWorkers", label: "List workers", type: "number", required: true, default: 5, help: "How many chunk folders are read in parallel when listing." },
      { key: "showHidden", label: "Show hidden", type: "boolean", default: true, help: "show hidden directories and files" },
    ],
  },

  create(ctx) {
    const fs = ctx.fs;
    if (!fs) throw new DriverError("INVALID_CONFIG", "chunk needs access to other mounts and cannot run as a remote plugin");
    const cfg = ctx.config;
    if (!cfg.remotePath) throw new DriverError("INVALID_CONFIG", "remote path is required");
    const remoteRoot = normalizePath(cfg.remotePath);
    const own = normalizePath(ctx.mount.path);
    if (own === "/" || remoteRoot === own || remoteRoot.startsWith(own + "/")) {
      throw new DriverError("INVALID_CONFIG", "remote path must not be inside this mount");
    }
    const partSize = Number(cfg.partSize);
    if (!Number.isSafeInteger(partSize) || partSize <= 0) throw new DriverError("INVALID_CONFIG", "part size must be positive");
    const prefix = cfg.chunkPrefix ?? "[openlist_chunk]";
    if (!prefix) throw new DriverError("INVALID_CONFIG", "chunk folder prefix must not be empty");
    const ext = cfg.customExt ?? "";
    const workers = Math.max(1, Number(cfg.numListWorkers) || 5);

    const partName = (i: number) => `${i}${ext}`;
    const trimExt = (s: string) => (ext && s.endsWith(ext) ? s.slice(0, s.length - ext.length) : s);
    const isChunk = (o: Obj) => o.extra?.chunk === true;
    /** Absolute path of the remote object behind a mount object (chunk folder for chunked files). */
    const remoteOf = (o: Obj) => {
      const p = o.path ?? "/";
      return isChunk(o) ? joinPath(remoteRoot, dirname(p), prefix + o.name) : joinPath(remoteRoot, p);
    };

    /** Parse a chunk folder listing; null when parts are missing (OpenList then shows the raw folder). */
    function parseParts(items: Obj[]): Parts | null {
      // Part 0 defaults to -1 so that empty files (a single empty part) are supported.
      const sizes = [-1];
      const hash: Record<string, string> = {};
      let total = 0;
      let first: Obj | undefined;
      for (const o of items) {
        if (o.isDir) continue;
        if (o.name.startsWith("hash_")) {
          const rest = trimExt(o.name.slice(5));
          const i = rest.indexOf("_");
          if (i > 0 && HASH_NAMES.has(rest.slice(0, i))) hash[rest.slice(0, i)] = rest.slice(i + 1);
          continue;
        }
        const s = trimExt(o.name);
        if (!/^[+-]?\d+$/.test(s)) continue;
        const idx = parseInt(s, 10);
        if (idx < 0) continue;
        total += o.size;
        if (idx === 0) first = o;
        while (sizes.length <= idx) sizes.push(0);
        sizes[idx] = o.size;
      }
      if (sizes[0] === -1) return null;
      for (let i = 1; i < sizes.length - 1; i++) if (sizes[i] === 0) return null;
      return { sizes, total, first, hash };
    }

    const chunkObj = (name: string, parts: Parts): Obj => ({
      name,
      size: parts.total,
      isDir: false,
      modified: parts.first?.modified,
      created: parts.first?.created,
      hash: Object.keys(parts.hash).length ? parts.hash : undefined,
      extra: { chunk: true },
    });

    const plainObj = (o: Obj, name = o.name): Obj => ({
      name,
      size: o.isDir ? 0 : o.size,
      isDir: o.isDir,
      modified: o.modified,
      created: o.created,
      hash: o.hash,
      thumb: o.thumb,
      extra: { chunk: false },
    });

    async function removeIfExists(path: string) {
      try {
        await fs!.remove(path);
      } catch (e) {
        if (DriverError.from(e).code !== "NOT_FOUND") throw e;
      }
    }

    /** Make room for a new chunked upload: drop stale parts and a plain file of the same name. */
    async function prepareChunkDir(dir: Obj, name: string): Promise<string> {
      const base = joinPath(remoteRoot, dir.path ?? "/");
      const dst = joinPath(base, prefix + name);
      await removeIfExists(dst);
      await removeIfExists(joinPath(base, name));
      await fs!.mkdir(dst);
      return dst;
    }

    const driver: Driver = {
      async get(path) {
        const remote = joinPath(remoteRoot, path);
        try {
          return plainObj(await fs.stat(remote), basename(path));
        } catch (e) {
          if (DriverError.from(e).code !== "NOT_FOUND") throw e;
        }
        let items: Obj[];
        try {
          items = await fs.list(joinPath(dirname(remote), prefix + basename(path)));
        } catch (e) {
          if (DriverError.from(e).code === "NOT_FOUND") return null;
          throw e;
        }
        const parts = parseParts(items);
        return parts ? chunkObj(basename(path), parts) : null;
      },

      async list(dir) {
        const remoteDir = joinPath(remoteRoot, dir.path ?? "/");
        const items = await fs.list(remoteDir);
        const out = await mapLimit(items, workers, async (o): Promise<Obj | null> => {
          if (o.isDir && o.name.startsWith(prefix)) {
            const parts = parseParts(await fs.list(joinPath(remoteDir, o.name)));
            // Incomplete chunk folders are shown as plain folders.
            return parts ? chunkObj(o.name.slice(prefix.length), parts) : plainObj(o);
          }
          if (!cfg.showHidden && o.name.startsWith(".")) return null;
          return plainObj(o);
        });
        return out.filter((o): o is Obj => o !== null);
      },

      async link(file, args) {
        if (!isChunk(file)) return fs.link(remoteOf(file), args);
        const chunkDir = remoteOf(file);
        const parts = parseParts(await fs.list(chunkDir));
        if (!parts) throw new DriverError("UPSTREAM", "chunk parts are missing");
        const { sizes, total } = parts;
        const offset = Math.min(args.range?.offset ?? 0, total);
        const length = Math.min(args.range?.length ?? total - offset, total - offset);
        const range = args.range ? { offset, length, total } : undefined;

        // Which slice of which part each output segment comes from.
        const plan: { idx: number; start: number; len: number }[] = [];
        let pos = 0;
        for (let idx = 0; idx < sizes.length && pos < offset + length; idx++) {
          const size = sizes[idx];
          const start = Math.max(offset - pos, 0);
          const end = Math.min(offset + length - pos, size);
          if (start < size && end > start) plan.push({ idx, start, len: end - start });
          pos += size;
        }
        const open = (p: (typeof plan)[number]) =>
          openRange(fs, ctx.fetch, joinPath(chunkDir, partName(p.idx)), p.start, p.start === 0 && p.len === sizes[p.idx] ? undefined : p.len);

        // Open the first part now so errors surface before the response starts.
        let i = 0;
        let current: ReadableStreamDefaultReader<Uint8Array> | null = plan.length ? (await open(plan[0])).getReader() : null;
        const body = new ReadableStream<Uint8Array>({
          async pull(ctrl) {
            for (;;) {
              if (!current) return ctrl.close();
              const { done, value } = await current.read();
              if (!done) {
                ctrl.enqueue(value);
                return;
              }
              i++;
              current = i < plan.length ? (await open(plan[i])).getReader() : null;
            }
          },
          cancel(reason) {
            return current?.cancel(reason);
          },
        });
        return { body, size: total, range };
      },

      async mkdir(parent, name) {
        await fs.mkdir(joinPath(remoteRoot, parent.path ?? "/", name));
      },

      async rename(obj, newName) {
        await fs.rename(remoteOf(obj), isChunk(obj) ? prefix + newName : newName);
      },

      async move(obj, dstDir) {
        await fs.move(remoteOf(obj), remoteOf(dstDir));
      },

      async copy(obj, dstDir) {
        await fs.copy(remoteOf(obj), remoteOf(dstDir));
      },

      async remove(obj) {
        await fs.remove(remoteOf(obj));
      },

      async put(dir, file) {
        if (cfg.chunkLargeFileOnly && file.size >= 0 && file.size <= partSize) {
          await removeIfExists(joinPath(remoteRoot, dir.path ?? "/", prefix + file.name));
          await fs.put(joinPath(remoteRoot, dir.path ?? "/", file.name), { size: file.size, mime: file.mime, stream: file.stream });
          return;
        }
        const dst = await prepareChunkDir(dir, file.name);
        let stream = file.stream;
        let md5: Promise<Uint8Array> | undefined;
        if (cfg.storeHash) ({ stream, digest: md5 } = hashThrough("MD5", stream));
        const reader = new ByteReader(stream);
        try {
          if (file.size >= 0) {
            let full = Math.floor(file.size / partSize);
            let tail = file.size % partSize;
            if (tail === 0 && full > 0) {
              full--;
              tail = partSize;
            }
            for (let i = 0; i < full; i++) {
              await fs.put(joinPath(dst, partName(i)), { size: partSize, mime: file.mime, stream: reader.take(partSize) });
            }
            await fs.put(joinPath(dst, partName(full)), { size: tail, mime: file.mime, stream: reader.take(tail) });
          } else {
            // Unknown length: buffer one part at a time.
            for (let i = 0; ; i++) {
              const buf = await reader.readFull(partSize);
              if (buf.length === 0 && i > 0) break;
              const body = new Response(buf).body!;
              await fs.put(joinPath(dst, partName(i)), { size: buf.length, mime: file.mime, stream: body });
              if (buf.length < partSize) break;
            }
          }
          if (md5) {
            const hex = toHex(await md5);
            // One byte of content: some storages reject empty files.
            await fs.put(joinPath(dst, `hash_md5_${hex}${ext}`), { size: 1, stream: new Response(new Uint8Array([0])).body! });
          }
        } catch (e) {
          await removeIfExists(dst).catch(() => {});
          throw e;
        }
      },

      multipart: {
        async init(dir, name, size) {
          if (cfg.chunkLargeFileOnly && size <= partSize) {
            await removeIfExists(joinPath(remoteRoot, dir.path ?? "/", prefix + name));
            return { uploadId: JSON.stringify({ plain: true }), partSize: Math.max(size, 1) };
          }
          if (partSize > MAX_MULTIPART_PART) {
            throw new DriverError("NOT_SUPPORTED", "part uploads need a chunk part size of at most 90 MiB");
          }
          await prepareChunkDir(dir, name);
          return { uploadId: JSON.stringify({ plain: false }), partSize };
        },

        async part(dir, name, uploadId, partNumber, body, size) {
          const { plain } = JSON.parse(uploadId) as { plain: boolean };
          const base = joinPath(remoteRoot, dir.path ?? "/");
          if (plain) {
            if (partNumber !== 1) throw new DriverError("INVALID_CONFIG", "unexpected part number");
            await fs.put(joinPath(base, name), { size, stream: body });
          } else {
            await fs.put(joinPath(base, prefix + name, partName(partNumber - 1)), { size, stream: body });
          }
          return { etag: String(partNumber) };
        },

        async complete(dir, name, uploadId, parts) {
          const { plain } = JSON.parse(uploadId) as { plain: boolean };
          if (!parts.length) {
            // An empty file is a single empty part (or an empty plain file).
            const target = plain ? joinPath(remoteRoot, dir.path ?? "/", name) : joinPath(remoteRoot, dir.path ?? "/", prefix + name, partName(0));
            await fs.put(target, { size: 0, stream: new Response(new Uint8Array(0)).body! });
          }
        },

        async abort(dir, name, uploadId) {
          const { plain } = JSON.parse(uploadId) as { plain: boolean };
          if (!plain) await removeIfExists(joinPath(remoteRoot, dir.path ?? "/", prefix + name));
        },
      },
    };
    return driver;
  },
});
