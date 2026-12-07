/**
 * Cloudflare R2 driver (binding based). This is cf-pan's default storage and the
 * reference implementation of the driver contract — read it first when writing a plugin.
 *
 * R2 has no real directories: a directory is a key prefix. Empty directories are
 * represented by a zero-byte marker object `<dir>/` so they survive listing.
 */
import { DriverError, defineDriver, fileBody, mimeFromName, notFound, sizedBody, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  binding: string;
  prefix: string;
}

export default defineDriver<Config>({
  manifest: {
    name: "r2",
    displayName: "Cloudflare R2",
    version: "1.0.0",
    sdk: 1,
    description: "Store files in an R2 bucket bound to the Worker (default storage).",
    openlist: ["S3"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "binding", label: "R2 binding name", type: "string", required: true, default: "BUCKET", help: "Name of the `r2_buckets` binding in wrangler.jsonc." },
      { key: "prefix", label: "Key prefix", type: "string", default: "", placeholder: "e.g. users/alice", help: "Only show objects under this prefix." },
    ],
  },

  create(ctx) {
    const bucket = ctx.binding<R2Bucket>(ctx.config.binding || "BUCKET");
    if (!bucket) throw new DriverError("INVALID_CONFIG", `R2 binding "${ctx.config.binding}" not found`);
    const base = (ctx.config.prefix ?? "").replace(/^\/+|\/+$/g, "");

    /** Mount-relative path → object key (no leading slash). */
    const key = (path: string) => [base, path.replace(/^\/+/, "")].filter(Boolean).join("/");
    const dirKey = (path: string) => {
      const k = key(path);
      return k ? k + "/" : "";
    };
    const p = (o: Obj) => o.path ?? "/";

    const toObj = (o: R2Object, name: string): Obj => ({
      name,
      size: o.size,
      isDir: false,
      modified: o.uploaded.getTime(),
      mime: o.httpMetadata?.contentType ?? mimeFromName(name),
      hash: o.checksums.md5 ? { md5: hex(o.checksums.md5) } : undefined,
    });

    async function* walk(prefix: string) {
      let cursor: string | undefined;
      do {
        const r = await bucket!.list({ prefix, cursor });
        yield* r.objects;
        cursor = r.truncated ? r.cursor : undefined;
      } while (cursor);
    }

    async function copyTree(src: string, dst: string, deleteSource: boolean) {
      const file = await bucket!.head(key(src));
      if (file) {
        await copyOne(key(src), key(dst));
        if (deleteSource) await bucket!.delete(key(src));
        return;
      }
      const from = dirKey(src);
      const to = dirKey(dst);
      let n = 0;
      for await (const o of walk(from)) {
        await copyOne(o.key, to + o.key.slice(from.length));
        if (deleteSource) await bucket!.delete(o.key);
        n++;
      }
      if (n === 0) throw notFound(src);
    }

    async function copyOne(from: string, to: string) {
      const o = await bucket!.get(from);
      if (!o) throw notFound(from);
      await bucket!.put(to, o.body, { httpMetadata: o.httpMetadata, customMetadata: o.customMetadata });
    }

    const driver: Driver = {
      async list(dir) {
        const prefix = dirKey(p(dir));
        const out: Obj[] = [];
        let cursor: string | undefined;
        do {
          const r = await bucket.list({ prefix, delimiter: "/", cursor, include: ["httpMetadata"] });
          for (const d of r.delimitedPrefixes) {
            if (d === ".cf-pan/") continue; // host-internal scratch space (S3 multipart staging)
            out.push({ name: d.slice(prefix.length, -1), size: 0, isDir: true });
          }
          for (const o of r.objects) {
            const name = o.key.slice(prefix.length);
            if (!name || name.endsWith("/")) continue; // directory marker
            out.push(toObj(o, name));
          }
          cursor = r.truncated ? r.cursor : undefined;
        } while (cursor);
        return out;
      },

      async get(path) {
        if (path === "/") return { name: "", size: 0, isDir: true };
        const name = path.slice(path.lastIndexOf("/") + 1);
        const head = await bucket.head(key(path));
        if (head) return toObj(head, name);
        const r = await bucket.list({ prefix: dirKey(path), limit: 1 });
        return r.objects.length || r.delimitedPrefixes.length ? { name, size: 0, isDir: true } : null;
      },

      async link(file, args) {
        const range = args.range
          ? args.range.length !== undefined
            ? { offset: args.range.offset, length: args.range.length }
            : { offset: args.range.offset }
          : undefined;
        const o = await bucket.get(key(p(file)), range ? { range } : undefined);
        if (!o) throw notFound(p(file));
        const r = o.range as { offset?: number; length?: number } | undefined;
        return {
          body: o.body,
          size: o.size,
          contentType: o.httpMetadata?.contentType ?? mimeFromName(file.name),
          etag: o.httpEtag,
          range: range && r ? { offset: r.offset ?? 0, length: r.length ?? o.size - (r.offset ?? 0), total: o.size } : undefined,
        };
      },

      async mkdir(parent, name) {
        await bucket.put(dirKey(joinRel(p(parent), name)), new Uint8Array(0));
      },

      async rename(obj, newName) {
        const parent = p(obj).slice(0, p(obj).lastIndexOf("/"));
        await copyTree(p(obj), joinRel(parent, newName), true);
      },

      async move(obj, dst) {
        await copyTree(p(obj), joinRel(p(dst), obj.name), true);
      },

      async copy(obj, dst) {
        await copyTree(p(obj), joinRel(p(dst), obj.name), false);
      },

      async remove(obj) {
        if (!obj.isDir) return bucket.delete(key(p(obj)));
        let batch: string[] = [];
        for await (const o of walk(dirKey(p(obj)))) {
          batch.push(o.key);
          if (batch.length === 1000) {
            await bucket.delete(batch);
            batch = [];
          }
        }
        if (batch.length) await bucket.delete(batch);
      },

      async put(dir, file) {
        // R2 needs a known length for streams.
        const { body } = await fileBody(file);
        await bucket.put(key(joinRel(p(dir), file.name)), body, {
          httpMetadata: { contentType: file.mime || mimeFromName(file.name) },
        });
      },

      multipart: {
        async init(dir, name, _size, mime) {
          const u = await bucket.createMultipartUpload(key(joinRel(p(dir), name)), {
            httpMetadata: { contentType: mime || mimeFromName(name) },
          });
          return { uploadId: u.uploadId, partSize: 20 * 1024 * 1024 };
        },
        async part(dir, name, uploadId, partNumber, body, size) {
          const u = bucket.resumeMultipartUpload(key(joinRel(p(dir), name)), uploadId);
          const r = await u.uploadPart(partNumber, (await sizedBody(body, size)).body);
          return { etag: r.etag };
        },
        async complete(dir, name, uploadId, parts) {
          const u = bucket.resumeMultipartUpload(key(joinRel(p(dir), name)), uploadId);
          await u.complete(parts.map((x) => ({ partNumber: x.partNumber, etag: x.etag })));
        },
        async abort(dir, name, uploadId) {
          await bucket.resumeMultipartUpload(key(joinRel(p(dir), name)), uploadId).abort();
        },
      },
    };
    return driver;
  },
});

function joinRel(dir: string, name: string) {
  return (dir === "/" ? "" : dir) + "/" + name;
}

function hex(buf: ArrayBuffer) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
