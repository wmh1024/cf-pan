/**
 * 夸克网盘 Open (open-api-drive.quark.cn) driver. Id-based.
 * Port of OpenList's `QuarkOpen`. Tokens are refreshed through the OpenList online renew API
 * (OpenList has no local refresh either); requests are signed with the app's sign key.
 */
import {
  DriverError,
  defineDriver,
  digest,
  errorFromStatus,
  md5Hex,
  mimeFromName,
  sha256Hex,
  toBase64,
  toHex,
  type Driver,
  type FileStream,
  type Obj,
} from "@cf-pan/sdk";

interface Config {
  rootFolderId: string;
  orderBy: string;
  orderDirection: string;
  useOnlineApi: boolean;
  apiUrlAddress: string;
  accessToken: string;
  refreshToken: string;
  appId: string;
  signKey: string;
}

interface QFile {
  fid: string;
  filename: string;
  size: number;
  file_type: string;
  thumbnail_url?: string;
  created_at: number;
  updated_at: number;
}

interface Sign {
  tm: string;
  token: string;
  reqId: string;
}

interface UpUrlInfo {
  upload_urls: { part_number: number; signature_info: { signature: string }; upload_url: string }[];
  common_headers: { "X-Oss-Content-Sha256": string; "X-Oss-Date": string };
}

const API = "https://open-api-drive.quark.cn";
const UA = "go-resty/3.0.0-beta.1 (https://resty.dev)";
/** Uploads need MD5/SHA1 and proof codes before any byte is sent, so the file is buffered in memory. */
const MAX_PUT = 80 * 1024 * 1024;

/** Read a whole upload into one buffer, refusing files above `max` bytes. */
async function readAll(file: FileStream, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooBig = () => new DriverError("NOT_SUPPORTED", `files above ${max >> 20} MiB cannot be uploaded to this storage (it needs the file hash before the upload starts)`);
  if (file.size > max) {
    await file.stream.cancel();
    throw tooBig();
  }
  const reader = file.stream.getReader();
  if (file.size >= 0) {
    const buf = new Uint8Array(file.size);
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > buf.length) throw new DriverError("UPSTREAM", "upload stream longer than declared size");
      buf.set(value, n);
      n += value.length;
    }
    if (n !== buf.length) throw new DriverError("UPSTREAM", "upload stream shorter than declared size");
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      throw tooBig();
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(total);
  let o = 0;
  for (const ch of chunks) {
    buf.set(ch, o);
    o += ch.length;
  }
  return buf;
}

export default defineDriver<Config>({
  manifest: {
    name: "quark-open",
    displayName: "夸克网盘 Open",
    version: "1.0.0",
    sdk: 1,
    description: "Quark Drive (夸克网盘) through the open platform API.",
    openlist: ["QuarkOpen"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "none",
        options: ["none", "file_type", "file_name", "updated_at", "created_at"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "asc",
        options: ["asc", "desc"].map((v) => ({ label: v, value: v })),
      },
      { key: "useOnlineApi", label: "Use online API", type: "boolean", default: true },
      { key: "apiUrlAddress", label: "Online API address", type: "url", default: "https://api.oplist.org/quarkyun/renewapi" },
      { key: "accessToken", label: "Access token", type: "password", default: "", help: "Filled in automatically on refresh." },
      { key: "refreshToken", label: "Refresh token", type: "password", required: true, help: "Obtain it from the OpenList token page (api.oplist.org)." },
      { key: "appId", label: "App ID", type: "string", required: true, help: "Keep it empty if you don't have one" },
      { key: "signKey", label: "Sign key", type: "password", required: true, help: "Keep it empty if you don't have one" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    let userId = "";
    let refreshInflight: Promise<void> | null = null;

    async function sign(method: string, path: string): Promise<Sign> {
      const tm = String(Date.now());
      const token = await sha256Hex(`${method}&${path}&${tm}&${c.signKey ?? ""}`);
      return { tm, token, reqId: crypto.randomUUID() };
    }

    async function refreshOnce(): Promise<void> {
      if (!c.useOnlineApi || !c.apiUrlAddress) {
        throw new DriverError("INVALID_CONFIG", "local token refresh is not implemented (as in OpenList); enable the online API");
      }
      const u = new URL(c.apiUrlAddress);
      u.searchParams.set("refresh_ui", c.refreshToken);
      u.searchParams.set("server_use", "true");
      u.searchParams.set("driver_txt", "quarkyun_oa");
      const res = await ctx.fetch(u.toString());
      const data = (await res.json().catch(() => ({}))) as { refresh_token?: string; access_token?: string; text?: string };
      if (!data.refresh_token || !data.access_token) {
        throw new DriverError(
          "UNAUTHORIZED",
          data.text ? `failed to refresh token: ${data.text}` : "empty token returned from official API, a wrong refresh token may have been used",
        );
      }
      await ctx.saveConfig({ refreshToken: data.refresh_token, accessToken: data.access_token });
    }

    async function refresh(): Promise<void> {
      refreshInflight ??= (async () => {
        let err: unknown;
        for (let i = 0; i < 4; i++) {
          try {
            return await refreshOnce();
          } catch (e) {
            err = e;
            if (e instanceof DriverError && e.code === "INVALID_CONFIG") break;
          }
        }
        throw err;
      })().finally(() => (refreshInflight = null));
      return refreshInflight;
    }

    async function request<T = any>(method: "GET" | "POST", path: string, body?: unknown, manual?: Sign): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const s = manual ?? (await sign(method, path));
        const u = new URL(API + path);
        u.searchParams.set("req_id", s.reqId);
        u.searchParams.set("access_token", c.accessToken ?? "");
        const headers: Record<string, string> = {
          accept: "application/json, text/plain, */*",
          "user-agent": UA,
          "x-pan-tm": s.tm,
          "x-pan-token": s.token,
          "x-pan-client-id": c.appId ?? "",
        };
        if (body !== undefined) headers["content-type"] = "application/json";
        const res = await ctx.fetch(u.toString(), { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
        const text = await res.text();
        let data: any = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 200) || res.statusText);
        }
        const status = Number(data?.status ?? 0);
        const errno = Number(data?.errno ?? 0);
        const info: string = data?.error_info ?? "";
        const tokenExpired = status === -1 && (errno === 11001 || (errno === 14001 && info.includes("access_token")));
        if (tokenExpired) {
          if (attempt > 0) throw new DriverError("UNAUTHORIZED", info || "access token invalid");
          await refresh();
          continue;
        }
        if (!res.ok || status >= 400 || errno !== 0) {
          throw errorFromStatus(status >= 400 ? status : res.status >= 400 ? res.status : 502, info || `errno ${errno}`);
        }
        return data as T;
      }
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const toObj = (f: QFile): Obj => {
      const isDir = f.file_type === "0";
      return {
        id: f.fid,
        name: f.filename,
        size: f.size ?? 0,
        isDir,
        modified: f.updated_at || undefined,
        created: f.created_at || undefined,
        mime: isDir ? undefined : mimeFromName(f.filename),
        thumb: f.thumbnail_url || undefined,
      };
    };

    /** Base64 of the (up to) 8 bytes at an offset derived from `seed`. */
    async function proofCode(buf: Uint8Array, seed: string): Promise<string> {
      if (buf.length === 0) return "";
      const n = BigInt("0x" + (await md5Hex(seed)).slice(0, 16));
      const start = Number(n % BigInt(buf.length));
      return toBase64(buf.subarray(start, Math.min(start + 8, buf.length)));
    }

    const driver: Driver = {
      async init() {
        if (!c.accessToken) await refresh();
        const r = await request<{ data: { user_id?: string } }>("GET", "/open/v1/user/info");
        if (!r.data?.user_id) throw new DriverError("UPSTREAM", "failed to get user ID");
        userId = r.data.user_id;
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        let cursor: { version: string; token: string } | undefined;
        for (;;) {
          const body: Record<string, unknown> = {
            parent_fid: id(dir),
            size: 100,
            sort: c.orderBy && c.orderBy !== "none" ? `${c.orderBy}:${c.orderDirection || "asc"}` : "file_name:asc",
          };
          if (cursor?.token) body.query_cursor = cursor;
          const r = await request<{ data: { file_list?: QFile[]; last_page: boolean; next_query_cursor?: { version: string; token: string } } }>(
            "POST",
            "/open/v1/file/list",
            body,
          );
          for (const f of r.data?.file_list ?? []) out.push(toObj(f));
          if (r.data?.last_page || !r.data?.next_query_cursor?.token) break;
          cursor = r.data.next_query_cursor;
        }
        return out;
      },

      async link(file) {
        const r = await request<{ data: { download_url?: string } }>("POST", "/open/v1/file/get_download_url", { fid: id(file) });
        if (!r.data?.download_url) throw new DriverError("UPSTREAM", "no download url");
        return {
          url: r.data.download_url,
          headers: { Cookie: `x_pan_client_id=${c.appId}; x_pan_access_token=${c.accessToken}` },
          expiresAt: Date.now() + 10 * 60_000,
        };
      },

      async mkdir(parent, name) {
        await request("POST", "/open/v1/dir", { dir_path: name, pdir_fid: id(parent) });
      },

      async move(obj, dst) {
        await request("POST", "/open/v1/file/move", { action_type: 1, fid_list: [id(obj)], to_pdir_fid: id(dst) });
      },

      async rename(obj, newName) {
        await request("POST", "/open/v1/file/rename", { fid: id(obj), file_name: newName, conflict_mode: "REUSE" });
      },

      async remove(obj) {
        await request("POST", "/open/v1/file/delete", { action_type: 1, fid_list: [id(obj)] });
      },

      async put(dir, file) {
        const buf = await readAll(file, MAX_PUT);
        const size = buf.length;
        const [md5, sha1] = await Promise.all([digest("MD5", buf), digest("SHA-1", buf)]);
        const path = "/open/v1/file/upload_pre";
        const s = await sign("POST", path);
        const seed1 = await md5Hex(userId + s.token);
        const seed2 = await md5Hex(String(size));
        const now = Date.now();
        const pre = await request<{ data: { finish: boolean; task_id: string; part_size: number } }>(
          "POST",
          path,
          {
            file_name: file.name,
            size,
            format_type: file.mime || mimeFromName(file.name),
            md5: toHex(md5),
            sha1: toHex(sha1),
            l_created_at: now,
            l_updated_at: now,
            pdir_fid: id(dir),
            same_path_reuse: true,
            proof_version: "v1",
            proof_seed1: seed1,
            proof_seed2: seed2,
            proof_code1: await proofCode(buf, seed1),
            proof_code2: await proofCode(buf, seed2),
          },
          s,
        );
        // Rapid upload (秒传) completed.
        if (pre.data.finish) return;

        const partSize = pre.data.part_size;
        if (!(partSize > 0)) throw new DriverError("UPSTREAM", "invalid part size");
        const partInfo: { part_number: number; part_size: number }[] = [];
        for (let off = 0, n = 1; off < size; off += partSize, n++) partInfo.push({ part_number: n, part_size: Math.min(partSize, size - off) });
        const up = await request<{ data: UpUrlInfo }>("POST", "/open/v1/file/get_upload_urls", { task_id: pre.data.task_id, part_info_list: partInfo });

        const etags: string[] = [];
        for (let i = 0; i < up.data.upload_urls.length; i++) {
          const u = up.data.upload_urls[i];
          const off = i * partSize;
          const res = await ctx.fetch(u.upload_url, {
            method: "PUT",
            headers: {
              authorization: u.signature_info.signature,
              "x-oss-date": up.data.common_headers["X-Oss-Date"],
              "x-oss-content-sha256": up.data.common_headers["X-Oss-Content-Sha256"],
              "user-agent": "Go-http-client/1.1",
            },
            body: buf.subarray(off, Math.min(off + partSize, size)),
          });
          if (res.status !== 200) throw new DriverError("UPSTREAM", `failed to upload part ${i}: up status: ${res.status}, error: ${(await res.text()).slice(0, 300)}`);
          await res.body?.cancel();
          etags.push(res.headers.get("etag") ?? "");
        }
        if (etags.length !== partInfo.length) {
          throw new DriverError("UPSTREAM", `part info count (${partInfo.length}) does not match etags count (${etags.length})`);
        }

        const fin = await request<{ data: { finish: boolean; task_id: string } }>("POST", "/open/v1/file/upload_finish", {
          task_id: pre.data.task_id,
          part_info_list: partInfo.map((p, i) => ({ ...p, etag: etags[i] })),
        });
        if (!fin.data?.finish) throw new DriverError("UPSTREAM", `upload finish failed, task_id: ${fin.data?.task_id ?? pre.data.task_id}`);
      },
    };
    return driver;
  },
});
