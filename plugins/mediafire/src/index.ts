/**
 * MediaFire driver (port of OpenList `mediafire`). Id-based: folders are addressed by
 * folder_key, files by quick_key. The root folder key is "" (MediaFire's "myfiles").
 *
 * Auth: a browser cookie is exchanged for a short-lived (~10 min) session token via
 * /application/get_session_token.php; the token is cached in ctx.state and re-acquired
 * (or renewed through /user/renew_session_token.php) when it expires.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, sha256Hex, toHex, digest, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  sessionToken: string;
  cookie: string;
  orderBy: "name" | "time" | "size";
  orderDirection: "asc" | "desc";
  chunkSize: number;
  uploadThreads: number;
  limitRate: number;
}

const APP_BASE = "https://app.mediafire.com";
const API_BASE = "https://www.mediafire.com/api/1.5";
const HOST_BASE = "https://www.mediafire.com";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
/** Session tokens expire after 10 minutes; OpenList renews every 6–9 minutes. */
const SESSION_TTL = 8 * 60;
/** Uploads need the whole-file SHA-256 before the first byte is sent, so the file is buffered. */
const MAX_BUFFERED_UPLOAD = 90 * 1024 * 1024;

interface MfFolder {
  folderkey: string;
  name: string;
  created_utc?: string;
}
interface MfFile {
  quickkey: string;
  filename: string;
  size: string;
  created_utc?: string;
  mimetype?: string;
}
interface MfResponse {
  result: string;
  error?: number;
  message?: string;
  [k: string]: any;
}
interface CheckResponse extends MfResponse {
  hash_exists?: string;
  in_account?: string;
  in_folder?: string;
  file_exists?: string;
  resumable_upload: {
    all_units_ready?: string;
    number_of_units?: string;
    unit_size?: string;
    bitmap?: { count?: string; words?: string[] };
    upload_key?: string;
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const parseUtc = (s?: string) => {
  const t = s ? Date.parse(s) : NaN;
  return Number.isNaN(t) ? undefined : t;
};

export default defineDriver<Config>({
  manifest: {
    name: "mediafire",
    displayName: "MediaFire",
    version: "1.0.0",
    sdk: 1,
    description: "MediaFire through its web API (cookie authentication).",
    openlist: ["MediaFire"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "cookie",
        label: "Cookie",
        type: "password",
        required: true,
        help: "Required for MediaFire API authentication. Copy the `Cookie` request header from a logged-in browser session on www.mediafire.com.",
      },
      {
        key: "sessionToken",
        label: "Session token",
        type: "password",
        help: "Optional for MediaFire API, can be auto-acquired from cookie",
      },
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
      { key: "chunkSize", label: "Chunk size", type: "number", default: 100, help: "Items per folder listing request" },
      { key: "uploadThreads", label: "Upload threads", type: "number", default: 3, help: "concurrent upload threads" },
      { key: "limitRate", label: "Limit rate", type: "number", default: 2, help: "limit all api request rate ([limit]r/1s)" },
    ],
  },

  create(ctx) {
    const c = ctx.config;

    // Per-instance request pacing (OpenList: rate.NewLimiter(limitRate, 1)).
    let nextSlot = 0;
    async function throttle() {
      const rate = Number(c.limitRate) || 0;
      if (rate <= 0) return;
      const now = Date.now();
      const at = Math.max(now, nextSlot);
      nextSlot = at + 1000 / rate;
      if (at > now) await sleep(at - now);
    }

    const commonHeaders = () => ({
      Cookie: c.cookie,
      "User-Agent": USER_AGENT,
      Origin: APP_BASE,
      Referer: APP_BASE + "/",
    });

    /** Merge Set-Cookie values from a response into the stored cookie string. */
    function mergeCookies(res: Response): string | null {
      const set = res.headers.getSetCookie();
      if (!set.length) return null;
      const jar = new Map<string, string>();
      for (const part of (c.cookie || "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
      }
      for (const sc of set) {
        const first = sc.split(";")[0];
        const i = first.indexOf("=");
        if (i > 0) jar.set(first.slice(0, i).trim(), first.slice(i + 1).trim());
      }
      return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    }

    async function sessionFromCookie(): Promise<string> {
      await throttle();
      const res = await ctx.fetch(HOST_BASE + "/application/get_session_token.php", {
        method: "POST",
        headers: {
          Accept: "*/*",
          "Accept-Language": "en-US,en;q=0.9",
          "Content-Length": "0",
          Cookie: c.cookie,
          DNT: "1",
          Origin: HOST_BASE,
          Priority: "u=1, i",
          Referer: HOST_BASE + "/",
          "Sec-Ch-Ua-Mobile": "?0",
          "Sec-Fetch-Dest": "empty",
          "Sec-Fetch-Mode": "cors",
          "Sec-Fetch-Site": "same-site",
          "User-Agent": USER_AGENT,
        },
      });
      if (res.status !== 200) throw new DriverError("UNAUTHORIZED", `failed to get session token from cookie (HTTP ${res.status})`);
      const data = (await res.json().catch(() => ({}))) as { response?: { session_token?: string } };
      const token = data.response?.session_token;
      if (!token) throw new DriverError("UNAUTHORIZED", "empty session token received (cookie expired?)");
      const cookie = mergeCookies(res);
      await ctx.saveConfig(cookie && cookie !== c.cookie ? { cookie, sessionToken: token } : { sessionToken: token });
      return token;
    }

    async function renewSession(old: string): Promise<string> {
      const r = await rawPost("/user/renew_session_token.php", { session_token: old, response_format: "json" });
      if (r.result !== "Success" || !r.session_token) throw new DriverError("UNAUTHORIZED", `MediaFire token renewal failed: ${r.message ?? r.result}`);
      await ctx.saveConfig({ sessionToken: r.session_token });
      return r.session_token as string;
    }

    let inflight: Promise<string> | null = null;
    async function session(force = false): Promise<string> {
      if (!force) {
        const cached = await ctx.state.get<string>("session_token");
        if (cached) return cached;
      }
      inflight ??= (async () => {
        let token: string;
        try {
          token = await sessionFromCookie();
        } catch (e) {
          if (!c.sessionToken) throw e;
          token = await renewSession(c.sessionToken);
        }
        await ctx.state.set("session_token", token, SESSION_TTL);
        return token;
      })().finally(() => (inflight = null));
      return inflight;
    }

    async function parse(res: Response): Promise<MfResponse> {
      const text = await res.text();
      let data: { response?: MfResponse } | undefined;
      try {
        data = JSON.parse(text);
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300) || res.statusText);
      }
      if (!data?.response) throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300));
      return data.response;
    }

    async function rawPost(endpoint: string, form: Record<string, string>): Promise<MfResponse> {
      await throttle();
      const res = await ctx.fetch(API_BASE + endpoint, {
        method: "POST",
        headers: { ...commonHeaders(), "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form).toString(),
      });
      return parse(res);
    }

    async function rawGet(endpoint: string, query: Record<string, string>): Promise<MfResponse> {
      await throttle();
      const res = await ctx.fetch(`${API_BASE}${endpoint}?${new URLSearchParams(query)}`, { headers: commonHeaders() });
      return parse(res);
    }

    const isSessionError = (r: MfResponse) => r.error === 105 || /session token/i.test(r.message ?? "");

    function fail(r: MfResponse): never {
      const msg = `MediaFire API error: ${r.message ?? r.result}${r.error ? ` (${r.error})` : ""}`;
      const m = (r.message ?? "").toLowerCase();
      if (isSessionError(r)) throw new DriverError("UNAUTHORIZED", msg);
      if (m.includes("not found") || m.includes("invalid quickkey") || m.includes("invalid folder")) throw new DriverError("NOT_FOUND", msg);
      if (m.includes("already exists")) throw new DriverError("ALREADY_EXISTS", msg);
      if (m.includes("permission") || m.includes("not allowed")) throw new DriverError("FORBIDDEN", msg);
      throw new DriverError("UPSTREAM", msg);
    }

    /** Authenticated API call; re-acquires the session token once when it has expired. */
    async function api(method: "GET" | "POST", endpoint: string, params: Record<string, string>): Promise<MfResponse> {
      for (let attempt = 0; ; attempt++) {
        const p = { ...params, session_token: await session(attempt > 0), response_format: "json" };
        const r = method === "GET" ? await rawGet(endpoint, p) : await rawPost(endpoint, p);
        if (r.result === "Success") return r;
        if (attempt === 0 && isSessionError(r)) continue;
        fail(r);
      }
    }

    const toObj = (id: string, name: string, size: number, isDir: boolean, createdUtc?: string): Obj => {
      const t = parseUtc(createdUtc);
      return {
        id,
        name,
        size,
        isDir,
        modified: t,
        created: t,
        mime: isDir ? undefined : mimeFromName(name),
        thumb: !isDir && id ? `${HOST_BASE}/convkey/acaa/${id}3g.jpg` : undefined,
      };
    };

    async function contentByType(folderKey: string, type: "folders" | "files", chunk: number) {
      const r = await api("POST", "/folder/get_content.php", {
        folder_key: folderKey,
        content_type: type,
        chunk: String(chunk),
        chunk_size: String(c.chunkSize || 100),
        details: "yes",
        order_direction: c.orderDirection || "asc",
        order_by: c.orderBy || "name",
        filter: "",
      });
      return r.folder_content as { folders?: MfFolder[]; files?: MfFile[]; more_chunks?: string };
    }

    async function listFolder(folderKey: string): Promise<Obj[]> {
      const out: Obj[] = [];
      for (let chunk = 1; ; chunk++) {
        const folders = await contentByType(folderKey, "folders", chunk);
        const files = await contentByType(folderKey, "files", chunk);
        for (const f of folders?.folders ?? []) out.push(toObj(f.folderkey, f.name, 0, true, f.created_utc));
        for (const f of files?.files ?? []) out.push(toObj(f.quickkey, f.filename, Number(f.size) || 0, false, f.created_utc));
        if (folders?.more_chunks !== "yes" && files?.more_chunks !== "yes") break;
      }
      return out;
    }

    const id = (o: Obj) => o.id ?? "";

    async function actionToken(): Promise<string> {
      const r = await api("POST", "/user/get_action_token.php", { type: "upload", lifespan: "1440" });
      if (!r.action_token) throw new DriverError("UPSTREAM", "MediaFire action token failed");
      return r.action_token as string;
    }

    /** Calls made with the upload action token (not the session token). */
    async function actionPost(endpoint: string, token: string, form: Record<string, string>): Promise<MfResponse> {
      const r = await rawPost(endpoint, { ...form, session_token: token, response_format: "json" });
      if (r.result !== "Success") fail(r);
      return r;
    }

    async function uploadCheck(token: string, name: string, size: number, hash: string, folderKey: string) {
      return (await actionPost("/upload/check.php", token, {
        filename: name,
        size: String(size),
        hash,
        folder_key: folderKey,
        resumable: "yes",
      })) as CheckResponse;
    }

    async function removeObj(obj: Obj) {
      if (obj.isDir) await api("POST", "/folder/delete.php", { folder_key: id(obj) });
      else await api("POST", "/file/delete.php", { quick_key: id(obj) });
    }

    async function uploadUnits(
      token: string,
      check: CheckResponse,
      buf: Uint8Array,
      name: string,
      fileHash: string,
      folderKey: string,
    ): Promise<string> {
      const ru = check.resumable_upload;
      const unitSize = Number(ru.unit_size) || 0;
      const numUnits = Number(ru.number_of_units) || 0;
      const uploadKey = ru.upload_key ?? "";
      if (unitSize <= 0 || numUnits <= 0) throw new DriverError("UPSTREAM", "MediaFire returned no resumable upload units");
      const words = (ru.bitmap?.words ?? []).map((w) => parseInt(w, 10)).filter((n) => !Number.isNaN(n));
      const uploaded = (unit: number) => {
        const w = Math.floor(unit / 16);
        return w < words.length && ((words[w] >> unit % 16) & 1) === 1;
      };

      let finalKey = "";
      let next = 0;
      const worker = async () => {
        for (;;) {
          const unit = next++;
          if (unit >= numUnits) return;
          if (uploaded(unit)) continue;
          const start = unit * unitSize;
          const part = buf.slice(start, Math.min(start + unitSize, buf.byteLength));
          const unitHash = toHex(await digest("SHA-256", part));
          const q = new URLSearchParams({ folder_key: folderKey, response_format: "json", session_token: token, key: uploadKey });
          let lastErr: unknown;
          for (let attempt = 0; attempt < 3; attempt++) {
            if (attempt > 0) await sleep(1000 * 2 ** (attempt - 1));
            try {
              await throttle();
              const res = await ctx.fetch(`${API_BASE}/upload/resumable.php?${q}`, {
                method: "POST",
                headers: {
                  ...commonHeaders(),
                  "x-filehash": fileHash,
                  "x-filesize": String(buf.byteLength),
                  "x-unit-id": String(unit),
                  "x-unit-size": String(part.byteLength),
                  "x-unit-hash": unitHash,
                  "x-filename": name,
                  "Content-Type": "application/octet-stream",
                },
                body: part,
              });
              const text = await res.text();
              let data: { response?: { doupload?: { key?: string } } } = {};
              try {
                data = JSON.parse(text);
              } catch {
                throw new DriverError("UPSTREAM", `resumable upload: unparsable response (HTTP ${res.status})`);
              }
              if (res.status !== 200) throw errorFromStatus(res.status, "resumable upload failed");
              finalKey = data.response?.doupload?.key ?? finalKey;
              lastErr = undefined;
              break;
            } catch (e) {
              lastErr = e;
            }
          }
          if (lastErr) throw lastErr;
        }
      };
      const threads = Math.max(1, Math.min(numUnits, Number(c.uploadThreads) || 1));
      await Promise.all(Array.from({ length: threads }, worker));
      return finalKey;
    }

    async function pollUpload(token: string, key: string) {
      for (let i = 0; ; i++) {
        const r = await actionPost("/upload/poll_upload.php", token, { key });
        const d = r.doupload as { quickkey?: string; status?: string; description?: string } | undefined;
        if (d?.quickkey || d?.status === "99" || i >= 9) return d;
        await sleep(1000);
      }
    }

    const driver: Driver = {
      async init() {
        if (!c.cookie) throw new DriverError("INVALID_CONFIG", "missing Cookie");
        await session(true);
      },

      async root() {
        return { id: "", name: "", size: 0, isDir: true };
      },

      list: (dir) => listFolder(id(dir)),

      async link(file) {
        const r = await api("GET", "/file/get_links.php", { quick_key: id(file), link_type: "direct_download" });
        let url = (r.links as { direct_download?: string }[] | undefined)?.[0]?.direct_download;
        if (!url) throw new DriverError("UPSTREAM", "no download links found");
        const head = await ctx.fetch(url, { method: "HEAD", redirect: "manual" });
        await head.body?.cancel();
        if (head.status === 302) url = head.headers.get("location") || url;
        return {
          url,
          headers: { Origin: APP_BASE, Referer: APP_BASE + "/", "User-Agent": USER_AGENT },
        };
      },

      async mkdir(parent, name) {
        const r = await api("POST", "/folder/create.php", { parent_key: id(parent), foldername: name });
        return toObj(r.folder_key, r.name || name, 0, true, r.created_utc);
      },

      async move(obj, dst) {
        if (obj.isDir) await api("POST", "/folder/move.php", { folder_key_src: id(obj), folder_key_dst: id(dst) });
        else await api("POST", "/file/move.php", { quick_key: id(obj), folder_key: id(dst) });
      },

      async rename(obj, newName) {
        if (obj.isDir) await api("POST", "/folder/update.php", { folder_key: id(obj), foldername: newName });
        else await api("POST", "/file/update.php", { quick_key: id(obj), filename: newName });
        return { ...obj, name: newName, mime: obj.isDir ? undefined : mimeFromName(newName) };
      },

      async copy(obj, dst) {
        const r = obj.isDir
          ? await api("POST", "/folder/copy.php", { folder_key_src: id(obj), folder_key_dst: id(dst) })
          : await api("POST", "/file/copy.php", { quick_key: id(obj), folder_key: id(dst) });
        const keys = (obj.isDir ? r.new_folderkeys : r.new_quickkeys) as string[] | undefined;
        return { ...obj, id: keys?.[0] ?? "" };
      },

      remove: removeObj,

      async put(dir, file) {
        if (file.size > MAX_BUFFERED_UPLOAD)
          throw new DriverError("NOT_SUPPORTED", `MediaFire uploads need the whole-file SHA-256 up front; files above ${MAX_BUFFERED_UPLOAD >> 20} MiB are not supported`);
        const buf = new Uint8Array(await new Response(file.stream).arrayBuffer());
        if (buf.byteLength > MAX_BUFFERED_UPLOAD) throw new DriverError("NOT_SUPPORTED", `file too large to buffer (> ${MAX_BUFFERED_UPLOAD >> 20} MiB)`);
        const fileHash = await sha256Hex(buf);
        const folderKey = id(dir);
        const token = await actionToken();

        let check = await uploadCheck(token, file.name, buf.byteLength, fileHash, folderKey);
        // Identical content already stored under this folder: nothing to upload.
        if (check.hash_exists === "yes" && check.in_folder === "yes" && check.file_exists === "yes") {
          const existing = (await listFolder(folderKey)).find((o) => !o.isDir && o.name === file.name);
          if (existing) return existing;
        }
        // OpenList relies on NoOverwriteUpload (the host deletes the old file first); do the same here.
        if (check.file_exists === "yes") {
          const existing = (await listFolder(folderKey)).find((o) => !o.isDir && o.name === file.name);
          if (existing) {
            await removeObj(existing);
            check = await uploadCheck(token, file.name, buf.byteLength, fileHash, folderKey);
          }
        }

        const pollKey =
          check.resumable_upload?.all_units_ready === "yes"
            ? check.resumable_upload.upload_key ?? ""
            : await uploadUnits(token, check, buf, file.name, fileHash, folderKey);
        if (!pollKey) throw new DriverError("UPSTREAM", "MediaFire returned no upload key");
        const d = await pollUpload(token, pollKey);
        return {
          id: d?.quickkey ?? "",
          name: file.name,
          size: buf.byteLength,
          isDir: false,
          mime: mimeFromName(file.name),
          hash: { sha256: fileHash },
        };
      },
    };
    return driver;
  },
});
