/**
 * 豆包云盘 (new, Feishu-backed "aispace") driver, ported from OpenList drivers/doubao_new. Id-based:
 * object ids are Feishu `node_token`s; the file's `obj_token` is kept in `extra`.
 *
 * Auth: the www.doubao.com web cookie carries `LARK_SUITE_ACCESS_TOKEN` (a DPoP-bound JWT),
 * `LARK_SUITE_DPOP` (a static DPoP proof) and `feishu_dpop_keypair` (the browser's encrypted
 * ES256 key). With the key secret the driver signs a fresh DPoP proof per request; with all
 * the "biz auth" fields filled in it also renews the access token and saves it back into the cookie.
 *
 * Uploads: the upload protocol registers every block's SHA-256 and Adler-32 before any data is
 * sent, so `put` buffers the whole file (Workers request bodies are capped at ~100 MB anyway).
 */
import { chunkStream, DriverError, defineDriver, errorFromStatus, mimeFromName, digest, toBase64, toHex, type Driver, type Obj } from "@cf-pan/sdk";
import {
  generateDPoPKey,
  generateDPoPToken,
  getCookie,
  jwtNeedsRefresh,
  normalizeDPoPURL,
  parseEncryptedDPoPKeyPair,
  parseJWTPayload,
  setCookie,
  trimTokenScheme,
  type DPoPKey,
} from "./auth";

interface Config {
  rootFolderId: string;
  cookie: string;
  appId: string;
  dpopKeySecret: string;
  authClientId: string;
  authClientType: string;
  authScope: string;
  authSdkSource: string;
  authSdkVersion: string;
  shareLink: boolean;
  ignoreJwtCheck: boolean;
}

const BASE = "https://my.feishu.cn";
const STREAM = "https://internal-api-drive-stream.feishu.cn";
const DOUBAO = "https://www.doubao.com";
const UA = "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const OBJ_TYPES = ["124", "0", "12", "30", "123", "22"];
const AUTH_AHEAD = 120;
const DPOP_AHEAD = 5;
const MAX_MERGE_BLOCKS = 20;
const MAX_MERGE_BYTES = 16 * 1024 * 1024;

interface Node {
  token?: string;
  node_token?: string;
  obj_token?: string;
  name: string;
  type: number;
  node_type?: number;
  create_time?: number;
  edit_time?: number;
  url?: string;
  extra?: { size?: string };
}

interface BaseResp {
  code?: number;
  msg?: string;
  message?: string;
  data?: any;
}

interface Block {
  hash: string;
  seq: number;
  size: number;
  checksum: string;
  isUploaded: boolean;
}

const commonHeaders = (accept = "*/*"): Record<string, string> => ({
  accept,
  origin: DOUBAO,
  referer: DOUBAO + "/",
  "user-agent": UA,
});

function adler32(data: Uint8Array): string {
  let a = 1;
  let b = 0;
  const NMAX = 5552;
  for (let i = 0; i < data.length; ) {
    const end = Math.min(i + NMAX, data.length);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return String(((b << 16) | a) >>> 0);
}

export default defineDriver<Config>({
  manifest: {
    name: "doubao-new",
    displayName: "豆包 (新版)",
    version: "1.0.0",
    sdk: 1,
    description: "Doubao cloud drive (Feishu-backed aispace) via the web API with DPoP auth.",
    openlist: ["DoubaoNew"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "rootFolderId", label: "Root folder ID", type: "string", default: "", help: "Folder node token; empty = drive root." },
      {
        key: "cookie",
        label: "Cookie",
        type: "password",
        required: true,
        help: "Web cookie from www.doubao.com (DevTools → Application → Cookies). Must contain LARK_SUITE_ACCESS_TOKEN and LARK_SUITE_DPOP; include feishu_dpop_keypair for automatic DPoP signing.",
      },
      { key: "appId", label: "App ID", type: "string", required: true, default: "497858", help: "Doubao App ID" },
      { key: "dpopKeySecret", label: "DPoP key secret", type: "password", help: "Secret used to decrypt feishu_dpop_keypair (generates DPoP proofs per request)." },
      { key: "authClientId", label: "Auth client ID", type: "string", help: "Doubao biz auth client_id (needed to renew the access token)." },
      { key: "authClientType", label: "Auth client type", type: "string", help: "Doubao biz auth client_type" },
      { key: "authScope", label: "Auth scope", type: "string", help: "Doubao biz auth scope" },
      { key: "authSdkSource", label: "Auth SDK source", type: "string", help: "Doubao biz auth account_sdk_source" },
      { key: "authSdkVersion", label: "Auth SDK version", type: "string", help: "Doubao biz auth sdk_version" },
      { key: "shareLink", label: "Use share link", type: "boolean", default: false, help: "Make files link-shared and download with an anonymous token (requires all auth fields)." },
      { key: "ignoreJwtCheck", label: "Ignore JWT check", type: "boolean", default: false, help: "Skip the static DPoP expiry check (for clock skew)." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const cookieVal = (name: string) => getCookie((c.cookie ?? "").trim(), name).trim();

    let keyPromise: Promise<DPoPKey | null> | null = null;
    /** The browser's DPoP key, decrypted once per instance (PBKDF2 with 100k rounds is costly). */
    function dpopKey(): Promise<DPoPKey | null> {
      keyPromise ??= (async () => {
        const raw = cookieVal("feishu_dpop_keypair");
        if (!raw || !c.dpopKeySecret) return null;
        try {
          return await parseEncryptedDPoPKeyPair(raw, c.dpopKeySecret);
        } catch (e) {
          ctx.log.warn(`doubao-new: cannot decrypt feishu_dpop_keypair: ${e instanceof Error ? e.message : String(e)}`);
          return null;
        }
      })();
      return keyPromise;
    }

    const authFieldsComplete = () =>
      !!(c.dpopKeySecret && c.authClientId && c.authClientType && c.authScope && c.authSdkSource && c.authSdkVersion);

    const currentAuth = () => trimTokenScheme(cookieVal("LARK_SUITE_ACCESS_TOKEN"));
    const authHeader = () => {
      const a = currentAuth();
      return a ? `DPoP ${a}` : "";
    };

    async function dpopFor(method: string, url: string): Promise<string> {
      const key = await dpopKey();
      if (key) return generateDPoPToken(key, method.toUpperCase(), normalizeDPoPURL(url));
      const stat = cookieVal("LARK_SUITE_DPOP");
      if (!stat) return "";
      if (!c.ignoreJwtCheck) {
        const p = parseJWTPayload(stat);
        if (p?.exp && p.exp > 0 && p.exp <= Math.floor(Date.now() / 1000) + DPOP_AHEAD)
          throw new DriverError("UNAUTHORIZED", "static DPoP token expired; set the DPoP key secret (and keep feishu_dpop_keypair in the cookie) for automatic signing");
      }
      return stat;
    }

    async function bizAuth(dpop: string, isPublic: boolean): Promise<string> {
      const u = new URL(DOUBAO + (isPublic ? "/passport/anonymity_user/biz_auth/" : "/passport/user/biz_auth/"));
      u.searchParams.set("aid", c.appId);
      u.searchParams.set("account_sdk_source", c.authSdkSource);
      u.searchParams.set("sdk_version", c.authSdkVersion);
      const headers: Record<string, string> = {
        ...commonHeaders("application/json, text/javascript"),
        "content-type": "application/x-www-form-urlencoded",
      };
      if (!isPublic) {
        if (c.cookie) {
          headers.cookie = c.cookie.trim();
          const csrf = cookieVal("passport_csrf_token");
          if (csrf) headers["x-tt-passport-csrf-token"] = csrf;
        }
        const old = authHeader();
        if (old) headers.authorization = old;
      }
      if (dpop) headers.dpop = dpop;
      const body = new URLSearchParams({ client_id: c.authClientId, client_type: c.authClientType, scope: c.authScope, d_pop: dpop });
      const res = await ctx.fetch(u.toString(), { method: "POST", headers, body: body.toString() });
      const d = (await res.json().catch(() => ({}))) as { message?: string; data?: { access_token?: string; description?: string } };
      if (d.message !== "success" || !d.data?.access_token)
        throw new DriverError("UNAUTHORIZED", `biz auth failed: ${d.message ?? `HTTP ${res.status}`} ${d.data?.description ?? ""}`.trim());
      return d.data.access_token;
    }

    let refreshing: Promise<string> | null = null;
    /** `resolveAuthorizationForRequest`: renew the access token when (nearly) expired and renewal is configured. */
    async function authorizationFor(method: string, url: string, force = false): Promise<string> {
      if (!force && !jwtNeedsRefresh(currentAuth(), AUTH_AHEAD)) return authHeader();
      if (!(c.cookie ?? "").trim() || !authFieldsComplete() || !(await dpopKey())) return authHeader();
      refreshing ??= (async () => {
        try {
          const proof = await dpopFor(method, url);
          if (!proof) return authHeader();
          const token = trimTokenScheme(await bizAuth(proof, false));
          await ctx.saveConfig({ cookie: setCookie(c.cookie.trim(), "LARK_SUITE_ACCESS_TOKEN", token) });
          return `DPoP ${token}`;
        } catch (e) {
          const old = authHeader();
          if (old) return old;
          throw e;
        }
      })().finally(() => (refreshing = null));
      return refreshing;
    }

    const canRenew = () => authFieldsComplete() && !!cookieVal("feishu_dpop_keypair");

    async function authHeaders(method: string, url: string, force: boolean): Promise<Record<string, string>> {
      const h: Record<string, string> = {};
      const auth = await authorizationFor(method, url, force);
      if (auth) h.authorization = auth;
      const dpop = await dpopFor(method, url);
      if (dpop) h.dpop = dpop;
      return h;
    }

    /** Anonymous token for share-link downloads (`resolveAuthorizationForPublic`), cached in ctx.state. */
    async function publicAuth(): Promise<{ dpop: string; auth: string }> {
      const cached = await ctx.state.get<{ dpop: string; auth: string }>("public_auth");
      if (cached && !jwtNeedsRefresh(cached.auth, AUTH_AHEAD)) return { dpop: cached.dpop, auth: `DPoP ${cached.auth}` };
      if (!authFieldsComplete()) throw new DriverError("INVALID_CONFIG", "share link mode needs every auth field filled in");
      const proof = await generateDPoPToken(await generateDPoPKey());
      const auth = await bizAuth(proof, true);
      const exp = parseJWTPayload(auth)?.exp;
      const ttl = exp ? Math.max(60, exp - Math.floor(Date.now() / 1000) - AUTH_AHEAD) : 86400;
      await ctx.state.set("public_auth", { dpop: proof, auth }, ttl);
      return { dpop: proof, auth: `DPoP ${auth}` };
    }

    function checkBody(res: Response, text: string, what: string): BaseResp {
      let d: BaseResp;
      try {
        d = JSON.parse(text) as BaseResp;
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, `${what}: ${text.slice(0, 200) || res.statusText}`);
      }
      if (d.code && d.code !== 0) {
        const msg = `${what}: API error (code: ${d.code}): ${d.msg || d.message || ""}`;
        if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 429) throw errorFromStatus(res.status, msg);
        throw new DriverError("UPSTREAM", msg);
      }
      return d;
    }

    const isCsrfError = (res: Response, text: string) => !!text && (text.toLowerCase().includes("csrf token error") || res.status === 403);
    const csrfFromResponse = (res: Response) => {
      for (const sc of res.headers.getSetCookie()) {
        const v = getCookie(sc.split(";")[0], "_csrf_token");
        if (v) return v;
      }
      return "";
    };

    interface SendOpts {
      method: "GET" | "POST";
      /** Full URL to fetch. */
      url: string;
      /** URL the DPoP proof is bound to (Go signs the path without resty-added query params). */
      htu?: string;
      headers?: Record<string, string>;
      body?: BodyInit;
      /** Retry once with `x-csrftoken` on a CSRF failure (`doRequestWithCsrf`). */
      csrf?: boolean;
      /** Don't treat `code != 0` as an error (caller inspects it). */
      raw?: boolean;
    }

    /** Signed request with one forced token renewal on 401 and an optional CSRF retry. */
    async function send(o: SendOpts): Promise<{ res: Response; text: string; data: BaseResp }> {
      const htu = o.htu ?? o.url;
      let csrf = "";
      for (let attempt = 0; ; attempt++) {
        const force = attempt > 0 && !csrf;
        const headers: Record<string, string> = { ...o.headers, ...(await authHeaders(o.method, htu, force)) };
        if (csrf) {
          headers["x-csrftoken"] = csrf;
          headers.cookie = `_csrf_token=${csrf}`;
        }
        const res = await ctx.fetch(o.url, { method: o.method, headers, body: o.body });
        const text = await res.text();
        if (attempt === 0 && o.csrf && isCsrfError(res, text)) {
          csrf = csrfFromResponse(res);
          if (csrf) continue;
        }
        if (attempt === 0 && res.status === 401 && canRenew()) continue;
        if (o.raw) {
          let data: BaseResp = {};
          try {
            data = JSON.parse(text);
          } catch {
            throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 200) || res.statusText);
          }
          return { res, text, data };
        }
        return { res, text, data: checkBody(res, text, new URL(o.url).pathname) };
      }
    }

    /** `d.request`: my.feishu.cn API call. */
    async function api(method: "GET" | "POST", path: string, opts: { query?: URLSearchParams; json?: unknown; form?: URLSearchParams; headers?: Record<string, string>; csrf?: boolean; accept?: string } = {}) {
      const url = BASE + path + (opts.query ? `?${opts.query}` : "");
      const headers: Record<string, string> = { ...commonHeaders(opts.accept), ...opts.headers };
      let body: string | undefined;
      if (opts.json !== undefined) {
        headers["content-type"] = "application/json";
        body = JSON.stringify(opts.json);
      } else if (opts.form) {
        headers["content-type"] = "application/x-www-form-urlencoded";
        body = opts.form.toString();
      }
      return (await send({ method, url, htu: BASE + path, headers, body, csrf: opts.csrf })).data;
    }

    const toObj = (n: Node): Obj => {
      const isDir = n.type === 0;
      const size = Number.parseInt(n.extra?.size ?? "", 10);
      return {
        id: n.node_token!,
        name: n.name,
        size: Number.isFinite(size) ? size : 0,
        isDir,
        modified: n.edit_time ? n.edit_time * 1000 : undefined,
        created: n.create_time ? n.create_time * 1000 : undefined,
        mime: isDir ? undefined : mimeFromName(n.name),
        extra: { objToken: n.obj_token, objType: n.type, nodeType: n.node_type, url: n.url },
      };
    };

    const need = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };
    const objToken = (o: Obj) => (o.extra?.objToken as string | undefined) || "";

    const uploadQuery = () => new URLSearchParams({ shouldBypassScsDialog: "true", doubao_storage: "imagex_other", doubao_app_id: c.appId });
    const uploadHeaders = (command: string) => ({ "x-command": command, "rpc-persist-doubao-pan": "true", "cache-control": "no-cache", pragma: "no-cache" });

    async function waitTask(taskId: string) {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 120; attempt++) {
        if (attempt > 0) await new Promise((r) => setTimeout(r, 1000));
        try {
          const d = await api("GET", "/space/api/explorer/v2/task/", { query: new URLSearchParams({ task_id: taskId }), accept: "application/json, text/plain, */*" });
          if (d.data?.is_fail) throw new DriverError("UPSTREAM", `remove task failed: ${taskId}`);
          if (d.data?.is_finish) return;
        } catch (e) {
          if (e instanceof DriverError && e.detail.startsWith("remove task failed")) throw e;
          lastErr = e;
        }
      }
      throw lastErr ?? new DriverError("UPSTREAM", `remove task timed out: ${taskId}`);
    }

    async function uploadBlockV3(uploadId: string, seq: number, checksum: string, data: Uint8Array<ArrayBuffer>) {
      const q = new URLSearchParams({
        shouldBypassScsDialog: "true",
        upload_id: uploadId,
        seq: String(seq),
        size: String(data.length),
        checksum,
        mount_point: "explorer",
        doubao_storage: "imagex_other",
        doubao_app_id: c.appId,
      });
      const url = `${STREAM}/space/api/box/stream/upload/v3/block/?${q}`;
      const fd = new FormData();
      fd.append("upload_id", uploadId);
      fd.append("size", String(data.length));
      fd.append("file", new Blob([data], { type: "application/octet-stream" }), "blob");
      await send({
        method: "POST",
        url,
        headers: { ...commonHeaders(), "rpc-persist-doubao-pan": "true", "x-block-seq": String(seq), "x-block-checksum": checksum },
        body: fd,
      });
    }

    /** `mergeUploadBlocks`, with the v3 per-block fallback on HTTP 400 / code 2. */
    async function mergeBlocks(uploadId: string, blockSize: number, group: { seq: number; checksum: string; data: Uint8Array<ArrayBuffer> }[]) {
      const q = new URLSearchParams({ shouldBypassScsDialog: "true", upload_id: uploadId, mount_point: "explorer", doubao_storage: "imagex_other", doubao_app_id: c.appId });
      const url = `${STREAM}/space/api/box/stream/upload/merge_block/?${q}`;
      const reqId = toHex(crypto.getRandomValues(new Uint8Array(16)));
      const { res, data } = await send({
        method: "POST",
        url,
        raw: true,
        headers: {
          ...commonHeaders("application/json, text/plain, */*"),
          "rpc-persist-doubao-pan": "true",
          "content-type": "application/octet-stream",
          "x-block-list-checksum": group.map((g) => g.checksum).join(","),
          "x-seq-list": group.map((g) => g.seq).join(","),
          "x-block-origin-size": String(blockSize),
          "x-command": "space.api.box.stream.upload.merge_block",
          "x-csrftoken": "",
          "x-request-id": reqId,
        },
        body: new Blob(group.map((g) => g.data)),
      });
      if (data.code && data.code !== 0) {
        if (res.status === 400 && data.code === 2) {
          for (const g of group) await uploadBlockV3(uploadId, g.seq, g.checksum, g.data);
          return;
        }
        throw new DriverError("UPSTREAM", `merge blocks: API error (code: ${data.code}): ${data.msg || data.message || ""}`);
      }
      const ok = new Set<number>(data.data?.success_seq_list ?? []);
      for (const g of group) if (!ok.has(g.seq)) throw new DriverError("UPSTREAM", `merge blocks missing seq ${g.seq}`);
    }

    async function readBlocks(stream: ReadableStream<Uint8Array>, size: number, blockSize: number, known: Uint8Array<ArrayBuffer> | null) {
      const blocks: Uint8Array<ArrayBuffer>[] = [];
      if (known) {
        for (let off = 0; off < known.length; off += blockSize) blocks.push(known.subarray(off, off + blockSize));
      } else {
        for await (const chunk of chunkStream(stream, blockSize)) blocks.push(chunk);
      }
      const total = blocks.reduce((n, b) => n + b.length, 0);
      if (total !== size) throw new DriverError("UPSTREAM", `upload stream ended early (${total}/${size} bytes)`);
      return blocks;
    }

    const driver: Driver = {
      async init() {
        if (!currentAuth()) throw new DriverError("INVALID_CONFIG", "cookie has no LARK_SUITE_ACCESS_TOKEN");
        await dpopKey();
      },

      async root() {
        return { id: c.rootFolderId || "", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const parent = dir.id ?? "";
        const out: Obj[] = [];
        let lastLabel = "";
        for (let page = 0; page < 100; page++) {
          const q = new URLSearchParams();
          for (const t of OBJ_TYPES) q.append("obj_type", t);
          q.set("length", "50");
          q.set("rank", "0");
          q.set("asc", "0");
          q.set("min_length", "40");
          q.set("thumbnail_width", "1028");
          q.set("thumbnail_height", "1028");
          q.set("thumbnail_policy", "4");
          if (parent) q.set("token", parent);
          if (lastLabel) q.set("last_label", lastLabel);
          const d = (await api("GET", "/space/api/explorer/doubao/children/list/", { query: q })).data ?? {};
          const nodes: Record<string, Node> = d.entities?.nodes ?? {};
          const list: Node[] = d.node_list?.length ? (d.node_list as string[]).map((t) => nodes[t]).filter(Boolean) : Object.values(nodes);
          for (const n of list) {
            if (!n.node_token || !n.obj_token) continue;
            if (n.type === 0 && n.node_token === parent) continue;
            out.push(toObj(n));
          }
          if (!d.has_more || !d.last_label || d.last_label === lastLabel) break;
          lastLabel = d.last_label;
        }
        return out;
      },

      async link(file) {
        if (file.isDir) throw new DriverError("NOT_SUPPORTED", "link is directory");
        const token = objToken(file);
        if (!token) throw new DriverError("INTERNAL", "missing obj_token");
        const base = `${STREAM}/space/api/box/stream/download/all/${token}/`;
        let auth: string;
        let dpop: string;
        if (c.shareLink) {
          await api("POST", "/space/api/suite/permission/public/update.v5/", {
            json: { external_access_entity: 1, link_share_entity: 4, token, type: file.extra?.objType ?? 0 },
            accept: "application/json, text/plain, */*",
            csrf: true,
          });
          ({ dpop, auth } = await publicAuth());
        } else {
          auth = await authorizationFor("GET", base);
          dpop = await dpopFor("GET", base);
        }
        if (!auth || !dpop) throw new DriverError("UNAUTHORIZED", "missing authorization or dpop");
        const q = new URLSearchParams({ authorization: auth, dpop });
        return {
          url: `${base}?${q}`,
          headers: { referer: DOUBAO + "/", "user-agent": UA },
          // A signed DPoP proof is only valid for 15 seconds.
          expiresAt: Date.now() + 15_000,
        };
      },

      async mkdir(parent, name) {
        const form = new URLSearchParams({ name, source: "0" });
        if (parent.id) form.set("parent_token", parent.id);
        const d = (await api("POST", "/space/api/explorer/v2/create/folder/", { form, csrf: true })).data ?? {};
        const nodes: Record<string, Node> = d.entities?.nodes ?? {};
        let node: Node | undefined = d.node_list?.length ? nodes[d.node_list[0]] : undefined;
        if (!node?.token) node = Object.values(nodes)[0] ?? node;
        if (!node || (!node.token && !node.obj_token && !node.node_token)) throw new DriverError("UPSTREAM", "create folder failed: empty response");
        node.node_token ||= node.token || node.obj_token;
        node.obj_token ||= node.token;
        return toObj({ ...node, type: 0, name: node.name || name });
      },

      async rename(obj, newName) {
        if (obj.isDir) {
          await api("POST", "/space/api/explorer/v2/rename/", { form: new URLSearchParams({ token: need(obj), name: newName }), csrf: true });
        } else {
          await api("POST", "/space/api/box/file/update_info/", { json: { file_token: objToken(obj) || need(obj), name: newName } });
        }
      },

      async move(obj, dstDir) {
        const form = new URLSearchParams({ src_token: need(obj) });
        if (dstDir.id) form.set("dest_token", dstDir.id);
        await api("POST", "/space/api/explorer/v2/move/", { form, csrf: true });
      },

      async remove(obj) {
        const d = await api("POST", "/space/api/explorer/v3/remove/", {
          json: { tokens: [need(obj)], apply: 1 },
          accept: "application/json, text/plain, */*",
          csrf: true,
        });
        if (d.data?.task_id) await waitTask(d.data.task_id);
      },

      async put(dir, file) {
        let known: Uint8Array<ArrayBuffer> | null = null;
        let size = file.size;
        if (size < 0) {
          known = new Uint8Array(await new Response(file.stream).arrayBuffer());
          size = known.length;
        }
        if (size <= 0) throw new DriverError("NOT_SUPPORTED", "Doubao does not accept empty files");

        const prep = (
          await api("POST", "/space/api/box/upload/prepare/", {
            query: uploadQuery(),
            headers: uploadHeaders("space.api.box.upload.prepare"),
            json: { mount_point: "explorer", mount_node_token: dir.id ?? "", name: file.name, size, size_checker: true },
          })
        ).data as { block_size?: number; num_blocks?: number; upload_id?: string };
        const blockSize = Number(prep?.block_size ?? 0);
        if (!(blockSize > 0) || !prep.upload_id) throw new DriverError("UPSTREAM", "invalid upload prepare response");
        const uploadId = prep.upload_id;

        const data = await readBlocks(file.stream, size, blockSize, known);
        const blocks: Block[] = [];
        for (let seq = 0; seq < data.length; seq++) {
          const hash = toBase64(await digest("SHA-256", data[seq]));
          blocks.push({ hash, seq, size: data[seq].length, checksum: adler32(data[seq]), isUploaded: true });
        }

        const needed = (
          (
            await api("POST", "/space/api/box/upload/blocks/", {
              query: uploadQuery(),
              headers: uploadHeaders("space.api.box.upload.blocks"),
              json: { blocks, upload_id: uploadId, mount_point: "explorer" },
            })
          ).data?.needed_upload_blocks ?? []
        ) as { seq: number; size: number; checksum: string }[];
        needed.sort((a, b) => a.seq - b.seq);

        let group: { seq: number; checksum: string; data: Uint8Array<ArrayBuffer> }[] = [];
        let groupBytes = 0;
        for (const item of needed) {
          const blk = blocks[item.seq];
          if (!blk) throw new DriverError("UPSTREAM", `missing block meta for seq ${item.seq}`);
          if (!(item.size > 0) || item.size !== blk.size) throw new DriverError("UPSTREAM", `invalid block size from needed list: seq=${item.seq} size=${item.size}`);
          if (item.checksum !== blk.checksum) throw new DriverError("UPSTREAM", `block checksum mismatch: seq=${item.seq}`);
          if (group.length && (group.length >= MAX_MERGE_BLOCKS || groupBytes + blk.size > MAX_MERGE_BYTES)) {
            await mergeBlocks(uploadId, blockSize, group);
            group = [];
            groupBytes = 0;
          }
          group.push({ seq: item.seq, checksum: item.checksum, data: data[item.seq] });
          groupBytes += blk.size;
        }
        if (group.length) await mergeBlocks(uploadId, blockSize, group);

        const fin = (
          await api("POST", "/space/api/box/upload/finish/", {
            query: uploadQuery(),
            headers: { ...uploadHeaders("space.api.box.upload.finish"), "biz-scene": "file_upload", "biz-ua-type": "Web" },
            json: { upload_id: uploadId, num_blocks: prep.num_blocks && prep.num_blocks > 0 ? prep.num_blocks : blocks.length, mount_point: "explorer", push_open_history_record: 1 },
          })
        ).data as { file_token?: string; extra?: { node_token?: string } };
        const now = Date.now();
        return {
          id: fin?.extra?.node_token || fin?.file_token || "",
          name: file.name,
          size,
          isDir: false,
          modified: now,
          created: now,
          mime: mimeFromName(file.name),
          extra: { objToken: fin?.file_token },
        };
      },
    };
    return driver;
  },
});
