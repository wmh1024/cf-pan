/**
 * 又拍云 USS (UpYun Storage Service) driver, via the UpYun REST API (`v0.api.upyun.com`).
 *
 * Auth follows go-sdk v3: `Authorization: UPYUN <operator>:base64(HMAC-SHA1(md5(password), METHOD&URI&DATE))`.
 * Downloads are redirected to the bound domain (`endpoint`) with an anti-theft-chain token
 * (`_upt`), exactly as OpenList builds it. Large files use the parallel/resumable
 * multipart API (`X-Upyun-Multi-Stage`).
 */
import { DriverError, defineDriver, errorFromStatus, fileBody, hmac, md5Hex, mimeFromName, sizedBody, toBase64, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootPath: string;
  bucket: string;
  endpoint: string;
  operatorName: string;
  operatorPassword: string;
  antiTheftChainToken: string;
  signUrlExpire: number;
}

const API = "https://v0.api.upyun.com";
/** Iterator value meaning "no more pages" (go-sdk). */
const LIST_EOF = "g2gCZAAEbmV4dGQAA2VvZg";
const PART_SIZE = 20 * 1024 * 1024; // must be a multiple of 1 MiB

interface ListResp {
  files?: { name: string; type: string; length: number; last_modified: number }[];
  iter?: string;
}

export default defineDriver<Config>({
  manifest: {
    name: "uss",
    displayName: "又拍云 USS",
    version: "1.0.0",
    sdk: 1,
    description: "UpYun cloud storage (USS) via the REST API, with anti-theft-chain signed download links.",
    openlist: ["USS"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootPath", label: "Root path", type: "string", default: "/" },
      { key: "bucket", label: "Bucket", type: "string", required: true, help: "Storage service name." },
      { key: "endpoint", label: "Endpoint", type: "string", required: true, help: "Download domain bound to the service, e.g. `https://xxx.test.upcdn.net` (https is assumed without a scheme)." },
      { key: "operatorName", label: "Operator name", type: "string", required: true },
      { key: "operatorPassword", label: "Operator password", type: "password", required: true },
      { key: "antiTheftChainToken", label: "Anti-theft chain token", type: "password", default: "", help: "Token anti-leech key. The operator password is used when empty." },
      { key: "signUrlExpire", label: "Sign URL expire (hours)", type: "number", default: 4 },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    if (!c.bucket || !c.operatorName || !c.operatorPassword) throw new DriverError("INVALID_CONFIG", "bucket, operator name and password are required");
    const root = (c.rootPath ?? "").replace(/^\/+|\/+$/g, "");
    const expireHours = Number(c.signUrlExpire) || 4;
    let pwdMd5: Promise<string> | undefined;

    const p = (o: Obj) => o.path ?? "/";
    /** Mount path → storage key without leading slash (`getKey` in OpenList). */
    const getKey = (path: string, dir: boolean) => {
      const k = [root, path.replace(/^\/+|\/+$/g, "")].filter(Boolean).join("/");
      return dir && k ? k + "/" : k;
    };
    const uri = (key: string) => escapePath(`/${c.bucket}/${key}`);

    async function call(method: string, key: string, headers: Record<string, string> = {}, body?: BodyInit, allow: number[] = []): Promise<Response> {
      const u = uri(key);
      const date = new Date().toUTCString();
      pwdMd5 ??= md5Hex(c.operatorPassword);
      const sig = toBase64(await hmac("SHA-1", await pwdMd5, [method, u, date].join("&")));
      const res = await ctx.fetch(API + u, {
        method,
        headers: { ...headers, Date: date, Authorization: `UPYUN ${c.operatorName}:${sig}` },
        body,
      });
      if (!res.ok && !allow.includes(res.status)) {
        const text = method === "HEAD" ? "" : await res.text();
        let msg = text.slice(0, 300) || res.statusText;
        try {
          const j = JSON.parse(text) as { msg?: string; code?: number };
          if (j.msg) msg = `${j.msg}${j.code ? ` (${j.code})` : ""}`;
        } catch {
          // not JSON
        }
        throw errorFromStatus(res.status, msg);
      }
      return res;
    }

    async function listKey(key: string): Promise<Obj[]> {
      const out: Obj[] = [];
      let iter = "";
      for (;;) {
        const headers: Record<string, string> = { Accept: "application/json", "X-List-Limit": "1000" };
        if (iter) headers["X-List-Iter"] = iter;
        const r = (await (await call("GET", key, headers)).json()) as ListResp;
        for (const f of r.files ?? []) {
          const isDir = f.type === "folder";
          out.push({
            name: f.name,
            size: isDir ? 0 : Number(f.length) || 0,
            isDir,
            modified: f.last_modified ? f.last_modified * 1000 : undefined,
            mime: isDir ? undefined : f.type || mimeFromName(f.name),
          });
        }
        iter = r.iter ?? "";
        if (!r.files?.length || !iter || iter === LIST_EOF) break;
      }
      return out;
    }

    async function removeKey(path: string, isDir: boolean) {
      if (isDir) {
        // UpYun only deletes empty folders.
        for (const child of await listKey(getKey(path, true))) await removeKey(`${path}/${child.name}`, child.isDir);
      }
      await call("DELETE", getKey(path, isDir), {}, undefined, [404]);
    }

    const target = (src: Obj, dstPath: string) => ({
      dest: getKey(dstPath, src.isDir),
      source: uri(getKey(p(src), src.isDir)),
    });

    const empty = () => new Uint8Array(0);

    const driver: Driver = {
      async list(dir) {
        return listKey(getKey(p(dir), true));
      },

      async get(path) {
        if (path === "/") return { name: "", size: 0, isDir: true };
        const res = await call("HEAD", getKey(path, false), {}, undefined, [404]);
        if (res.status === 404) return null;
        const name = path.slice(path.lastIndexOf("/") + 1);
        const isDir = res.headers.get("x-upyun-file-type") === "folder";
        const date = Number(res.headers.get("x-upyun-file-date") ?? 0);
        return {
          name,
          size: isDir ? 0 : Number(res.headers.get("x-upyun-file-size") ?? 0),
          isDir,
          modified: date ? date * 1000 : undefined,
          mime: isDir ? undefined : mimeFromName(name),
        };
      },

      async link(file) {
        const key = getKey(p(file), false);
        let host = c.endpoint.replace(/\/+$/, "");
        if (!host.includes("://")) host = "https://" + host;
        const expireAt = Math.floor(Date.now() / 1000) + expireHours * 3600;
        const upd = encodeURIComponent(file.name).replace(/%20/g, "+");
        const token = c.antiTheftChainToken || c.operatorPassword;
        const upt = (await md5Hex([token, String(expireAt), `/${key}`].join("&"))).slice(12, 20) + expireAt;
        return { url: `${host}${escapePath("/" + key)}?_upd=${upd}&_upt=${upt}`, expiresAt: expireAt * 1000 };
      },

      async mkdir(parent, name) {
        await call("POST", getKey(`${p(parent)}/${name}`, true), { folder: "true", "x-upyun-folder": "true" }, empty());
      },

      async rename(obj, newName) {
        const parent = p(obj).slice(0, p(obj).lastIndexOf("/"));
        const t = target(obj, `${parent}/${newName}`);
        await call("PUT", t.dest, { "X-Upyun-Move-Source": t.source }, empty());
      },

      async move(obj, dst) {
        const t = target(obj, `${p(dst)}/${obj.name}`);
        await call("PUT", t.dest, { "X-Upyun-Move-Source": t.source }, empty());
      },

      async copy(obj, dst) {
        const t = target(obj, `${p(dst)}/${obj.name}`);
        await call("PUT", t.dest, { "X-Upyun-Copy-Source": t.source }, empty());
      },

      async remove(obj) {
        await removeKey(p(obj), obj.isDir);
      },

      async put(dir, file) {
        const { body } = await fileBody(file);
        await call("PUT", getKey(`${p(dir)}/${file.name}`, false), { "Content-Type": file.mime || mimeFromName(file.name) }, body);
      },

      // uploadId = "<uuid>"; part ids are 0-based upstream.
      multipart: {
        async init(dir, name, size, mime) {
          const res = await call(
            "PUT",
            getKey(`${p(dir)}/${name}`, false),
            {
              "X-Upyun-Multi-Stage": "initiate",
              "X-Upyun-Multi-Type": mime || mimeFromName(name),
              "X-Upyun-Multi-Length": String(size),
              "X-Upyun-Multi-Part-Size": String(PART_SIZE),
            },
            empty(),
          );
          const uuid = res.headers.get("x-upyun-multi-uuid");
          if (!uuid) throw new DriverError("UPSTREAM", "no X-Upyun-Multi-Uuid in response");
          return { uploadId: uuid, partSize: PART_SIZE };
        },
        async part(dir, name, uploadId, partNumber, body, size) {
          await call(
            "PUT",
            getKey(`${p(dir)}/${name}`, false),
            { "X-Upyun-Multi-Stage": "upload", "X-Upyun-Multi-Uuid": uploadId, "X-Upyun-Part-Id": String(partNumber - 1) },
            (await sizedBody(body, size)).body,
          );
          return { etag: String(partNumber) };
        },
        async complete(dir, name, uploadId) {
          await call("PUT", getKey(`${p(dir)}/${name}`, false), { "X-Upyun-Multi-Stage": "complete", "X-Upyun-Multi-Uuid": uploadId }, empty());
        },
      },
    };
    return driver;
  },
});

/** Escape a path like Go's `url.URL.EscapedPath` (keeps `/` and `$&+,:;=@`). */
function escapePath(path: string) {
  return path
    .split("/")
    .map((s) =>
      encodeURIComponent(s)
        .replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
        .replace(/%(24|26|2B|2C|3A|3B|3D|40)/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))),
    )
    .join("/");
}
