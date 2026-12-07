/**
 * Azure Blob Storage driver (Blob service REST API, Shared Key auth).
 *
 * Like OpenList, directories are blob-name prefixes; `mkdir` writes an empty `<dir>/` marker
 * blob with `hdi_isfolder=true` metadata. Downloads are redirected to short-lived service SAS URLs.
 * Large uploads use Put Block + Put Block List.
 */
import {
  DriverError,
  defineDriver,
  errorFromStatus,
  fileBody,
  fromBase64,
  hmac,
  mimeFromName,
  sizedBody,
  toBase64,
  toHex,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";
import { tag, tags, unescapeXml } from "./xml";

interface Config {
  rootPath: string;
  endpoint: string;
  accessKey: string;
  containerName: string;
  signUrlExpire: number;
}

const API_VERSION = "2023-11-03";
const SAS_VERSION = "2022-11-02";
const MAX_BATCH = 128;
const PART_SIZE = 16 * 1024 * 1024;

interface BlobItem {
  name: string;
  size: number;
  modified?: number;
  created?: number;
  contentType: string;
  md5: string;
  isFolderMeta: boolean;
}

export default defineDriver<Config>({
  manifest: {
    name: "azure-blob",
    displayName: "Azure Blob Storage",
    version: "1.0.0",
    sdk: 1,
    description: "Microsoft Azure Blob Storage container (Shared Key auth, SAS download links).",
    openlist: ["Azure Blob Storage"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootPath", label: "Root path", type: "string", default: "/", help: "Folder inside the container used as the mount root." },
      {
        key: "endpoint",
        label: "Endpoint",
        type: "string",
        required: true,
        default: "https://<accountname>.blob.core.windows.net/",
        help: "e.g. https://accountname.blob.core.windows.net/. The full endpoint URL for Azure Storage, including the unique storage account name (3 ~ 24 numbers and lowercase letters only).",
      },
      {
        key: "accessKey",
        label: "Access key",
        type: "password",
        required: true,
        help: "The access key for Azure Storage, used for authentication. [Docs](https://learn.microsoft.com/azure/storage/common/storage-account-keys-manage)",
      },
      {
        key: "containerName",
        label: "Container name",
        type: "string",
        required: true,
        help: "The name of the container in Azure Storage (created in the Azure portal). [Docs](https://learn.microsoft.com/azure/storage/blobs/blob-containers-portal)",
      },
      { key: "signUrlExpire", label: "SAS URL expiry (hours)", type: "number", default: 4, help: "The expiration time for SAS URLs, in hours." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const account = extractAccountName(c.endpoint ?? "");
    if (!/^[a-z0-9]+$/.test(account)) {
      throw new DriverError("INVALID_CONFIG", "invalid storage account name: must be chars of lowercase letters or numbers only");
    }
    const container = (c.containerName ?? "").replace(/^[/ \\]+|[/ \\]+$/g, "");
    if (!container) throw new DriverError("INVALID_CONFIG", "container name cannot be empty");
    if (!c.accessKey) throw new DriverError("INVALID_CONFIG", "access key is required");
    let endpoint = c.endpoint.trim();
    if (endpoint === account) endpoint = `https://${account}.blob.core.windows.net/`;
    const ep = new URL(endpoint);
    const origin = ep.origin;
    /** Path prefix of the endpoint (non-empty for emulators like Azurite: `/devstoreaccount1`). */
    const epPath = ep.pathname.replace(/\/+$/, "");
    const keyBytes = fromBase64(c.accessKey.trim());
    const base = (c.rootPath ?? "").replace(/^\/+|\/+$/g, "");
    const expireHours = Number(c.signUrlExpire) || 4;

    /** Mount path → blob name (no leading slash). */
    const blobName = (path: string) => [base, path.replace(/^\/+|\/+$/g, "")].filter(Boolean).join("/");
    const dirPrefix = (path: string) => {
      const k = blobName(path);
      return k ? k + "/" : "";
    };
    const p = (o: Obj) => o.path ?? "/";
    const containerPath = `${epPath}/${container}`;
    const blobPath = (name: string) => `${containerPath}/${encodeBlob(name)}`;

    async function sign(s: string) {
      return toBase64(await hmac("SHA-256", keyBytes, s));
    }

    /** Signed Shared Key headers for a request. `path` is the escaped URL path. */
    async function authHeaders(
      method: string,
      path: string,
      query: Record<string, string>,
      headers: Record<string, string>,
      contentLength: number,
    ): Promise<Record<string, string>> {
      const h: Record<string, string> = {};
      for (const [k, v] of Object.entries(headers)) h[k.toLowerCase()] = v;
      h["x-ms-date"] = new Date().toUTCString();
      h["x-ms-version"] = API_VERSION;
      const msHeaders = Object.keys(h)
        .filter((k) => k.startsWith("x-ms-"))
        .sort()
        .map((k) => `${k}:${h[k].trim()}\n`)
        .join("");
      let resource = `/${account}${path || "/"}`;
      for (const k of Object.keys(query).map((x) => x.toLowerCase()).sort()) resource += `\n${k}:${query[k]}`;
      const toSign = [
        method,
        h["content-encoding"] ?? "",
        h["content-language"] ?? "",
        contentLength > 0 ? String(contentLength) : "",
        h["content-md5"] ?? "",
        h["content-type"] ?? "",
        "", // Date (x-ms-date is used instead)
        h["if-modified-since"] ?? "",
        h["if-match"] ?? "",
        h["if-none-match"] ?? "",
        h["if-unmodified-since"] ?? "",
        h["range"] ?? "",
      ].join("\n") + "\n" + msHeaders + resource;
      h["authorization"] = `SharedKey ${account}:${await sign(toSign)}`;
      return h;
    }

    async function request(
      method: string,
      path: string,
      opts: { query?: Record<string, string>; headers?: Record<string, string>; body?: BodyInit; length?: number; allow?: number[] } = {},
    ): Promise<Response> {
      const query = opts.query ?? {};
      const qs = Object.entries(query)
        .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
        .join("&");
      const headers = await authHeaders(method, path, query, opts.headers ?? {}, opts.length ?? 0);
      const res = await ctx.fetch(`${origin}${path}${qs ? "?" + qs : ""}`, { method, headers, body: opts.body });
      if (!res.ok && !opts.allow?.includes(res.status)) {
        const text = method === "HEAD" ? "" : await res.text();
        const code = tag(text, "Code");
        const msg = tag(text, "Message").split("\n")[0] || code || res.statusText;
        if (code === "ContainerAlreadyExists" || code === "BlobAlreadyExists") throw new DriverError("ALREADY_EXISTS", msg);
        if (code === "AuthenticationFailed") throw new DriverError("UNAUTHORIZED", msg);
        throw errorFromStatus(res.status, msg);
      }
      return res;
    }

    /** Service SAS (read permission) for a blob, as produced by the Go SDK's `GetSASURL`. */
    async function sasUrl(name: string, hours: number) {
      const fmt = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");
      const st = fmt(new Date(Date.now() - 10_000));
      const se = fmt(new Date(Date.now() + hours * 3600_000));
      const toSign = [
        "r", // sp
        st,
        se,
        `/blob/${account}/${container}/${name}`,
        "", // si
        "", // sip
        "", // spr
        SAS_VERSION,
        "b", // sr
        "", // snapshot time
        "", // encryption scope
        "", // rscc
        "", // rscd
        "", // rsce
        "", // rscl
        "", // rsct
      ].join("\n");
      const sig = await sign(toSign);
      const qs = new URLSearchParams({ sv: SAS_VERSION, st, se, sr: "b", sp: "r", sig });
      return `${origin}${blobPath(name)}?${qs}`;
    }

    function parseBlobs(xml: string): { blobs: BlobItem[]; prefixes: string[]; next: string } {
      const blobs = tags(xml, "Blob").map((b): BlobItem => {
        const props = tag(b, "Properties");
        const meta = tag(b, "Metadata");
        return {
          name: readName(b),
          size: Number(tag(props, "Content-Length") || 0),
          modified: Date.parse(tag(props, "Last-Modified")) || undefined,
          created: Date.parse(tag(props, "Creation-Time")) || undefined,
          contentType: unescapeXml(tag(props, "Content-Type")),
          md5: tag(props, "Content-MD5"),
          isFolderMeta:
            tag(meta, "hdi_isfolder") === "true" ||
            tag(meta, "is_directory").toLowerCase() === "true" ||
            (Number(tag(props, "Content-Length") || 0) === 0 &&
              ["application/directory", "directory"].includes(tag(props, "Content-Type").toLowerCase())),
        };
      });
      const prefixes = tags(xml, "BlobPrefix").map(readName);
      return { blobs, prefixes, next: unescapeXml(tag(xml, "NextMarker")) };
    }

    async function listPage(prefix: string, delimiter: boolean, marker: string, max?: number) {
      const query: Record<string, string> = { comp: "list", restype: "container", prefix };
      if (delimiter) query.delimiter = "/";
      else query.include = "metadata";
      if (marker) query.marker = marker;
      if (max) query.maxresults = String(max);
      const xml = await (await request("GET", containerPath, { query })).text();
      return parseBlobs(xml);
    }

    /** All blobs below `prefix` (flat, with metadata). */
    async function flatten(prefix: string): Promise<BlobItem[]> {
      const out: BlobItem[] = [];
      let marker = "";
      do {
        const r = await listPage(prefix, false, marker);
        out.push(...r.blobs);
        marker = r.next;
      } while (marker);
      return out;
    }

    const isDirectory = (b: BlobItem) => b.name.endsWith("/") || b.isFolderMeta;

    async function mkDirMarker(name: string) {
      const marker = name.endsWith("/") ? name : name + "/";
      await request("PUT", blobPath(marker), {
        headers: { "x-ms-blob-type": "BlockBlob", "x-ms-meta-hdi_isfolder": "true" },
        body: new Uint8Array(0),
      });
    }

    async function copyFile(src: string, dst: string) {
      await request("PUT", blobPath(dst), {
        headers: { "x-ms-copy-source": await sasUrl(src, expireHours) },
        body: new Uint8Array(0),
      });
    }

    async function deleteBlob(name: string, ignoreMissing: boolean) {
      await request("DELETE", blobPath(name), { allow: ignoreMissing ? [404] : [] });
    }

    /** Blob Batch delete (≤128 sub-requests per batch). Missing blobs are ignored. */
    async function batchDelete(names: string[]) {
      for (let i = 0; i < names.length; i += MAX_BATCH) {
        const batch = names.slice(i, i + MAX_BATCH);
        if (batch.length === 1) {
          await deleteBlob(batch[0], true);
          continue;
        }
        const boundary = `batch_${crypto.randomUUID()}`;
        const parts: string[] = [];
        for (let j = 0; j < batch.length; j++) {
          const path = blobPath(batch[j]);
          const h = await authHeaders("DELETE", path, {}, {}, 0);
          const lines = [
            `--${boundary}`,
            "Content-Type: application/http",
            "Content-Transfer-Encoding: binary",
            `Content-ID: ${j}`,
            "",
            `DELETE ${path} HTTP/1.1`,
            ...Object.entries(h).map(([k, v]) => `${k}: ${v}`),
            "Content-Length: 0",
            "",
          ];
          parts.push(lines.join("\r\n") + "\r\n");
        }
        const body = new TextEncoder().encode(parts.join("") + `--${boundary}--\r\n`);
        const res = await request("POST", containerPath, {
          query: { restype: "container", comp: "batch" },
          headers: { "content-type": `multipart/mixed; boundary=${boundary}` },
          body,
          length: body.byteLength,
        });
        const text = await res.text();
        for (const m of text.matchAll(/HTTP\/1\.1 (\d{3})[^\r\n]*/g)) {
          const status = Number(m[1]);
          if (status >= 300 && status !== 404) throw errorFromStatus(status, `batch delete failed: ${m[0]}`);
        }
      }
    }

    async function deleteFolder(path: string) {
      const prefix = dirPrefix(path);
      const blobs = await flatten(prefix);
      const files = blobs.filter((b) => !isDirectory(b)).map((b) => b.name);
      if (files.length) await batchDelete(files);
      // Directory markers deepest first (hierarchical namespaces refuse to delete non-empty dirs).
      const byDepth = new Map<number, string[]>();
      for (const b of blobs) {
        if (!isDirectory(b)) continue;
        const depth = b.name.replace(/\/$/, "").split("/").length;
        byDepth.set(depth, [...(byDepth.get(depth) ?? []), b.name]);
      }
      for (const depth of [...byDepth.keys()].sort((a, b) => b - a)) await batchDelete(byDepth.get(depth)!);
      // Finally the directory's own marker, in either form.
      const own = prefix.replace(/\/$/, "");
      const res = await request("DELETE", blobPath(own), { allow: [404] });
      if (res.status === 404) await deleteBlob(prefix, true);
    }

    /** Copy a file or directory tree; optionally delete the source afterwards (move/rename). */
    async function copyTree(obj: Obj, dstPath: string, deleteSource: boolean) {
      if (!obj.isDir) {
        await copyFile(blobName(p(obj)), blobName(dstPath));
        if (deleteSource) await deleteBlob(blobName(p(obj)), true);
        return;
      }
      const src = dirPrefix(p(obj));
      const dst = dirPrefix(dstPath);
      const blobs = await flatten(src);
      for (const b of blobs) {
        if (b.name === src) continue;
        const target = dst + b.name.slice(src.length);
        if (isDirectory(b)) await mkDirMarker(target);
        else await copyFile(b.name, target);
      }
      if (!blobs.length || blobs.every((b) => b.name === src)) await mkDirMarker(dst);
      if (deleteSource) await deleteFolder(p(obj));
    }

    const toObj = (b: BlobItem, name: string): Obj => ({
      name,
      size: b.size,
      isDir: false,
      modified: b.modified,
      created: b.created,
      mime: b.contentType || mimeFromName(name),
      hash: b.md5 ? { md5: toHex(fromBase64(b.md5)) } : undefined,
    });

    const driver: Driver = {
      async init() {
        // Create the container if it does not exist yet.
        const res = await request("PUT", containerPath, { query: { restype: "container" }, body: new Uint8Array(0), allow: [409] });
        await res.body?.cancel();
      },

      async list(dir) {
        const prefix = dirPrefix(p(dir));
        const out: Obj[] = [];
        let marker = "";
        do {
          const r = await listPage(prefix, true, marker);
          for (const d of r.prefixes) out.push({ name: d.slice(prefix.length).replace(/\/$/, ""), size: 0, isDir: true });
          for (const b of r.blobs) {
            if (b.name.endsWith("/")) continue;
            out.push(toObj(b, b.name.slice(prefix.length)));
          }
          marker = r.next;
        } while (marker);
        return out.filter((o) => o.name);
      },

      async get(path) {
        if (path === "/") return { name: "", size: 0, isDir: true };
        const name = path.slice(path.lastIndexOf("/") + 1);
        const res = await request("HEAD", blobPath(blobName(path)), { allow: [404] });
        if (res.ok && res.headers.get("x-ms-meta-hdi_isfolder") !== "true") {
          const md5 = res.headers.get("content-md5");
          return {
            name,
            size: Number(res.headers.get("content-length") ?? 0),
            isDir: false,
            modified: Date.parse(res.headers.get("last-modified") ?? "") || undefined,
            created: Date.parse(res.headers.get("x-ms-creation-time") ?? "") || undefined,
            mime: res.headers.get("content-type") || mimeFromName(name),
            hash: md5 ? { md5: toHex(fromBase64(md5)) } : undefined,
          };
        }
        if (res.ok) return { name, size: 0, isDir: true };
        const r = await listPage(dirPrefix(path), false, "", 1);
        return r.blobs.length ? { name, size: 0, isDir: true } : null;
      },

      async link(file) {
        return { url: await sasUrl(blobName(p(file)), expireHours), expiresAt: Date.now() + expireHours * 3600_000 };
      },

      async mkdir(parent, name) {
        await mkDirMarker(blobName(joinRel(p(parent), name)));
      },

      async rename(obj, newName) {
        const parent = p(obj).slice(0, p(obj).lastIndexOf("/"));
        await copyTree(obj, joinRel(parent, newName), true);
      },

      async move(obj, dst) {
        await copyTree(obj, joinRel(p(dst), obj.name), true);
      },

      async copy(obj, dst) {
        await copyTree(obj, joinRel(p(dst), obj.name), false);
      },

      async remove(obj) {
        if (obj.isDir) await deleteFolder(p(obj));
        else await deleteBlob(blobName(p(obj)), false);
      },

      async put(dir, file) {
        const { body, size } = await fileBody(file);
        await request("PUT", blobPath(blobName(joinRel(p(dir), file.name))), {
          headers: {
            "x-ms-blob-type": "BlockBlob",
            "x-ms-blob-content-type": file.mime || mimeFromName(file.name) || "application/octet-stream",
          },
          body,
          length: size,
        });
      },

      // Put Block / Put Block List. Uncommitted blocks are garbage-collected by Azure after 7 days,
      // so there is nothing to abort. uploadId carries the content type for Put Block List.
      multipart: {
        async init(_dir, name, _size, mime) {
          return { uploadId: mime || mimeFromName(name), partSize: PART_SIZE };
        },
        async part(dir, name, _uploadId, partNumber, body, size) {
          const blockid = blockId(partNumber);
          const sized = await sizedBody(body, size);
          await request("PUT", blobPath(blobName(joinRel(p(dir), name))), {
            query: { comp: "block", blockid },
            body: sized.body,
            length: sized.size,
          });
          return { etag: blockid };
        },
        async complete(dir, name, uploadId, parts) {
          const xml = `<?xml version="1.0" encoding="utf-8"?><BlockList>${[...parts]
            .sort((a, b) => a.partNumber - b.partNumber)
            .map((x) => `<Latest>${x.etag}</Latest>`)
            .join("")}</BlockList>`;
          const body = new TextEncoder().encode(xml);
          await request("PUT", blobPath(blobName(joinRel(p(dir), name))), {
            query: { comp: "blocklist" },
            headers: { "content-type": "application/xml", "x-ms-blob-content-type": uploadId || "application/octet-stream" },
            body,
            length: body.byteLength,
          });
        },
      },
    };
    return driver;
  },
});

function extractAccountName(endpoint: string) {
  return endpoint.replace(/^https?:\/\//, "").split(".")[0].toLowerCase();
}

function joinRel(dir: string, name: string) {
  return (dir === "/" ? "" : dir) + "/" + name;
}

/** Percent-encode each segment of a blob name. */
function encodeBlob(name: string) {
  return name
    .split("/")
    .map((s) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase()))
    .join("/");
}

/** `<Name>` of a list entry; handles `Encoded="true"` names (percent-encoded). */
function readName(xml: string) {
  const m = /<Name(\s+Encoded="true")?>([\s\S]*?)<\/Name>/.exec(xml);
  if (!m) return "";
  const v = unescapeXml(m[2]);
  return m[1] ? decodeURIComponent(v) : v;
}

/** Fixed-length base64 block id (all ids of a blob must have the same length). */
function blockId(partNumber: number) {
  return btoa(`block-${String(partNumber).padStart(6, "0")}`);
}
