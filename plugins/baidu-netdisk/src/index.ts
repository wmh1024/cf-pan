/**
 * 百度网盘 driver (xpan open API). Path-based; `rootPath` is prepended to every path.
 *
 * Downloads: Baidu dlinks require `User-Agent: pan.baidu.com`, so they are always proxied.
 *
 * Uploads: the official flow wants every slice's MD5 at `precreate` time, i.e. before any byte
 * is sent, which would force buffering the whole file (OpenList spools it to a temp file; a
 * Worker has neither disk nor the memory). Instead we precreate with placeholder MD5s
 * (`autoinit=1` only uses the list length), hash each slice as it is uploaded via `superfile2`,
 * and pass the real list to `create`. Rapid upload (秒传) is therefore never used.
 * UNVERIFIED against the live API: if Baidu rejects placeholder lists, uploads fail at `create`.
 */
import { md5Hex, chunkStream, oauthTokenManager, fileBody, sizedBody, DriverError, defineDriver, errorFromStatus, mimeFromName, normalizePath, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  refreshToken: string;
  useOnlineApi: boolean;
  oauthTokenUrl: string;
  clientId: string;
  clientSecret: string;
  rootPath: string;
  orderBy: "name" | "time" | "size";
  orderDirection: "asc" | "desc";
  uploadApi: string;
}

const PAN = "https://pan.baidu.com/rest/2.0";
const PLACEHOLDER_MD5 = "5910a591dd8fc18c32a8f3df4fdc1761";
const MB = 1024 * 1024;

interface BdFile {
  fs_id: number;
  path: string;
  server_filename: string;
  size: number;
  isdir: number;
  server_mtime?: number;
  server_ctime?: number;
  mtime?: number;
  ctime?: number;
  md5?: string;
  thumbs?: { url3?: string };
}

export default defineDriver<Config>({
  manifest: {
    name: "baidu-netdisk",
    displayName: "百度网盘",
    version: "1.0.0",
    sdk: 1,
    description: "Baidu Netdisk via the official xpan open API.",
    openlist: ["BaiduNetdisk"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "refreshToken", label: "Refresh token", type: "password", required: true },
      { key: "useOnlineApi", label: "Use online token API", type: "boolean", default: true, help: "Refresh through the OpenList renew API (tokens from the OpenList token page). Disable to use your own app credentials." },
      { key: "oauthTokenUrl", label: "Online API address", type: "url", default: "https://api.oplist.org/baiduyun/renewapi" },
      { key: "clientId", label: "App key (client_id)", type: "string" },
      { key: "clientSecret", label: "Secret key (client_secret)", type: "password" },
      { key: "rootPath", label: "Root path", type: "string", default: "/" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "name",
        options: ["name", "time", "size"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "asc",
        options: ["asc", "desc"].map((v) => ({ label: v, value: v })),
      },
      { key: "uploadApi", label: "Upload API", type: "url", default: "https://d.pcs.baidu.com" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const rootPath = normalizePath(c.rootPath || "/");
    let sliceSize = 4 * MB;
    const tokens = oauthTokenManager(ctx, {
      async refresh(refreshToken) {
        let u: URL;
        if (c.useOnlineApi !== false && c.oauthTokenUrl) {
          u = new URL(c.oauthTokenUrl);
          u.searchParams.set("refresh_ui", refreshToken);
          u.searchParams.set("server_use", "true");
          u.searchParams.set("driver_txt", "baiduyun_go");
        } else {
          if (!c.clientId || !c.clientSecret) throw new DriverError("INVALID_CONFIG", "clientId/clientSecret required when the online API is disabled");
          u = new URL("https://openapi.baidu.com/oauth/2.0/token");
          u.searchParams.set("grant_type", "refresh_token");
          u.searchParams.set("refresh_token", refreshToken);
          u.searchParams.set("client_id", c.clientId);
          u.searchParams.set("client_secret", c.clientSecret);
        }
        const data = (await (await ctx.fetch(u.toString())).json().catch(() => ({}))) as {
          access_token?: string; refresh_token?: string; text?: string; error_description?: string; expires_in?: number;
        };
        if (!data.access_token) throw new DriverError("UNAUTHORIZED", `token refresh failed: ${data.text ?? data.error_description ?? "empty token"}`);
        // Baidu tokens live 30 days; refresh daily (manager subtracts 120s).
        return { accessToken: data.access_token, refreshToken: data.refresh_token, expiresIn: Math.min(Number(data.expires_in ?? 86400), 86400) + 120 };
      },
    });
    const token = tokens.token;

    function check(data: any, what: string) {
      const errno = data?.errno ?? data?.error_code ?? 0;
      if (errno === 0) return;
      const msg = `${what}: errno ${errno} ${data?.errmsg ?? data?.error_msg ?? ""} (see https://pan.baidu.com/union/doc/)`;
      if (errno === -9 || errno === 31066) throw new DriverError("NOT_FOUND", msg);
      if (errno === -8 || errno === 31061) throw new DriverError("ALREADY_EXISTS", msg);
      if (errno === 31034 || errno === 42213) throw new DriverError("RATE_LIMITED", msg);
      if (errno === -7) throw new DriverError("INVALID_CONFIG", msg);
      throw new DriverError("UPSTREAM", msg);
    }

    const isTokenErr = (d: any) => [-6, 111, 110].includes(d?.errno ?? d?.error_code);

    /** Call an xpan endpoint. `form` → POST x-www-form-urlencoded, else GET. */
    async function api<T = any>(url: string, params: Record<string, string>, form?: Record<string, string>): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const u = new URL(url);
        for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
        u.searchParams.set("access_token", await token(attempt > 0));
        const res = await ctx.fetch(u.toString(), {
          method: form ? "POST" : "GET",
          headers: { "user-agent": "pan.baidu.com", ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}) },
          body: form ? new URLSearchParams(form).toString() : undefined,
        });
        const text = await res.text();
        let data: any;
        try {
          data = JSON.parse(text);
        } catch {
          throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300));
        }
        if (attempt === 0 && (res.status === 401 || isTokenErr(data))) continue;
        check(data, url.replace(PAN, "") + (params.method ? `?method=${params.method}` : ""));
        return data as T;
      }
    }

    const bd = (p: string) => normalizePath(rootPath + "/" + p);
    const pathOf = (o: Obj) => bd(o.path ?? "/");
    const child = (dir: Obj, name: string) => bd(`${dir.path ?? "/"}/${name}`);

    const toObj = (f: BdFile): Obj => {
      const isDir = f.isdir === 1;
      const m = f.server_mtime ?? f.mtime;
      const cr = f.server_ctime ?? f.ctime;
      const name = f.server_filename || f.path.slice(f.path.lastIndexOf("/") + 1);
      return {
        id: String(f.fs_id),
        name,
        size: f.size ?? 0,
        isDir,
        modified: m ? m * 1000 : undefined,
        created: cr ? cr * 1000 : undefined,
        mime: isDir ? undefined : mimeFromName(name),
        thumb: f.thumbs?.url3,
      };
    };

    const fileManager = (opera: "move" | "copy" | "rename" | "delete", filelist: unknown) =>
      api(`${PAN}/xpan/file`, { method: "filemanager", opera }, { async: "0", filelist: JSON.stringify(filelist), ondup: "fail" });

    async function precreate(path: string, size: number) {
      const count = Math.max(1, Math.ceil(size / sliceSize));
      const r = await api<{ uploadid: string; return_type?: number }>(
        `${PAN}/xpan/file`,
        { method: "precreate" },
        { path, size: String(size), isdir: "0", autoinit: "1", rtype: "3", block_list: JSON.stringify(Array(count).fill(PLACEHOLDER_MD5)) },
      );
      return r.uploadid;
    }

    async function uploadSlice(path: string, uploadId: string, partseq: number, data: Uint8Array<ArrayBuffer>): Promise<string> {
      for (let attempt = 0; ; attempt++) {
        const u = new URL(`${(c.uploadApi || "https://d.pcs.baidu.com").replace(/\/+$/, "")}/rest/2.0/pcs/superfile2`);
        u.search = new URLSearchParams({
          method: "upload",
          access_token: await token(attempt > 0),
          type: "tmpfile",
          path,
          uploadid: uploadId,
          partseq: String(partseq),
        }).toString();
        const fd = new FormData();
        fd.append("file", new Blob([data]), "file");
        const res = await ctx.fetch(u.toString(), { method: "POST", body: fd });
        const d = (await res.json().catch(() => ({}))) as { md5?: string; error_code?: number; error_msg?: string };
        if (res.ok && !d.error_code) return d.md5 ?? (await md5Hex(data));
        if (attempt === 0 && (res.status === 401 || isTokenErr(d))) continue;
        throw new DriverError("UPSTREAM", `slice ${partseq} upload failed: HTTP ${res.status} ${d.error_code ?? ""} ${d.error_msg ?? ""}`);
      }
    }

    async function createFile(path: string, size: number, uploadId: string, md5s: string[]) {
      const r = await api<BdFile & { errno: number }>(
        `${PAN}/xpan/file`,
        { method: "create" },
        { path, size: String(size), isdir: "0", rtype: "3", uploadid: uploadId, block_list: JSON.stringify(md5s) },
      );
      return toObj(r);
    }

    const driver: Driver = {
      async init() {
        const u = await api<{ vip_type?: number }>(`${PAN}/xpan/nas`, { method: "uinfo" });
        // Slice size by membership: normal 4 MiB, VIP 16 MiB, SVIP 32 MiB.
        sliceSize = u.vip_type === 2 ? 32 * MB : u.vip_type === 1 ? 16 * MB : 4 * MB;
      },

      async list(dir) {
        const out: Obj[] = [];
        const limit = 1000;
        for (let start = 0; ; start += limit) {
          const r = await api<{ list: BdFile[] }>(`${PAN}/xpan/file`, {
            method: "list",
            dir: pathOf(dir),
            web: "web",
            start: String(start),
            limit: String(limit),
            order: c.orderBy || "name",
            ...(c.orderDirection === "desc" ? { desc: "1" } : {}),
          });
          for (const f of r.list ?? []) out.push(toObj(f));
          if (!r.list || r.list.length < limit) break;
        }
        return out;
      },

      async link(file) {
        if (!file.id) throw new DriverError("INTERNAL", "missing fs_id");
        const r = await api<{ list: { dlink: string }[] }>(`${PAN}/xpan/multimedia`, {
          method: "filemetas",
          fsids: `[${file.id}]`,
          dlink: "1",
        });
        const dlink = r.list?.[0]?.dlink;
        if (!dlink) throw new DriverError("UPSTREAM", "no dlink returned");
        return {
          url: `${dlink}&access_token=${encodeURIComponent(await token())}`,
          headers: { "user-agent": "pan.baidu.com" },
          expiresAt: Date.now() + 7 * 3600 * 1000,
        };
      },

      async mkdir(parent, name) {
        const r = await api<BdFile>(`${PAN}/xpan/file`, { method: "create" }, { path: child(parent, name), size: "0", isdir: "1", rtype: "0" });
        return toObj({ ...r, isdir: 1, server_filename: name });
      },

      async rename(obj, newName) {
        await fileManager("rename", [{ path: pathOf(obj), newname: newName }]);
      },

      async move(obj, dst) {
        await fileManager("move", [{ path: pathOf(obj), dest: pathOf(dst), newname: obj.name }]);
      },

      async copy(obj, dst) {
        await fileManager("copy", [{ path: pathOf(obj), dest: pathOf(dst), newname: obj.name }]);
      },

      async remove(obj) {
        await fileManager("delete", [pathOf(obj)]);
      },

      async put(dir, file) {
        const { body: sized, size: total } = await fileBody(file);
        const stream = new Response(sized).body!;
        if (total === 0) throw new DriverError("NOT_SUPPORTED", "Baidu Netdisk does not allow empty files");
        const path = child(dir, file.name);
        const uploadId = await precreate(path, total);
        const md5s: string[] = [];
        let seq = 0;
        for await (const chunk of chunkStream(stream, sliceSize)) md5s.push(await uploadSlice(path, uploadId, seq++, chunk));
        return createFile(path, total, uploadId, md5s);
      },

      // uploadId = "<size>|<baidu uploadid>"; etag = slice md5 returned by superfile2.
      multipart: {
        async init(dir, name, size) {
          if (size === 0) throw new DriverError("NOT_SUPPORTED", "Baidu Netdisk does not allow empty files");
          const id = await precreate(child(dir, name), size);
          return { uploadId: `${size}|${id}`, partSize: sliceSize };
        },
        async part(dir, name, uploadId, partNumber, body) {
          const data = new Uint8Array(await new Response(body).arrayBuffer());
          const md5 = await uploadSlice(child(dir, name), uploadId.slice(uploadId.indexOf("|") + 1), partNumber - 1, data);
          return { etag: md5 };
        },
        async complete(dir, name, uploadId, parts) {
          const i = uploadId.indexOf("|");
          const md5s = [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => p.etag);
          return createFile(child(dir, name), Number(uploadId.slice(0, i)), uploadId.slice(i + 1), md5s);
        },
      },
    };
    return driver;
  },
});
