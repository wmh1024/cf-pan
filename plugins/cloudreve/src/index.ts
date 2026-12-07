/**
 * Cloudreve V3 driver (`/api/v3`). Path-based listing, id-based object operations.
 *
 * Auth: a `cloudreve-session` cookie, either given directly or obtained by logging in with
 * username/password. Rotated session cookies are kept in `ctx.state`.
 *
 * Uploads follow the storage policy of the target directory, as OpenList does:
 * local (本机), remote (从机), OneDrive and S3. Other policy types are rejected.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  encodePath,
  errorFromStatus,
  joinPath,
  dirname,
  mimeFromName,
  normalizePath,
  sizedBody,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";

interface Config {
  address: string;
  rootFolderPath: string;
  username: string;
  password: string;
  cookie: string;
  customUA: string;
  enableThumbAndFolderSize: boolean;
}

interface Resp<T = unknown> {
  code: number;
  msg: string;
  data: T;
}

interface Policy {
  id: string;
  name: string;
  type: string;
}

interface UploadInfo {
  sessionID: string;
  chunkSize: number;
  expires: number;
  uploadURLs?: string[];
  credential?: string;
  completeURL?: string;
}

interface CrObject {
  id: string;
  name: string;
  path: string;
  pic: string;
  size: number;
  type: string;
  date: string;
  create_date: string;
}

interface DirectoryResp {
  parent: string;
  objects: CrObject[] | null;
  policy: Policy;
}

/** Upload session state kept between multipart calls. */
interface Session extends UploadInfo {
  policy: string;
  size: number;
}

const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const LOGIN_PATH = "/user/session";
const SUPPORTED_POLICIES = ["local", "remote", "onedrive", "s3"];

export default defineDriver<Config>({
  manifest: {
    name: "cloudreve",
    displayName: "Cloudreve",
    version: "1.0.0",
    sdk: 1,
    description: "Cloudreve V3 server (/api/v3).",
    openlist: ["Cloudreve"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "address", label: "Address", type: "url", required: true, placeholder: "https://cloudreve.example.com" },
      { key: "rootFolderPath", label: "Root folder path", type: "string", default: "/" },
      { key: "username", label: "Username", type: "string" },
      { key: "password", label: "Password", type: "password" },
      {
        key: "cookie",
        label: "Cookie",
        type: "password",
        help: "Value of the `cloudreve-session` cookie. Required when the site's login needs a captcha; otherwise username/password is enough.",
      },
      { key: "customUA", label: "Custom User-Agent", type: "string" },
      {
        key: "enableThumbAndFolderSize",
        label: "Enable thumbnails and folder size",
        type: "boolean",
        default: false,
        help: "Costs one extra request per entry when listing.",
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const address = (c.address ?? "").trim().replace(/\/+$/, "");
    if (!address) throw new DriverError("INVALID_CONFIG", "address is required");
    const rootPath = normalizePath(c.rootFolderPath || "/");
    const ua = () => c.customUA || DEFAULT_UA;
    const hasCreds = () => !!(c.username && c.password);

    // --- session cookie -----------------------------------------------------------------
    // State remembers which configured cookie it was derived from, so editing the cookie
    // in the mount config takes effect.
    const SESSION_KEY = "session";
    let loginInflight: Promise<void> | null = null;

    async function getCookie(): Promise<string> {
      const s = await ctx.state.get<{ base: string; value: string }>(SESSION_KEY);
      if (s && s.base === (c.cookie ?? "")) return s.value;
      return c.cookie ?? "";
    }
    const setCookie = (value: string) => ctx.state.set(SESSION_KEY, { base: c.cookie ?? "", value });

    function sessionFrom(res: Response): string | undefined {
      for (const sc of res.headers.getSetCookie()) {
        const m = /^\s*cloudreve-session=([^;]*)/.exec(sc);
        if (m) return m[1];
      }
      return undefined;
    }

    function codeError(code: number, msg: string): DriverError {
      const m = msg || `code ${code}`;
      if (code === 401) return new DriverError("UNAUTHORIZED", m);
      if (code === 403) return new DriverError("FORBIDDEN", m);
      if (code === 404 || code === 40016) return new DriverError("NOT_FOUND", m);
      if (code === 409 || code === 40004) return new DriverError("ALREADY_EXISTS", m);
      return new DriverError("UPSTREAM", m);
    }

    /**
     * Call `/api/v3<path>`. Re-logs in once on code 401 when credentials are configured and the
     * body can be resent (`retryAuth`).
     */
    async function request<T = unknown>(
      method: string,
      path: string,
      opts: { json?: unknown; body?: BodyInit; headers?: Record<string, string>; retryAuth?: boolean } = {},
    ): Promise<T> {
      const retryAuth = opts.retryAuth !== false;
      for (let attempt = 0; ; attempt++) {
        const headers: Record<string, string> = {
          cookie: "cloudreve-session=" + (await getCookie()),
          accept: "application/json, text/plain, */*",
          "user-agent": ua(),
          ...opts.headers,
        };
        let body = opts.body;
        if (opts.json !== undefined) {
          headers["content-type"] = "application/json";
          body = JSON.stringify(opts.json);
        }
        const res = await ctx.fetch(address + "/api/v3" + path, { method, headers, body });
        const text = await res.text();
        if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300) || res.statusText);
        let r: Resp<T>;
        try {
          r = JSON.parse(text) as Resp<T>;
        } catch {
          throw new DriverError("UPSTREAM", `invalid response from ${path}`);
        }
        if (r.code !== 0) {
          if (r.code === 401 && path !== LOGIN_PATH && attempt === 0 && retryAuth && hasCreds()) {
            await login();
            continue;
          }
          throw codeError(r.code, r.msg);
        }
        const sess = sessionFrom(res);
        if (sess) await setCookie(sess);
        return r.data;
      }
    }

    function login(): Promise<void> {
      loginInflight ??= (async () => {
        if (!hasCreds()) throw new DriverError("UNAUTHORIZED", "session expired and no username/password configured");
        const site = await request<{ loginCaptcha?: boolean }>("GET", "/site/config");
        if (site?.loginCaptcha)
          throw new DriverError("UNAUTHORIZED", "this site requires a login captcha; set the Cookie field (cloudreve-session) instead");
        await request("POST", LOGIN_PATH, { json: { username: c.username, Password: c.password, captchaCode: "" } });
      })().finally(() => (loginInflight = null));
      return loginInflight;
    }

    // --- helpers --------------------------------------------------------------------------
    const full = (o: Obj) => joinPath(rootPath, o.path ?? "/");
    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };
    const convertSrc = (o: Obj) => ({ dirs: o.isDir ? [id(o)] : [], items: o.isDir ? [] : [id(o)] });
    const getDirectory = (p: string) => request<DirectoryResp>("GET", "/directory" + encodePath(p));

    async function thumb(fileId: string): Promise<string | undefined> {
      const res = await ctx.fetch(`${address}/api/v3/file/thumb/${encodeURIComponent(fileId)}`, {
        redirect: "manual",
        headers: {
          cookie: "cloudreve-session=" + (await getCookie()),
          accept: "image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
          "user-agent": ua(),
        },
      });
      await res.body?.cancel();
      const loc = res.headers.get("location");
      if (!loc) return undefined;
      return loc.startsWith("/") ? address + loc : loc;
    }

    async function toObj(f: CrObject): Promise<Obj> {
      const isDir = f.type === "dir";
      let size = f.size;
      let thumbUrl: string | undefined;
      if (c.enableThumbAndFolderSize) {
        if (isDir) {
          const p = await request<{ size: number }>("GET", `/object/property/${encodeURIComponent(f.id)}?is_folder=true`);
          size = p?.size ?? 0;
        } else {
          thumbUrl = await thumb(f.id);
        }
      }
      return {
        id: f.id,
        name: f.name,
        size: size ?? 0,
        isDir,
        modified: f.date ? Date.parse(f.date) : undefined,
        created: f.create_date ? Date.parse(f.create_date) : undefined,
        mime: isDir ? undefined : mimeFromName(f.name),
        thumb: thumbUrl,
      };
    }

    // --- upload ---------------------------------------------------------------------------
    async function createSession(dir: Obj, name: string, size: number): Promise<Session> {
      const dirPath = full(dir);
      const r = await getDirectory(dirPath);
      const policy = r.policy?.type ?? "";
      if (!SUPPORTED_POLICIES.includes(policy))
        throw new DriverError("NOT_SUPPORTED", `upload to storage policy "${policy}" is not supported`);
      const u = await request<UploadInfo>("PUT", "/file/upload", {
        json: { path: dirPath, size, name, policy_id: r.policy.id, last_modified: Date.now() },
      });
      const chunkSize = u.chunkSize > 0 ? u.chunkSize : Math.max(size, 1);
      return { ...u, chunkSize, policy, size };
    }

    const deleteSession = (sessionID: string) =>
      request("DELETE", "/file/upload/" + encodeURIComponent(sessionID)).catch(() => undefined);

    async function readResp(res: Response, what: string) {
      const text = await res.text();
      if (res.status !== 200) throw errorFromStatus(res.status, `${what}: ${text.slice(0, 300)}`);
      let r: Resp;
      try {
        r = JSON.parse(text) as Resp;
      } catch {
        throw new DriverError("UPSTREAM", `${what}: invalid response`);
      }
      if (r.code !== 0) throw codeError(r.code, r.msg);
    }

    /**
     * Upload chunk `index` (0-based). `body` is either a buffered chunk (may be retried) or a
     * single-use stream. Returns the S3 ETag, or "" for other policies.
     */
    async function uploadChunk(s: Session, index: number, body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>, size: number): Promise<string> {
      const buffered = body instanceof Uint8Array;
      const once = async (): Promise<string> => {
        const payload = buffered ? (body as Uint8Array<ArrayBuffer>) : (await sizedBody(body as ReadableStream<Uint8Array>, size)).body;
        switch (s.policy) {
          case "local":
            await request("POST", `/file/upload/${encodeURIComponent(s.sessionID)}/${index}`, {
              body: payload,
              headers: { "content-type": "application/octet-stream" },
              retryAuth: buffered,
            });
            return "";
          case "remote": {
            const res = await ctx.fetch(`${s.uploadURLs![0]}?chunk=${index}`, {
              method: "POST",
              body: payload,
              headers: { authorization: s.credential ?? "", "user-agent": ua() },
            });
            await readResp(res, "slave upload");
            return "";
          }
          case "onedrive": {
            const start = index * s.chunkSize;
            const res = await ctx.fetch(s.uploadURLs![0], {
              method: "PUT",
              body: payload,
              headers: { "content-range": `bytes ${start}-${start + size - 1}/${s.size}`, "user-agent": ua() },
            });
            const text = await res.text();
            if (res.status !== 200 && res.status !== 201 && res.status !== 202)
              throw errorFromStatus(res.status, `onedrive upload: ${text.slice(0, 300)}`);
            return "";
          }
          case "s3": {
            const url = s.uploadURLs?.[index];
            if (!url) throw new DriverError("UPSTREAM", `no upload URL for part ${index + 1}`);
            const res = await ctx.fetch(url, { method: "PUT", body: payload, headers: { "user-agent": ua() } });
            const etag = res.headers.get("etag");
            await res.body?.cancel();
            if (res.status !== 200) throw errorFromStatus(res.status, `s3 upload: HTTP ${res.status}`);
            if (!etag) throw new DriverError("UPSTREAM", "failed to get ETag from header");
            return etag;
          }
        }
        throw new DriverError("NOT_SUPPORTED", `storage policy "${s.policy}"`);
      };
      if (!buffered) return once();
      // OpenList retries each chunk 3 times with back-off; only possible for buffered chunks.
      for (let attempt = 1; ; attempt++) {
        try {
          return await once();
        } catch (e) {
          if (attempt >= 3 || (e instanceof DriverError && (e.code === "UNAUTHORIZED" || e.code === "FORBIDDEN" || e.code === "NOT_SUPPORTED"))) throw e;
          await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
        }
      }
    }

    async function finish(s: Session, etags: string[]) {
      if (s.policy === "onedrive") {
        await request("POST", "/callback/onedrive/finish/" + encodeURIComponent(s.sessionID), {
          body: "{}",
          headers: { "content-type": "application/json" },
        });
      } else if (s.policy === "s3") {
        const xml =
          "<CompleteMultipartUpload>" +
          etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${e}</ETag></Part>`).join("") +
          "</CompleteMultipartUpload>";
        if (!s.completeURL) throw new DriverError("UPSTREAM", "missing completeURL");
        const res = await ctx.fetch(s.completeURL, {
          method: "POST",
          body: xml,
          headers: { "content-type": "application/xml", "user-agent": ua() },
        });
        const text = await res.text();
        if (res.status !== 200) throw errorFromStatus(res.status, `s3 complete: ${text.slice(0, 300)}`);
        await request("GET", "/callback/s3/" + encodeURIComponent(s.sessionID));
      }
    }

    const stateKey = (uploadId: string) => "upload:" + uploadId;
    async function loadSession(uploadId: string): Promise<Session> {
      const s = await ctx.state.get<Session>(stateKey(uploadId));
      if (!s) throw new DriverError("NOT_FOUND", "upload session expired");
      return s;
    }

    const driver: Driver = {
      async init() {
        if (!(await getCookie())) {
          if (!hasCreds()) throw new DriverError("INVALID_CONFIG", "set either username/password or cookie");
          await login();
        }
      },

      async list(dir) {
        const r = await getDirectory(full(dir));
        return Promise.all((r.objects ?? []).map(toObj));
      },

      async link(file) {
        let url = await request<string>("PUT", "/file/download/" + encodeURIComponent(id(file)));
        if (url.startsWith("/api")) url = address + url;
        return { url, headers: { referer: address, "user-agent": ua() } };
      },

      async mkdir(parent, name) {
        await request("PUT", "/directory", { json: { path: joinPath(full(parent), name) } });
      },

      async rename(obj, newName) {
        await request("PATCH", "/object/rename", { json: { action: "rename", new_name: newName, src: convertSrc(obj) } });
      },

      async move(obj, dstDir) {
        await request("PATCH", "/object", {
          json: { action: "move", src_dir: dirname(full(obj)), dst: full(dstDir), src: convertSrc(obj) },
        });
      },

      async copy(obj, dstDir) {
        await request("POST", "/object/copy", { json: { src_dir: dirname(full(obj)), dst: full(dstDir), src: convertSrc(obj) } });
      },

      async remove(obj) {
        await request("DELETE", "/object", { json: convertSrc(obj) });
      },

      async put(dir, file) {
        let stream = file.stream;
        let size = file.size;
        if (size < 0) {
          const buf = await new Response(stream).arrayBuffer();
          size = buf.byteLength;
          stream = new Response(buf).body!;
        }
        if (size === 0) {
          await stream.cancel();
          await request("POST", "/file/create", { json: { path: joinPath(full(dir), file.name) } });
          return;
        }
        const s = await createSession(dir, file.name, size);
        try {
          const etags: string[] = [];
          let index = 0;
          for await (const chunk of chunkStream(stream, s.chunkSize)) {
            etags.push(await uploadChunk(s, index++, chunk, chunk.byteLength));
          }
          await finish(s, etags);
        } catch (e) {
          await deleteSession(s.sessionID);
          throw e;
        }
      },

      multipart: {
        async init(dir, name, size) {
          if (size <= 0) throw new DriverError("NOT_SUPPORTED", "multipart upload needs a known, non-zero size");
          const s = await createSession(dir, name, size);
          const ttl = s.expires > 0 ? Math.max(60, s.expires - Math.floor(Date.now() / 1000)) : 86400;
          await ctx.state.set(stateKey(s.sessionID), s, Math.min(ttl, 86400));
          return { uploadId: s.sessionID, partSize: s.chunkSize };
        },

        async part(_dir, _name, uploadId, partNumber, body, size) {
          const s = await loadSession(uploadId);
          return { etag: await uploadChunk(s, partNumber - 1, body, size) };
        },

        async complete(_dir, _name, uploadId, parts) {
          const s = await loadSession(uploadId);
          const etags = [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => p.etag);
          try {
            await finish(s, etags);
          } catch (e) {
            await deleteSession(s.sessionID);
            throw e;
          } finally {
            await ctx.state.delete(stateKey(uploadId));
          }
        },

        async abort(_dir, _name, uploadId) {
          await ctx.state.delete(stateKey(uploadId));
          await deleteSession(uploadId);
        },
      },
    };
    return driver;
  },
});
