/**
 * TeraBox driver (web API, cookie auth). Path-based; `rootPath` is prepended to every path.
 *
 * - Every API call carries the web `jsToken`, scraped from the TeraBox home page HTML and cached
 *   in `ctx.state`. It is (re)fetched whenever the API answers errno 4000023 / 450016.
 * - errno -6 with a `Url-Domain-Prefix` header switches to the regional host (e.g. jp.terabox.com);
 *   the chosen prefix is cached in `ctx.state`.
 * - Downloads: the dlink must be fetched with the cookie and the client UA, so links are proxied.
 */
import {
  chunkStream,
  fileBody,
  DriverError,
  defineDriver,
  errorFromStatus,
  md5Hex,
  mimeFromName,
  normalizePath,
  toBase64,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";

interface Config {
  rootPath: string;
  cookie: string;
  downloadApi: "official" | "crack";
  orderBy: "name" | "time" | "size";
  orderDirection: "asc" | "desc";
}

const UA = "terabox;1.37.0.7;PC;PC-Windows;10.0.22631;WindowsTeraBox";
const DEFAULT_BASE = "https://www.terabox.com";
const DEFAULT_PREFIX = "jp";
const MB = 1024 * 1024;
const INITIAL_CHUNK = 4 * MB;
const INITIAL_THRESHOLD = 4 * 1024 * MB;
const PLACEHOLDER_MD5 = ["5910a591dd8fc18c32a8f3df4fdc1761", "a5fc157d78e6ad1c7e114b056c92821e"];

interface TbFile {
  fs_id: number;
  server_mtime: number;
  thumbs?: { url3?: string };
  size: number;
  path: string;
  server_filename: string;
  isdir: number;
}

/** Chunk size used by the TeraBox web client: 4 MiB, doubled for every 4 GiB above 4 GiB. */
function chunkSizeFor(size: number): number {
  let chunk = INITIAL_CHUNK;
  let threshold = INITIAL_THRESHOLD;
  if (size < chunk) return size;
  while (size > threshold) {
    chunk *= 2;
    threshold *= 2;
  }
  return chunk;
}

/** RC4-style signature used by /api/download (`sign(sign3, sign1)` in the web client). */
function sign(s1: string, s2: string): string {
  const a = new Array<number>(256);
  const p = new Array<number>(256);
  const v = s1.length;
  for (let q = 0; q < 256; q++) {
    a[q] = s1.charCodeAt(q % v) & 0xff;
    p[q] = q;
  }
  for (let u = 0, q = 0; q < 256; q++) {
    u = (u + p[q] + a[q]) % 256;
    [p[q], p[u]] = [p[u], p[q]];
  }
  const o = new Uint8Array(s2.length);
  for (let i = 0, u = 0, q = 0; q < s2.length; q++) {
    i = (i + 1) % 256;
    u = (u + p[i]) % 256;
    [p[i], p[u]] = [p[u], p[i]];
    const k = p[(p[i] + p[u]) % 256];
    o[q] = (s2.charCodeAt(q) & 0xff) ^ k;
  }
  return toBase64(o);
}

/** Go's url.QueryEscape with "+" → "%20". */
const encodeURIComponentGo = (s: string) =>
  encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

function getStrBetween(raw: string, start: string, end: string): string {
  const i = raw.indexOf(start);
  if (i < 0) return "";
  const j = raw.indexOf(end, i + start.length);
  return j < 0 ? "" : raw.slice(i + start.length, j);
}

export default defineDriver<Config>({
  manifest: {
    name: "terabox",
    displayName: "TeraBox",
    version: "1.0.0",
    sdk: 1,
    description: "TeraBox through its web API (cookie login).",
    openlist: ["Terabox"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "rootPath", label: "Root folder path", type: "string", default: "/" },
      {
        key: "cookie",
        label: "Cookie",
        type: "password",
        required: true,
        help: "Log in at www.terabox.com in a browser and copy the whole `Cookie` request header (must include `ndus`).",
      },
      {
        key: "downloadApi",
        label: "Download API",
        type: "select",
        default: "official",
        options: ["official", "crack"].map((v) => ({ label: v, value: v })),
      },
      { key: "orderBy", label: "Order by", type: "select", default: "name", options: ["name", "time", "size"].map((v) => ({ label: v, value: v })) },
      { key: "orderDirection", label: "Order direction", type: "select", default: "asc", options: ["asc", "desc"].map((v) => ({ label: v, value: v })) },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const rootPath = normalizePath(c.rootPath || "/");

    const prefix = async () => (await ctx.state.get<string>("url_domain_prefix")) || DEFAULT_PREFIX;
    const baseUrl = async () => {
      const p = await ctx.state.get<string>("url_domain_prefix");
      return p ? `https://${p}.terabox.com` : DEFAULT_BASE;
    };
    const headers = (base: string): Record<string, string> => ({
      cookie: c.cookie,
      accept: "application/json, text/plain, */*",
      referer: base,
      "user-agent": UA,
      "x-requested-with": "XMLHttpRequest",
    });

    let jsTokenInflight: Promise<string> | null = null;
    async function resetJsToken(): Promise<string> {
      jsTokenInflight ??= (async () => {
        const base = await baseUrl();
        const res = await ctx.fetch(base, { headers: headers(base) });
        const html = await res.text();
        const token = getStrBetween(html, "`function%20fn%28a%29%7Bwindow.jsToken%20%3D%20a%7D%3Bfn%28%22", "%22%29`");
        if (!token) throw new DriverError("UNAUTHORIZED", `jsToken not found in TeraBox home page (HTTP ${res.status}); check the cookie`);
        await ctx.state.set("js_token", token, 6 * 3600);
        return token;
      })().finally(() => (jsTokenInflight = null));
      return jsTokenInflight;
    }

    type Body = { form?: Record<string, string>; raw?: string; multipart?: { field: string; name: string; data: Uint8Array<ArrayBuffer> } };

    /** Port of `Terabox.request`: common params, jsToken refresh and regional redirect. */
    async function request(path: string, method: "GET" | "POST", params: Record<string, string> = {}, body?: Body, noRetry = false): Promise<any> {
      for (let hops = 0; ; hops++) {
        const base = await baseUrl();
        const u = new URL(path.startsWith("https://") ? path : base + path);
        const jsToken = (await ctx.state.get<string>("js_token")) ?? "";
        const q: Record<string, string> = { app_id: "250528", web: "1", channel: "dubox", clienttype: "0", jsToken, ...params };
        for (const [k, v] of Object.entries(q)) u.searchParams.set(k, v);
        const h = headers(base);
        let reqBody: BodyInit | undefined;
        if (body?.form) {
          h["content-type"] = "application/x-www-form-urlencoded";
          reqBody = new URLSearchParams(body.form).toString();
        } else if (body?.raw !== undefined) {
          h["content-type"] = "application/x-www-form-urlencoded";
          reqBody = body.raw;
        } else if (body?.multipart) {
          const fd = new FormData();
          fd.append(body.multipart.field, new Blob([body.multipart.data]), body.multipart.name);
          reqBody = fd;
        }
        const res = await ctx.fetch(u.toString(), { method, headers: h, body: reqBody });
        const text = await res.text();
        let data: any;
        try {
          data = JSON.parse(text);
        } catch {
          throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 200));
        }
        const errno = Number(data?.errno ?? 0);
        if (errno === 4000023 || errno === 450016) {
          await resetJsToken();
          if (!noRetry) {
            noRetry = true;
            continue;
          }
        } else if (errno === -6) {
          const p = res.headers.get("url-domain-prefix");
          if (p && hops < 3 && p !== (await ctx.state.get<string>("url_domain_prefix"))) {
            await ctx.state.set("url_domain_prefix", p);
            continue;
          }
        }
        return data;
      }
    }

    function check(data: any, what: string) {
      const errno = Number(data?.errno ?? 0);
      if (errno === 0) return;
      const msg = `${what}: errno ${errno}`;
      if (errno === 9000) throw new DriverError("FORBIDDEN", "terabox is not yet available in this area");
      if (errno === -6 || errno === 4000023 || errno === 450016) throw new DriverError("UNAUTHORIZED", `${msg} (cookie invalid or expired)`);
      if (errno === -9 || errno === 31066) throw new DriverError("NOT_FOUND", msg);
      if (errno === -8 || errno === 31061) throw new DriverError("ALREADY_EXISTS", msg);
      throw new DriverError("UPSTREAM", msg);
    }

    const full = (p: string) => normalizePath(rootPath + "/" + p);
    const pathOf = (o: Obj) => full(o.path ?? "/");
    const child = (dir: Obj, name: string) => full(`${dir.path ?? "/"}/${name}`);

    const toObj = (f: TbFile): Obj => {
      const isDir = f.isdir === 1;
      return {
        id: String(f.fs_id),
        name: f.server_filename,
        size: f.size ?? 0,
        isDir,
        modified: f.server_mtime ? f.server_mtime * 1000 : undefined,
        mime: isDir ? undefined : mimeFromName(f.server_filename),
        thumb: f.thumbs?.url3 || undefined,
        extra: { path: f.path },
      };
    };

    async function manage(opera: string, filelist: unknown) {
      const raw = `async=0&filelist=${encodeURIComponentGo(JSON.stringify(filelist))}&ondup=newcopy`;
      check(await request("/api/filemanager", "POST", { onnest: "fail", opera }, { raw }), `filemanager ${opera}`);
    }

    async function linkOfficial(file: Obj) {
      const info = await request("/api/home/info", "GET");
      check(info, "home/info");
      const signStr = sign(String(info?.data?.sign3 ?? ""), String(info?.data?.sign1 ?? ""));
      const r = await request("/api/download", "GET", {
        type: "dlink",
        fidlist: `[${file.id}]`,
        sign: signStr,
        vip: "2",
        timestamp: String(Math.floor(Date.now() / 1000)),
      });
      const dlink = r?.dlink?.[0]?.dlink as string | undefined;
      if (!dlink) throw new DriverError("UPSTREAM", `fid ${file.id} no dlink found, errno: ${r?.errno}`);
      const res = await ctx.fetch(dlink, { headers: { cookie: c.cookie, "user-agent": UA }, redirect: "manual" });
      await res.body?.cancel();
      const loc = res.headers.get("location");
      if (!loc) throw new DriverError("UPSTREAM", `dlink did not redirect (HTTP ${res.status})`);
      return loc;
    }

    async function linkCrack(file: Obj) {
      const r = await request("/api/filemetas", "GET", { target: JSON.stringify([pathOf(file)]), dlink: "1", origin: "dlna" });
      check(r, "filemetas");
      const dlink = r?.info?.[0]?.dlink as string | undefined;
      if (!dlink) throw new DriverError("UPSTREAM", "no dlink returned");
      return dlink;
    }

    // --- upload -------------------------------------------------------------

    async function locateUpload(): Promise<string> {
      const res = await ctx.fetch(`https://${await prefix()}-data.terabox.com/rest/2.0/pcs/file?method=locateupload`);
      const d = (await res.json().catch(() => ({}))) as { host?: string };
      if (!d.host) throw new DriverError("UPSTREAM", `locateupload failed (HTTP ${res.status})`);
      return d.host;
    }

    /** Returns the uploadid, or null when the server already has the file (return_type 2). */
    async function precreate(dirPath: string, path: string, size: number, mtime: string): Promise<string | null> {
      const r = await request("/api/precreate", "POST", {}, {
        form: {
          path,
          autoinit: "1",
          target_path: dirPath,
          block_list: JSON.stringify(size > INITIAL_CHUNK ? PLACEHOLDER_MD5 : PLACEHOLDER_MD5.slice(0, 1)),
          local_mtime: mtime,
          file_limit_switch_v34: "true",
        },
      });
      if (Number(r?.errno ?? 0) !== 0) throw new DriverError("UPSTREAM", `[terabox] failed to precreate file, errno: ${r?.errno}`);
      return r.return_type === 2 ? null : String(r.uploadid);
    }

    async function uploadChunk(host: string, path: string, uploadId: string, partseq: number, name: string, data: Uint8Array<ArrayBuffer>): Promise<string> {
      const local = await md5Hex(data);
      let last = "";
      for (let attempt = 0; attempt < 5; attempt++) {
        const r = await request(
          `https://${host}/rest/2.0/pcs/superfile2`,
          "POST",
          { method: "upload", path: encodeURIComponentGo(path), uploadid: uploadId, partseq: String(partseq) },
          { multipart: { field: "file", name, data } },
        ).catch((e: unknown) => {
          last = e instanceof Error ? e.message : String(e);
          return null;
        });
        if (r?.md5 === local) return local;
        if (r) last = `MD5 mismatch or error (errno ${r.errno ?? "?"})`;
      }
      throw new DriverError("UPSTREAM", `chunk ${partseq} upload failed: ${last}`);
    }

    async function createFile(dirPath: string, path: string, size: number, uploadId: string, md5s: string[], mtime: string) {
      const r = await request("/api/create", "POST", { isdir: "0", rtype: "1" }, {
        form: { path, size: String(size), uploadid: uploadId, target_path: dirPath, block_list: JSON.stringify(md5s), local_mtime: mtime },
      });
      if (Number(r?.errno ?? 0) !== 0) throw new DriverError("UPSTREAM", `[terabox] failed to create file, errno: ${r?.errno}`);
    }

    const nowSec = () => String(Math.floor(Date.now() / 1000));

    const driver: Driver = {
      async init() {
        const r = await request("/api/check/login", "GET");
        const errno = Number(r?.errno ?? 0);
        if (errno === 9000) throw new DriverError("FORBIDDEN", "terabox is not yet available in this area");
        if (errno !== 0) throw new DriverError("UNAUTHORIZED", "failed to check login status according to cookie");
      },

      async list(dir) {
        const out: Obj[] = [];
        const params: Record<string, string> = { dir: pathOf(dir), num: "100" };
        if (c.orderBy) {
          params.order = c.orderBy;
          if (c.orderDirection === "desc") params.desc = "1";
        }
        for (let page = 1; ; page++) {
          const r = await request("/api/list", "GET", { ...params, page: String(page) });
          check(r, "list");
          const list = (r?.list ?? []) as TbFile[];
          if (list.length === 0) break;
          for (const f of list) out.push(toObj(f));
        }
        return out;
      },

      async link(file) {
        const url = c.downloadApi === "crack" ? await linkCrack(file) : await linkOfficial(file);
        return { url, headers: { "user-agent": UA }, expiresAt: Date.now() + 30 * 60 * 1000 };
      },

      async mkdir(parent, name) {
        const r = await request("/api/create", "POST", { a: "commit" }, { form: { path: child(parent, name), isdir: "1", block_list: "[]" } });
        check(r, "mkdir");
      },

      async rename(obj, newName) {
        await manage("rename", [{ path: pathOf(obj), newname: newName }]);
      },

      async move(obj, dst) {
        await manage("move", [{ path: pathOf(obj), dest: pathOf(dst), newname: obj.name }]);
      },

      async copy(obj, dst) {
        await manage("copy", [{ path: pathOf(obj), dest: pathOf(dst), newname: obj.name }]);
      },

      async remove(obj) {
        await manage("delete", [pathOf(obj)]);
      },

      async put(dir, file) {
        const { body, size } = await fileBody(file);
        const host = await locateUpload();
        const dirPath = pathOf(dir);
        const path = child(dir, file.name);
        const mtime = nowSec();
        const uploadId = await precreate(dirPath, path, size, mtime);
        if (uploadId === null) {
          if (!(body instanceof ArrayBuffer)) await body.cancel();
          return;
        }
        const stream = body instanceof ArrayBuffer ? new Response(body).body! : body;
        const md5s: string[] = [];
        let seq = 0;
        if (size > 0) {
          for await (const chunk of chunkStream(stream, chunkSizeFor(size))) md5s.push(await uploadChunk(host, path, uploadId, seq++, file.name, chunk));
        }
        await createFile(dirPath, path, size, uploadId, md5s, mtime);
      },

      // uploadId = JSON [size, upload host, terabox uploadid, local_mtime]; etag = chunk MD5.
      multipart: {
        async init(dir, name, size) {
          const host = await locateUpload();
          const mtime = nowSec();
          const id = await precreate(pathOf(dir), child(dir, name), size, mtime);
          if (id === null) throw new DriverError("UPSTREAM", "server reported the file already exists (rapid upload); nothing to upload");
          return { uploadId: JSON.stringify([size, host, id, mtime]), partSize: chunkSizeFor(size) || INITIAL_CHUNK };
        },
        async part(dir, name, uploadId, partNumber, body) {
          const [, host, id] = JSON.parse(uploadId) as [number, string, string, string];
          const data = new Uint8Array(await new Response(body).arrayBuffer());
          return { etag: await uploadChunk(host, child(dir, name), id, partNumber - 1, name, data) };
        },
        async complete(dir, name, uploadId, parts) {
          const [size, , id, mtime] = JSON.parse(uploadId) as [number, string, string, string];
          const md5s = [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => p.etag);
          await createFile(pathOf(dir), child(dir, name), size, id, md5s, mtime);
        },
      },
    };
    return driver;
  },
});
