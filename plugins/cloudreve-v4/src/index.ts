/**
 * Cloudreve V4 driver (`/api/v4`). Path-based: objects are addressed by Cloudreve URIs
 * such as `cloudreve://my/a/b.txt`, built from the configured root URI.
 *
 * Auth: username/password login (with optional OCR for the "normal" image captcha), or an
 * access/refresh token pair. Rotated tokens are saved back to the mount config; their
 * expiry times are kept in `ctx.state`.
 *
 * Uploads follow the storage policy Cloudreve returns for the target folder:
 * relay/local (chunks to the Cloudreve server), remote (slave node), OneDrive, S3 and KS3.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  errorFromStatus,
  fileBody,
  fromBase64,
  mimeFromName,
  sizedBody,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";

interface Config {
  address: string;
  rootFolderPath: string;
  username: string;
  password: string;
  accessToken: string;
  refreshToken: string;
  customUa: string;
  ocrApi: string;
  enableFolderSize: boolean;
  enableThumb: boolean;
  enableVersionUpload: boolean;
  hideUploading: boolean;
  orderBy: string;
  orderDirection: string;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const META_UPLOAD_SESSION = "sys:upload_session_id";
const META_THUMB_DISABLED = "thumb:disabled";
const CODE_LOGIN_REQUIRED = 401;
const CODE_PATH_NOT_EXIST = 40016;
const CODE_CREDENTIAL_INVALID = 40020;
const CODE_OBJECT_EXISTED = 40004;
const CODE_LOCK_CONFLICT = 40073;
const PAGE_SIZE = 100;
const MAX_PART = 90 * 1024 * 1024;
/** OneDrive fragments must be multiples of 320 KiB; used when the policy chunk size is unusable. */
const ONEDRIVE_FALLBACK_PART = 320 * 1024 * 160;
const URL_PAGE = 100;
const SESSION_TTL = 86400;

interface Resp<T = unknown> {
  code: number;
  msg: string;
  data?: T;
}

interface CrFile {
  type: number; // 0 file, 1 folder
  id: string;
  name: string;
  created_at: string;
  updated_at: string;
  size: number;
  metadata?: Record<string, unknown> | null;
  path: string;
}

interface StoragePolicy {
  id: string;
  name: string;
  type: string;
  max_size: number;
  relay?: boolean;
}

interface FileResp {
  files: CrFile[];
  pagination: { next_token?: string };
  storage_policy: StoragePolicy;
}

interface UploadResp {
  session_id: string;
  chunk_size: number;
  expires: number;
  storage_policy: StoragePolicy;
  uri: string;
  completeURL?: string;
  callback_secret?: string;
  upload_urls?: string[];
  credential?: string;
}

interface Token {
  access_token: string;
  refresh_token: string;
  access_expires: string;
  refresh_expires: string;
}

/** Upload session state, shared by `put` and `multipart`. */
interface Session {
  sid: string;
  uri: string;
  /** Effective policy: "local" (incl. relay), "remote", "onedrive", "s3", "ks3". */
  type: string;
  size: number;
  partSize: number;
  credential?: string;
  completeURL?: string;
  callbackSecret?: string;
  /** First upload URL (remote/onedrive). */
  url?: string;
  /** All upload URLs (s3/ks3) when held in memory; otherwise paged in ctx.state. */
  urls?: string[];
  /** URI of an existing file renamed aside so the upload could take its name. */
  replaced?: { tmpUri: string; name: string };
}

interface TokenExpiry {
  access: string;
  accessExpires?: number;
  refreshExpires?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function parseJwt(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new DriverError("UNAUTHORIZED", `invalid token: expected a JWT with 3 parts, got ${parts.length}`);
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(new TextDecoder().decode(fromBase64(b64 + "=".repeat((4 - (b64.length % 4)) % 4))));
  } catch {
    throw new DriverError("UNAUTHORIZED", "invalid token content, ensure the token is a valid JWT");
  }
}

export default defineDriver<Config>({
  manifest: {
    name: "cloudreve-v4",
    displayName: "Cloudreve V4",
    version: "1.0.0",
    sdk: 1,
    description: "Cloudreve V4 server (/api/v4).",
    openlist: ["Cloudreve V4"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "address", label: "Address", type: "url", required: true, placeholder: "https://cloudreve.example.com" },
      {
        key: "rootFolderPath",
        label: "Root folder path",
        type: "string",
        default: "cloudreve://my",
        help: "Cloudreve URI of the mount root, e.g. `cloudreve://my/Videos`. A URI ending in `@share` mounts a share without login.",
      },
      { key: "username", label: "Username", type: "string", help: "Email. With a password, the driver logs in and renews tokens by itself." },
      { key: "password", label: "Password", type: "password" },
      { key: "accessToken", label: "Access token", type: "password", help: "Alternative to username/password." },
      { key: "refreshToken", label: "Refresh token", type: "password", help: "Lets the driver renew the access token. Rotated tokens are saved automatically." },
      { key: "customUa", label: "Custom UA", type: "string" },
      {
        key: "ocrApi",
        label: "OCR API",
        type: "url",
        default: "https://openlistteam-ocr-api-server.hf.space/ocr/file/json",
        help: "Used to solve the login image captcha when the site requires one.",
      },
      { key: "enableFolderSize", label: "Enable folder size", type: "boolean", default: false, help: "One extra request per folder when listing." },
      { key: "enableThumb", label: "Enable thumbnails", type: "boolean", default: false, help: "One extra request per file when listing." },
      { key: "enableVersionUpload", label: "Enable version upload", type: "boolean", default: false, help: "Upload over an existing file as a new version instead of replacing it." },
      { key: "hideUploading", label: "Hide uploading files", type: "boolean", default: false },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        required: true,
        default: "name",
        options: ["name", "size", "updated_at", "created_at"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        required: true,
        default: "asc",
        options: ["asc", "desc"].map((v) => ({ label: v, value: v })),
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const address = (c.address ?? "").replace(/\/+$/, "");
    if (!address) throw new DriverError("INVALID_CONFIG", "address is required");
    const rootUri = (c.rootFolderPath || "cloudreve://my").replace(/\/+$/, "");
    const isShare = rootUri.endsWith("@share");
    const ua = () => c.customUa || DEFAULT_UA;
    const canLogin = () => !!(c.username && c.password);

    // -------------------------------------------------------------------------
    // HTTP
    // -------------------------------------------------------------------------

    interface ReqOpts {
      query?: Record<string, string>;
      json?: unknown;
      body?: BodyInit;
      headers?: Record<string, string>;
      /** Return the envelope instead of throwing on a non-zero code. */
      raw?: boolean;
      /** The body cannot be re-sent (consumed stream): never re-login and retry. */
      noRetry?: boolean;
    }

    async function rawRequest<T>(method: string, path: string, o: ReqOpts = {}): Promise<Resp<T>> {
      let u = `${address}/api/v4${path}`;
      if (o.query) u += "?" + new URLSearchParams(o.query).toString();
      const headers: Record<string, string> = { accept: "application/json, text/plain, */*", "user-agent": ua(), ...o.headers };
      if (c.accessToken && !isShare) headers.authorization = `Bearer ${c.accessToken}`;
      let body = o.body;
      if (o.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(o.json);
      }
      const res = await ctx.fetch(u, { method, headers, body });
      const text = await res.text();
      if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300) || res.statusText);
      try {
        return JSON.parse(text) as Resp<T>;
      } catch {
        throw new DriverError("UPSTREAM", `invalid response: ${text.slice(0, 200)}`);
      }
    }

    function codeError(r: Resp): DriverError {
      if (r.code === CODE_LOGIN_REQUIRED) return new DriverError("UNAUTHORIZED", r.msg || "login required");
      if (r.code === CODE_CREDENTIAL_INVALID) return new DriverError("UNAUTHORIZED", "failed to issue token");
      if (r.code === CODE_PATH_NOT_EXIST) return new DriverError("NOT_FOUND", r.msg || "path not exist");
      if (r.code === CODE_OBJECT_EXISTED) return new DriverError("ALREADY_EXISTS", r.msg || "object existed");
      return new DriverError("UPSTREAM", `${r.code}: ${r.msg}`);
    }

    /** Authenticated API call without the pre-flight token check (used by the auth flow itself). */
    async function plain<T = unknown>(method: string, path: string, o: ReqOpts = {}): Promise<T> {
      const r = await rawRequest<T>(method, path, o);
      if (r.code !== 0) throw codeError(r);
      return r.data as T;
    }

    async function request<T = unknown>(method: string, path: string, o: ReqOpts = {}): Promise<T> {
      await ensureToken();
      const r = await rawRequest<T>(method, path, o);
      if (r.code === 0 || o.raw) return (o.raw ? r : r.data) as T;
      if (r.code === CODE_LOGIN_REQUIRED && !o.noRetry && !isShare && (canLogin() || c.refreshToken)) {
        if (canLogin()) await sharedAuth(login);
        else await sharedAuth(refreshToken);
        const r2 = await rawRequest<T>(method, path, o);
        if (r2.code === 0) return r2.data as T;
        throw codeError(r2);
      }
      throw codeError(r);
    }

    // -------------------------------------------------------------------------
    // Auth
    // -------------------------------------------------------------------------

    let inflight: Promise<void> | null = null;
    const sharedAuth = (fn: () => Promise<void>) => (inflight ??= fn().finally(() => (inflight = null)));

    async function saveToken(t: Token) {
      await ctx.saveConfig({ accessToken: t.access_token, refreshToken: t.refresh_token });
      const exp: TokenExpiry = {
        access: t.access_token,
        accessExpires: Date.parse(t.access_expires) || undefined,
        refreshExpires: Date.parse(t.refresh_expires) || undefined,
      };
      await ctx.state.set("token_expiry", exp, 90 * 86400);
    }

    async function login(): Promise<void> {
      const site = await plain<{ login_captcha: boolean }>("GET", "/site/config/login");
      const prep = await plain<{ webauthn_enabled: boolean; password_enabled: boolean }>("GET", "/session/prepare", {
        query: { email: c.username },
      });
      if (!prep.password_enabled) throw new DriverError("UNAUTHORIZED", "password login is not enabled on this site");
      if (prep.webauthn_enabled) throw new DriverError("UNAUTHORIZED", "webauthn is not supported; use access/refresh tokens");
      let err: unknown;
      for (let i = 0; i < 5; i++) {
        try {
          return await doLogin(!!site.login_captcha);
        } catch (e) {
          err = e;
          if (!(e instanceof DriverError) || !e.detail.endsWith("CAPTCHA not match.")) break;
        }
      }
      throw err;
    }

    async function doLogin(needCaptcha: boolean): Promise<void> {
      const body: Record<string, string> = { email: c.username, password: c.password };
      if (needCaptcha) {
        const basic = await plain<{ captcha_type: string }>("GET", "/site/config/basic");
        if (basic.captcha_type !== "normal") throw new DriverError("UNAUTHORIZED", `captcha type ${basic.captcha_type} not supported; use access/refresh tokens`);
        const cap = await plain<{ image: string; ticket: string }>("GET", "/site/captcha");
        const prefix = "data:image/png;base64,";
        if (!cap.image?.startsWith(prefix)) throw new DriverError("UPSTREAM", "can not get captcha");
        if (!c.ocrApi) throw new DriverError("INVALID_CONFIG", "the site requires a login captcha: set an OCR API or use tokens");
        const form = new FormData();
        form.append("image", new Blob([fromBase64(cap.image.slice(prefix.length))], { type: "image/png" }), "validateCode.png");
        const ocr = (await (await ctx.fetch(c.ocrApi, { method: "POST", body: form })).json().catch(() => ({}))) as {
          status?: number;
          msg?: string;
          result?: string;
        };
        if (ocr.status !== 200) throw new DriverError("UPSTREAM", `ocr error: ${ocr.msg ?? "bad response"}`);
        if (!ocr.result) throw new DriverError("UPSTREAM", "ocr error: empty result");
        body.ticket = cap.ticket;
        body.captcha = ocr.result;
      }
      const r = await rawRequest<{ token: Token }>("POST", "/session/token", { json: body });
      if (r.code !== 0) throw new DriverError("UNAUTHORIZED", `login failed: ${r.msg}`);
      await saveToken(r.data!.token);
    }

    async function refreshToken(): Promise<void> {
      if (!c.refreshToken) {
        if (canLogin()) await login();
        return;
      }
      try {
        parseJwt(c.refreshToken);
      } catch (e) {
        if (canLogin()) return login();
        throw new DriverError("UNAUTHORIZED", `invalid refresh token: ${(e as DriverError).detail}`);
      }
      const r = await rawRequest<Token>("POST", "/session/token/refresh", { json: { refresh_token: c.refreshToken } });
      if (r.code === CODE_CREDENTIAL_INVALID) {
        if (canLogin()) return login();
        throw new DriverError("UNAUTHORIZED", "this session is no longer valid, provide new tokens");
      }
      if (r.code !== 0) throw codeError(r);
      await saveToken(r.data!);
    }

    async function isTokenExpired(): Promise<boolean> {
      if (isShare) return false;
      if (!c.refreshToken) return canLogin();
      if (!c.accessToken) return true;
      const exp = await ctx.state.get<TokenExpiry>("token_expiry");
      const known = exp && exp.access === c.accessToken ? exp : null;
      let expires: number;
      if (known?.accessExpires) expires = known.accessExpires;
      else {
        let jwt: Record<string, unknown>;
        try {
          jwt = parseJwt(c.accessToken);
        } catch {
          return false;
        }
        expires = Number(jwt.exp) * 1000;
      }
      if (expires >= Date.now() + 10 * 60_000) return false;
      if (known?.refreshExpires && known.refreshExpires < Date.now()) return canLogin();
      return true;
    }

    async function ensureToken() {
      if (inflight) return inflight;
      if (await isTokenExpired()) await sharedAuth(refreshToken);
    }

    // -------------------------------------------------------------------------
    // Objects
    // -------------------------------------------------------------------------

    const pathUri = (path: string) =>
      rootUri +
      path
        .split("/")
        .filter(Boolean)
        .map((s) => "/" + encodeURIComponent(s))
        .join("");
    const uriOf = (o: Obj) => (o.extra?.uri as string | undefined) ?? pathUri(o.path ?? "/");
    const childUri = (dirUri: string, name: string) => `${dirUri}/${encodeURIComponent(name)}`;

    const toObj = (f: CrFile, thumb?: string): Obj => {
      const isDir = f.type === 1;
      return {
        id: f.id,
        name: f.name,
        size: f.size ?? 0,
        isDir,
        modified: Date.parse(f.updated_at) || undefined,
        created: Date.parse(f.created_at) || undefined,
        mime: isDir ? undefined : mimeFromName(f.name),
        thumb,
        extra: { uri: f.path },
      };
    };

    async function remove(uri: string) {
      const body = { uris: [uri], unlink: false, skip_soft_delete: true };
      const r = await request<Resp<{ token: string }[]>>("DELETE", "/file", { json: body, raw: true });
      if (r.code === 0) return;
      if (r.code === CODE_LOCK_CONFLICT && r.msg === "Lock conflict" && Array.isArray(r.data) && r.data.length) {
        await request("DELETE", "/file/lock", { json: { tokens: r.data.map((d) => d.token) } });
        await request("DELETE", "/file", { json: body });
        return;
      }
      throw codeError(r);
    }

    const rename = (uri: string, newName: string) => request("POST", "/file/rename", { json: { new_name: newName, uri } });

    // -------------------------------------------------------------------------
    // Uploads
    // -------------------------------------------------------------------------

    /**
     * Run `create` (which fails with ALREADY_EXISTS when the target exists). Like OpenList's
     * no-overwrite handling, an existing file is renamed aside and removed once the upload
     * succeeds (or renamed back on failure).
     */
    async function withReplace<T>(dirUri: string, name: string, create: () => Promise<T>): Promise<{ result: T; replaced?: Session["replaced"] }> {
      try {
        return { result: await create() };
      } catch (e) {
        if (!(e instanceof DriverError) || e.code !== "ALREADY_EXISTS") throw e;
      }
      const tmpName = `${name}.openlist_to_delete`;
      await rename(childUri(dirUri, name), tmpName);
      const replaced = { tmpUri: childUri(dirUri, tmpName), name };
      try {
        return { result: await create(), replaced };
      } catch (e) {
        await rename(replaced.tmpUri, name).catch(() => {});
        throw e;
      }
    }

    async function finishReplace(s: Session, ok: boolean) {
      if (!s.replaced) return;
      if (ok) await remove(s.replaced.tmpUri);
      else await rename(s.replaced.tmpUri, s.replaced.name).catch(() => {});
    }

    async function createEmpty(dir: Obj, name: string) {
      const dirUri = uriOf(dir);
      const { replaced } = await withReplace(dirUri, name, () =>
        request("POST", "/file/create", { json: { type: "file", uri: childUri(dirUri, name), error_on_conflict: true } }),
      );
      if (replaced) await remove(replaced.tmpUri);
    }

    async function openSession(dir: Obj, name: string, size: number, forMultipart: boolean): Promise<{ session: Session; resp: UploadResp }> {
      const dirUri = uriOf(dir);
      const listing = await request<FileResp>("GET", "/file", {
        query: { page_size: "10", uri: dirUri, order_by: "created_at", order_direction: "asc", page: "0" },
      });
      const body: Record<string, unknown> = {
        uri: childUri(dirUri, name),
        size,
        policy_id: listing.storage_policy.id,
        last_modified: Date.now(),
        mime_type: "",
      };
      if (c.enableVersionUpload) body.entity_type = "version";
      const { result: u, replaced } = await withReplace(dirUri, name, () => request<UploadResp>("PUT", "/file/upload", { json: body }));
      const type = u.storage_policy.relay ? "local" : u.storage_policy.type;
      const session: Session = {
        sid: u.session_id,
        uri: u.uri,
        type,
        size,
        partSize: u.chunk_size > 0 ? u.chunk_size : size,
        credential: u.credential,
        completeURL: u.completeURL,
        callbackSecret: u.callback_secret,
        url: u.upload_urls?.[0],
        replaced,
      };
      const fail = async (err: DriverError) => {
        await deleteSession(session);
        throw err;
      };
      if (!["local", "remote", "onedrive", "s3", "ks3"].includes(type)) {
        await fail(new DriverError("NOT_SUPPORTED", `upload to storage policy "${type}" is not supported`));
      }
      if (forMultipart && session.partSize > MAX_PART && size > MAX_PART) {
        if (type === "onedrive") session.partSize = ONEDRIVE_FALLBACK_PART;
        else
          await fail(
            new DriverError("NOT_SUPPORTED", `storage policy chunk size (${session.partSize} bytes) is too large for chunked upload; lower it to at most 90 MiB in Cloudreve`),
          );
      }
      return { session, resp: u };
    }

    async function deleteSession(s: Session) {
      await request("DELETE", "/file/upload", { json: { id: s.sid, uri: s.uri } }).catch(() => {});
      await finishReplace(s, false);
    }

    async function uploadUrl(s: Session, index: number): Promise<string> {
      let url: string | undefined;
      if (s.urls) url = s.urls[index];
      else {
        const page = await ctx.state.get<string[]>(`up:${s.sid}:urls:${Math.floor(index / URL_PAGE)}`);
        url = page?.[index % URL_PAGE];
      }
      if (!url) throw new DriverError("UPSTREAM", `no upload url for chunk ${index + 1}`);
      return url;
    }

    /** Upload one chunk (0-based `index`). Returns the etag (S3) or a placeholder. */
    async function uploadChunk(s: Session, index: number, body: BodyInit, size: number, reusable: boolean): Promise<string> {
      const offset = index * s.partSize;
      switch (s.type) {
        case "local":
          await request("POST", `/file/upload/${s.sid}/${index}`, {
            body,
            headers: { "content-type": "application/octet-stream" },
            noRetry: !reusable,
          });
          return String(index + 1);
        case "remote": {
          const res = await ctx.fetch(`${s.url}?chunk=${index}`, {
            method: "POST",
            headers: { authorization: s.credential ?? "", "user-agent": ua() },
            body,
          });
          const text = await res.text();
          if (res.status !== 200) throw errorFromStatus(res.status, `slave upload failed: ${text.slice(0, 200)}`);
          let r: Resp;
          try {
            r = JSON.parse(text);
          } catch {
            throw new DriverError("UPSTREAM", `slave upload: invalid response`);
          }
          if (r.code !== 0) throw new DriverError("UPSTREAM", `slave upload: ${r.msg}`);
          return String(index + 1);
        }
        case "onedrive": {
          const res = await ctx.fetch(s.url!, {
            method: "PUT",
            headers: { "content-range": `bytes ${offset}-${offset + size - 1}/${s.size}`, "user-agent": ua() },
            body,
          });
          const text = await res.text();
          if (res.status !== 200 && res.status !== 201 && res.status !== 202) throw errorFromStatus(res.status, `onedrive upload failed: ${text.slice(0, 200)}`);
          return String(index + 1);
        }
        default: {
          // s3 / ks3
          const headers: Record<string, string> = { "user-agent": ua() };
          if (s.type === "ks3") headers["content-type"] = "application/octet-stream";
          const res = await ctx.fetch(await uploadUrl(s, index), { method: "PUT", headers, body });
          const etag = res.headers.get("etag");
          const text = await res.text();
          if (res.status !== 200) throw errorFromStatus(res.status, `${s.type} upload failed: ${text.slice(0, 200)}`);
          if (!etag) throw new DriverError("UPSTREAM", "failed to get ETag from header");
          return etag;
        }
      }
    }

    async function completeSession(s: Session, etags: string[]) {
      if (s.type === "s3" || s.type === "ks3") {
        const xml =
          "<CompleteMultipartUpload>" +
          etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag></Part>`).join("") +
          "</CompleteMultipartUpload>";
        const res = await ctx.fetch(s.completeURL!, {
          method: "POST",
          headers: { "content-type": s.type === "ks3" ? "application/octet-stream" : "application/xml", "user-agent": ua() },
          body: xml,
        });
        const text = await res.text();
        if (res.status !== 200) throw errorFromStatus(res.status, `complete upload failed: ${text.slice(0, 300)}`);
        await request("GET", `/callback/${s.type}/${s.sid}/${s.callbackSecret}`);
      } else if (s.type === "onedrive") {
        await request("POST", `/callback/onedrive/${s.sid}/${s.callbackSecret}`, {
          body: "{}",
          headers: { "content-type": "application/json" },
        });
      }
      await finishReplace(s, true);
    }

    async function loadSession(uploadId: string): Promise<Session> {
      const s = await ctx.state.get<Session>(`up:${uploadId}`);
      if (!s) throw new DriverError("NOT_FOUND", "upload session not found or expired");
      return s;
    }

    async function dropSessionState(s: Session) {
      await ctx.state.delete(`up:${s.sid}`);
      if (s.type === "s3" || s.type === "ks3") {
        const pages = Math.ceil(Math.max(1, Math.ceil(s.size / s.partSize)) / URL_PAGE);
        for (let i = 0; i < pages; i++) await ctx.state.delete(`up:${s.sid}:urls:${i}`);
      }
    }

    // -------------------------------------------------------------------------
    // Driver
    // -------------------------------------------------------------------------

    const driver: Driver = {
      async init() {
        if (isShare) return;
        if (canLogin()) return sharedAuth(login);
        if (c.refreshToken) return sharedAuth(refreshToken);
        if (!c.accessToken) throw new DriverError("INVALID_CONFIG", "no way to authenticate: set username/password or at least an access token");
        parseJwt(c.accessToken);
      },

      async root() {
        return { name: "", size: 0, isDir: true, extra: { uri: rootUri } };
      },

      async list(dir) {
        const uri = uriOf(dir);
        const files: CrFile[] = [];
        const query: Record<string, string> = {
          page_size: String(PAGE_SIZE),
          uri,
          order_by: c.orderBy || "name",
          order_direction: c.orderDirection || "asc",
          page: "0",
        };
        for (;;) {
          const r = await request<FileResp>("GET", "/file", { query });
          files.push(...(r.files ?? []));
          const next = r.pagination?.next_token;
          if (!next || (r.files ?? []).length < PAGE_SIZE) break;
          query.next_page_token = next;
        }
        const shown = c.hideUploading ? files.filter((f) => !f.metadata || f.metadata[META_UPLOAD_SESSION] == null) : files;
        return Promise.all(
          shown.map(async (f) => {
            if (c.enableFolderSize && f.type === 1) {
              const ds = await request<{ folder_summary?: { size: number } }>("GET", "/file/info", {
                query: { uri: f.path, folder_summary: "true" },
              }).catch(() => null);
              if (ds?.folder_summary && ds.folder_summary.size > 0) f.size = ds.folder_summary.size;
            }
            let thumb: string | undefined;
            if (c.enableThumb && f.type === 0 && (!f.metadata || !f.metadata[META_THUMB_DISABLED])) {
              const t = await request<{ url: string }>("GET", "/file/thumb", { query: { uri: f.path } }).catch(() => null);
              thumb = t?.url || undefined;
            }
            return toObj(f, thumb);
          }),
        );
      },

      async get(path) {
        try {
          const f = await request<CrFile>("GET", "/file/info", { query: { uri: path === "/" ? rootUri : pathUri(path) } });
          const o = toObj(f);
          if (path === "/") o.name = "";
          return o;
        } catch (e) {
          if (e instanceof DriverError && e.code === "NOT_FOUND") return null;
          throw e;
        }
      },

      async link(file) {
        const r = await request<{ urls: { url: string }[]; expires: string }>("POST", "/file/url", {
          json: { uris: [uriOf(file)], download: true },
        });
        if (!r.urls?.length) throw new DriverError("UPSTREAM", "server returns no url");
        const exp = Date.parse(r.expires);
        return { url: r.urls[0].url, headers: { Referer: address, "User-Agent": ua() }, expiresAt: Number.isFinite(exp) ? exp : undefined };
      },

      async mkdir(parent, name) {
        await request("POST", "/file/create", { json: { type: "folder", uri: childUri(uriOf(parent), name), error_on_conflict: true } });
      },

      async rename(obj, newName) {
        await rename(uriOf(obj), newName);
      },

      async move(obj, dstDir) {
        await request("POST", "/file/move", { json: { uris: [uriOf(obj)], dst: uriOf(dstDir), copy: false } });
      },

      async copy(obj, dstDir) {
        await request("POST", "/file/move", { json: { uris: [uriOf(obj)], dst: uriOf(dstDir), copy: true } });
      },

      async remove(obj) {
        await remove(uriOf(obj));
      },

      async put(dir, file) {
        let stream = file.stream;
        let size = file.size;
        if (size < 0) {
          const b = await fileBody(file);
          size = b.size;
          stream = new Response(b.body).body!;
        }
        if (size === 0) {
          await stream.cancel().catch(() => {});
          return createEmpty(dir, file.name);
        }
        const { session: s, resp } = await openSession(dir, file.name, size, false);
        s.urls = resp.upload_urls;
        try {
          if (s.type === "local" && s.partSize >= size) {
            // Single chunk (relay without chunking): stream straight through.
            const b = await sizedBody(stream, size);
            await uploadChunk(s, 0, b.body, size, false);
            await completeSession(s, []);
            return;
          }
          const etags: string[] = [];
          let index = 0;
          for await (const chunk of chunkStream(stream, s.partSize)) {
            for (let attempt = 0; ; attempt++) {
              try {
                etags.push(await uploadChunk(s, index, chunk, chunk.byteLength, true));
                break;
              } catch (e) {
                if (attempt >= 2 || (e instanceof DriverError && ["UNAUTHORIZED", "FORBIDDEN", "NOT_FOUND"].includes(e.code))) throw e;
                await sleep(1000 * 2 ** attempt);
              }
            }
            index++;
          }
          await completeSession(s, etags);
        } catch (e) {
          await deleteSession(s);
          throw e;
        }
      },

      multipart: {
        async init(dir, name, size) {
          if (size <= 0) {
            // Cloudreve cannot open an upload session for an empty file; create it directly.
            await createEmpty(dir, name);
            const s: Session = { sid: `empty-${crypto.randomUUID()}`, uri: "", type: "empty", size: 0, partSize: 1 };
            await ctx.state.set(`up:${s.sid}`, s, SESSION_TTL);
            return { uploadId: s.sid, partSize: MAX_PART };
          }
          const { session: s, resp } = await openSession(dir, name, size, true);
          if ((s.type === "s3" || s.type === "ks3") && resp.upload_urls) {
            const urls = resp.upload_urls;
            for (let i = 0; i * URL_PAGE < urls.length; i++) {
              await ctx.state.set(`up:${s.sid}:urls:${i}`, urls.slice(i * URL_PAGE, (i + 1) * URL_PAGE), SESSION_TTL);
            }
          }
          await ctx.state.set(`up:${s.sid}`, s, SESSION_TTL);
          return { uploadId: s.sid, partSize: s.partSize };
        },

        async part(_dir, _name, uploadId, partNumber, body, size) {
          const s = await loadSession(uploadId);
          if (s.type === "empty") {
            await body.cancel().catch(() => {});
            return { etag: String(partNumber) };
          }
          const b = await sizedBody(body, size);
          return { etag: await uploadChunk(s, partNumber - 1, b.body, size, false) };
        },

        async complete(_dir, _name, uploadId, parts) {
          const s = await loadSession(uploadId);
          if (s.type !== "empty") {
            const etags = [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => p.etag);
            await completeSession(s, etags);
          }
          await dropSessionState(s);
        },

        async abort(_dir, _name, uploadId) {
          const s = await ctx.state.get<Session>(`up:${uploadId}`);
          if (!s) return;
          if (s.type !== "empty") await deleteSession(s);
          await dropSessionState(s);
        },
      },
    };
    return driver;
  },
});
