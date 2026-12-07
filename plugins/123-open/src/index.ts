/**
 * 123Pan Open Platform (123云盘开放平台) driver. Id-based.
 *
 * Auth: OpenList's online renew API with a refresh token (default), your own developer
 * clientId/clientSecret, or a fixed access token.
 */
import { DriverError, defineDriver, errorFromStatus, md5Hex, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken: string;
  useOnlineApi: boolean;
  apiUrlAddress: string;
  uploadThread: number;
  directLink: boolean;
  directLinkPrivateKey: string;
  directLinkValidDuration: number;
  rootFolderId: string;
}

const API = "https://open-api.123pan.com";
const ACCESS_TOKEN = API + "/api/v1/access_token";

/** Endpoint + QPS limit, as in OpenList's ApiInfo table. */
const ep = (path: string, qps: number) => ({ url: API + path, qps });
const USER_INFO = ep("/api/v1/user/info", 1);
const FILE_LIST = ep("/api/v2/file/list", 3);
const DOWNLOAD_INFO = ep("/api/v1/file/download_info", 5);
const DIRECT_LINK = ep("/api/v1/direct-link/url", 5);
const MKDIR = ep("/upload/v1/file/mkdir", 2);
const MOVE = ep("/api/v1/file/move", 1);
const RENAME = ep("/api/v1/file/name", 1);
const TRASH = ep("/api/v1/file/trash", 2);
const UPLOAD_CREATE = ep("/upload/v2/file/create", 2);
const UPLOAD_COMPLETE = ep("/upload/v2/file/upload_complete", 0);
type Endpoint = ReturnType<typeof ep>;

interface File123 {
  filename: string;
  size: number;
  createAt: string;
  updateAt: string;
  fileId: number;
  type: number;
  etag: string;
  trashed: number;
}

interface CreateResp {
  fileID: number;
  preuploadID: string;
  reuse: boolean;
  sliceSize: number;
  servers: string[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** "2006-01-02 15:04:05" in UTC+8 → epoch ms. */
function parseTime(s: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s ?? "");
  if (!m) return undefined;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 8 * 3600_000;
}

const toObj = (f: File123): Obj => {
  const isDir = f.type === 1;
  return {
    id: String(f.fileId),
    name: f.filename,
    size: f.size ?? 0,
    isDir,
    modified: parseTime(f.updateAt),
    created: parseTime(f.createAt),
    mime: isDir ? undefined : mimeFromName(f.filename),
    hash: f.etag ? { md5: f.etag } : undefined,
    extra: { etag: f.etag },
  };
};

export default defineDriver<Config>({
  manifest: {
    name: "123-open",
    displayName: "123云盘开放平台",
    version: "1.0.0",
    sdk: 1,
    description: "123Pan through the official open platform API.",
    openlist: ["123 Open"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "clientId", label: "ClientID", type: "string", help: "Apply at [123pan developer](https://www.123pan.com/developer)." },
      { key: "clientSecret", label: "ClientSecret", type: "password" },
      { key: "accessToken", label: "AccessToken", type: "password", help: "Fixed access token, used only when neither the online API nor client credentials are configured." },
      { key: "refreshToken", label: "RefreshToken", type: "password", help: "Refresh token for the online API (from the OpenList token page)." },
      { key: "useOnlineApi", label: "Use online API", type: "boolean", default: true },
      { key: "apiUrlAddress", label: "Online API address", type: "url", default: "https://api.oplist.org/123cloud/renewapi" },
      { key: "uploadThread", label: "UploadThread", type: "number", default: 3, help: "the threads of upload" },
      { key: "directLink", label: "DirectLink", type: "boolean", default: false, help: "use direct link when download file" },
      { key: "directLinkPrivateKey", label: "DirectLinkPrivateKey", type: "password", help: "private key for direct link, if URL authentication is enabled" },
      { key: "directLinkValidDuration", label: "DirectLinkValidDuration", type: "number", default: 30, help: "minutes, if URL authentication is enabled" },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const onlineMode = () => !!(c.useOnlineApi !== false && c.refreshToken && c.apiUrlAddress);
    const proactive = () => onlineMode() || !!(c.clientId && c.clientSecret);
    let inflight: Promise<string> | null = null;

    async function flushAccessToken(): Promise<string> {
      if (onlineMode()) {
        const u = new URL(c.apiUrlAddress);
        u.searchParams.set("refresh_ui", c.refreshToken);
        u.searchParams.set("server_use", "true");
        u.searchParams.set("driver_txt", "123cloud_oa");
        const res = await ctx.fetch(u.toString());
        const r = (await res.json().catch(() => ({}))) as {
          access_token?: string;
          refresh_token?: string;
          expires_in?: number;
          message?: string;
          error_description?: string;
          error?: string;
          text?: string;
        };
        if (!r.access_token || !r.refresh_token) {
          const msg = r.error_description || r.text || r.message || r.error || "empty access_token or refresh_token returned from official API";
          throw new DriverError("UNAUTHORIZED", `failed to refresh token: ${msg}`);
        }
        const expiresIn = Number(r.expires_in);
        if (!(expiresIn > 0)) throw new DriverError("UNAUTHORIZED", "invalid expires_in from official API");
        await ctx.state.set("access_token", r.access_token, Math.max(60, expiresIn - 300));
        if (r.refresh_token !== c.refreshToken) await ctx.saveConfig({ refreshToken: r.refresh_token });
        return r.access_token;
      }
      if (c.clientId && c.clientSecret) {
        const res = await ctx.fetch(ACCESS_TOKEN, {
          method: "POST",
          headers: { platform: "open_platform", "content-type": "application/json" },
          body: JSON.stringify({ clientID: c.clientId, clientSecret: c.clientSecret }),
        });
        const r = (await res.json().catch(() => ({}))) as { code?: number; message?: string; data?: { accessToken?: string; expiredAt?: string } };
        if (r.code !== 0) throw new DriverError("UNAUTHORIZED", `get access token failed: ${r.message ?? `HTTP ${res.status}`}`);
        const exp = r.data?.expiredAt ? Date.parse(r.data.expiredAt) : NaN;
        if (!r.data?.accessToken || Number.isNaN(exp)) throw new DriverError("UNAUTHORIZED", "invalid token payload from developer API");
        await ctx.state.set("access_token", r.data.accessToken, Math.max(60, Math.floor((exp - Date.now()) / 1000) - 300));
        return r.data.accessToken;
      }
      throw new DriverError("UNAUTHORIZED", "no valid authentication method available");
    }

    async function getAccessToken(force: boolean): Promise<string> {
      if (!proactive()) {
        // Passive mode: a fixed token that cannot be renewed.
        if (force || !c.accessToken) throw new DriverError("UNAUTHORIZED", "access token expired and no refresh method is configured");
        return c.accessToken;
      }
      if (!force) {
        const cached = await ctx.state.get<string>("access_token");
        if (cached) return cached;
      }
      inflight ??= flushAccessToken().finally(() => (inflight = null));
      return inflight;
    }

    // Per-endpoint QPS limiter: at most `qps` requests started per rolling second.
    const windows = new Map<string, number[]>();
    async function acquire(e: Endpoint) {
      if (e.qps <= 0) return;
      for (;;) {
        const now = Date.now();
        const w = (windows.get(e.url) ?? []).filter((t) => now - t < 1000);
        if (w.length < e.qps) {
          w.push(now);
          windows.set(e.url, w);
          return;
        }
        windows.set(e.url, w);
        await sleep(1000 - (now - w[0]) + 5);
      }
    }

    async function request<T = any>(e: Endpoint, method: string, opts: { query?: Record<string, string>; body?: unknown } = {}): Promise<T> {
      let refreshed = false;
      for (let attempt = 0; ; attempt++) {
        const token = await getAccessToken(false);
        let url = e.url;
        if (opts.query) url += "?" + new URLSearchParams(opts.query).toString();
        await acquire(e);
        const res = await ctx.fetch(url, {
          method,
          headers: { authorization: "Bearer " + token, platform: "open_platform", "content-type": "application/json" },
          body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        });
        const text = await res.text();
        let data: { code?: number; message?: string; data?: unknown };
        try {
          data = JSON.parse(text);
        } catch {
          throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300) || res.statusText);
        }
        const code = Number(data.code);
        if (code === 0) return data as T;
        if (code === 401 && !refreshed) {
          refreshed = true;
          await getAccessToken(true);
          continue;
        }
        if (code === 429 && attempt < 5) {
          await sleep(500);
          continue;
        }
        const msg = data.message || `code ${code}`;
        if (code === 401) throw new DriverError("UNAUTHORIZED", msg);
        if (code === 429) throw new DriverError("RATE_LIMITED", msg);
        throw new DriverError("UPSTREAM", msg);
      }
    }

    async function getUid(): Promise<number> {
      const cached = await ctx.state.get<number>("uid");
      if (cached) return cached;
      const r = await request<{ data: { uid: number } }>(USER_INFO, "GET");
      await ctx.state.set("uid", r.data.uid);
      return r.data.uid;
    }

    async function signUrl(origin: string, privateKey: string, uid: number, validMinutes: number): Promise<string> {
      const ts = Math.floor(Date.now() / 1000) + validMinutes * 60;
      const rand = crypto.randomUUID().replace(/-/g, "");
      const u = new URL(origin);
      let path = u.pathname;
      try {
        path = decodeURIComponent(path);
      } catch {}
      const sum = await md5Hex(`${path}-${ts}-${rand}-${uid}-${privateKey}`);
      u.searchParams.append("auth_key", `${ts}-${rand}-${uid}-${sum}`);
      return u.toString();
    }

    const num = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return Number(o.id);
    };

    const create = (parentFileId: number, filename: string, etag: string, size: number) =>
      request<{ data: CreateResp }>(UPLOAD_CREATE, "POST", {
        body: { parentFileId, filename, etag: etag.toLowerCase(), size, duplicate: 2, containDir: false },
      }).then((r) => r.data);

    async function uploadSlices(name: string, buf: Uint8Array<ArrayBuffer>, cr: CreateResp) {
      const server = cr.servers?.[0];
      const chunk = Number(cr.sliceSize);
      if (!server || !(chunk > 0)) throw new DriverError("UPSTREAM", "upload create returned no upload server");
      const total = buf.byteLength;
      const count = Math.ceil(total / chunk);
      const threadsCfg = Number(c.uploadThread);
      const threads = Math.max(1, Math.min(count, threadsCfg >= 1 && threadsCfg <= 32 ? threadsCfg : 3));

      const sendSlice = async (partNumber: number) => {
        const part = buf.subarray((partNumber - 1) * chunk, Math.min(partNumber * chunk, total));
        const sliceMD5 = await md5Hex(part);
        let lastErr: unknown;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
          const form = new FormData();
          form.append("preuploadID", cr.preuploadID);
          form.append("sliceNo", String(partNumber));
          form.append("sliceMD5", sliceMD5);
          form.append("slice", new Blob([part]), `${name}.part${partNumber}`);
          const res = await ctx.fetch(server + "/upload/v2/file/slice", {
            method: "POST",
            headers: { authorization: "Bearer " + (await getAccessToken(false)), platform: "open_platform" },
            body: form,
          });
          const text = await res.text();
          if (res.status !== 200) {
            lastErr = new DriverError("UPSTREAM", `slice ${partNumber} upload failed, status code: ${res.status}`);
            continue;
          }
          let r: { code?: number; message?: string } = {};
          try {
            r = JSON.parse(text);
          } catch {}
          if (r.code === 0) return;
          lastErr = new DriverError("UPSTREAM", `slice ${partNumber} upload failed: ${r.message ?? text.slice(0, 200)}`);
        }
        throw lastErr;
      };

      const queue = Array.from({ length: count }, (_, i) => i + 1);
      await Promise.all(
        Array.from({ length: threads }, async () => {
          for (let n = queue.shift(); n !== undefined; n = queue.shift()) await sendSlice(n);
        }),
      );
    }

    const driver: Driver = {
      async init() {
        await getAccessToken(false);
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        let lastFileId = 0;
        while (lastFileId !== -1) {
          const r = await request<{ data: { lastFileId: number; fileList: File123[] | null } }>(FILE_LIST, "GET", {
            query: {
              parentFileId: String(num(dir)),
              limit: "100",
              lastFileId: String(lastFileId),
              trashed: "false",
              searchMode: "",
              searchData: "",
            },
          });
          // The API ignores `trashed`, so filter here.
          for (const f of r.data?.fileList ?? []) if (!f.trashed) out.push(toObj(f));
          lastFileId = Number(r.data?.lastFileId ?? -1);
        }
        return out;
      },

      async link(file) {
        const fileId = String(num(file));
        if (c.directLink) {
          const r = await request<{ data: { url: string } }>(DIRECT_LINK, "GET", { query: { fileID: fileId } });
          if (!c.directLinkPrivateKey) return { url: r.data.url, expiresAt: Date.now() + 365 * 24 * 3600_000 };
          const minutes = Number(c.directLinkValidDuration) || 0;
          const url = await signUrl(r.data.url, c.directLinkPrivateKey, await getUid(), minutes);
          return { url, expiresAt: Date.now() + minutes * 60_000 };
        }
        const r = await request<{ data: { downloadUrl: string } }>(DOWNLOAD_INFO, "GET", { query: { fileId } });
        return { url: r.data.downloadUrl };
      },

      async mkdir(parent, name) {
        await request(MKDIR, "POST", { body: { parentID: String(num(parent)), name } });
      },

      async move(obj, dst) {
        await request(MOVE, "POST", { body: { fileIDs: [num(obj)], toParentFileID: num(dst) } });
      },

      async rename(obj, newName) {
        await request(RENAME, "PUT", { body: { fileId: num(obj), fileName: newName } });
      },

      async copy(obj, dst) {
        // Copy = create the file in the target folder by MD5 and hope for an instant reuse.
        const etag = String(obj.extra?.etag ?? "");
        if (obj.isDir || !etag) throw new DriverError("NOT_SUPPORTED", "only files already known to 123pan by MD5 can be copied");
        const r = await create(num(dst), obj.name, etag, obj.size);
        if (!r.reuse) throw new DriverError("NOT_SUPPORTED", "copy is only possible through instant upload (秒传)");
      },

      async remove(obj) {
        await request(TRASH, "POST", { body: { fileIDs: [num(obj)] } });
      },

      async put(dir, file) {
        // The create call needs the file MD5 up front, so the file is buffered in memory.
        const ab = await new Response(file.stream).arrayBuffer();
        const buf = new Uint8Array(ab);
        const etag = await md5Hex(ab);
        const parent = num(dir);
        const done = (fileId: number): Obj => ({
          id: String(fileId),
          name: file.name,
          size: buf.byteLength,
          isDir: false,
          hash: { md5: etag },
          extra: { etag },
        });
        const cr = await create(parent, file.name, etag, buf.byteLength);
        if (cr.reuse && cr.fileID) return done(cr.fileID);
        await uploadSlices(file.name, buf, cr);
        for (let i = 0; i < 60; i++) {
          const r = await request<{ data: { completed: boolean; fileID: number } }>(UPLOAD_COMPLETE, "POST", {
            body: { preuploadID: cr.preuploadID },
          }).catch(() => null);
          if (r?.data?.completed && r.data.fileID) return done(r.data.fileID);
          // Not finished yet: poll again after a second.
          await sleep(1000);
        }
        throw new DriverError("UPSTREAM", "upload complete timeout");
      },
    };
    return driver;
  },
});
