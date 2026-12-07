/**
 * 豆包 (www.doubao.com AI space) driver, ported from OpenList `doubao`. Id-based, cookie auth.
 *
 * Downloads need the browser User-Agent, so links are proxied.
 *
 * Uploads go through ByteDance ImageX (files/images) or VOD (audio/video): `ApplyImageUpload` /
 * `ApplyUploadInner` signed with AWS-SigV4-style STS credentials, then the bytes are posted to the
 * returned TOS node with a CRC32 per request (≤1 MiB in one request, larger files in parts), then the
 * node is registered with `/samantha/aispace/upload_node`.
 */
import { chunkStream, DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";
import { crc32Hex } from "./crc32";
import { awsEncode, canonicalQuery, signHeaders, type StsCredentials } from "./sign";

interface Config {
  rootFolderId: string;
  cookie: string;
  downloadApi: "get_file_url" | "get_download_info";
  limitRate: number;
}

const BASE = "https://www.doubao.com";
const UA_NT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const UA = "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const MB = 1024 * 1024;
const DEFAULT_CHUNK = 5 * MB;
const MAX_ATTEMPTS = 3;

const DIRECTORY = 1, FILE = 2, IMAGE = 4, VIDEO = 6, AUDIO = 7;
const NODE_TYPE_NAME: Record<number, string> = {
  1: "directory", 2: "file", 3: "link", 4: "image", 5: "pages", 6: "video", 7: "audio", 8: "meeting_minutes",
};

type DataType = "file" | "image" | "video";

interface DbFile {
  id: string;
  name: string;
  key: string;
  node_type: number;
  size: number;
  parent_id: string;
  create_time: number;
  update_time: number;
}

interface AuthToken {
  access_key_id: string;
  secret_access_key: string;
  session_token: string;
  expired_time?: string;
}

interface UploadToken {
  alice: Record<"file" | "image", { service_id: string; upload_host: string; auth: AuthToken }>;
  samantha: { sts_token: AuthToken; upload_info: { video_host: string; space_name: string } };
}

interface StoreInfo {
  StoreUri: string;
  Auth: string;
}

interface UploadNode {
  Vid: string;
  StoreInfos: StoreInfo[];
  UploadHost: string;
  SessionKey: string;
}

interface UploadConfig {
  InnerUploadAddress: { UploadNodes: UploadNode[]; AdvanceOption?: { SliceSize?: number } };
}

/** Upload session persisted in ctx.state between multipart calls. */
interface Session {
  dataType: DataType;
  mime: string;
  size: number;
  uploadUrl: string;
  storeUri: string;
  auth: string;
  sessionKey: string;
  key: string;
  partSize: number;
  uploadId?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function dataTypeOf(mime: string): DataType {
  if (mime.startsWith("video/") || mime.startsWith("audio/")) return "video";
  if (mime.startsWith("image/")) return "image";
  return "file";
}

function randomString(): string {
  const cs = "0123456789abcdefghijklmnopqrstuvwxyz";
  const r = crypto.getRandomValues(new Uint8Array(11));
  return Array.from(r, (b) => cs[b % cs.length]).join("");
}

/** Go's `path.Ext`. */
function ext(name: string): string {
  const i = name.lastIndexOf(".");
  return i < 0 ? "" : name.slice(i);
}

async function retry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= MAX_ATTEMPTS || (e instanceof DriverError && (e.code === "UNAUTHORIZED" || e.code === "FORBIDDEN"))) throw e;
      await sleep(500 * 2 ** (i - 1) + Math.random() * 200);
    }
  }
}

export default defineDriver<Config>({
  manifest: {
    name: "doubao",
    displayName: "豆包",
    version: "1.0.0",
    sdk: 1,
    description: "Doubao (豆包) AI cloud space, via the web API with a browser cookie.",
    openlist: ["Doubao"],
    capabilities: { mkdir: true, rename: true, move: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
      {
        key: "cookie",
        label: "Cookie",
        type: "text",
        secret: true,
        required: true,
        help: "Copy the full `Cookie` request header from a logged-in www.doubao.com browser session (DevTools → Network).",
      },
      {
        key: "downloadApi",
        label: "Download API",
        type: "select",
        default: "get_file_url",
        options: [
          { label: "get_file_url", value: "get_file_url" },
          { label: "get_download_info", value: "get_download_info" },
        ],
      },
      { key: "limitRate", label: "Limit rate", type: "number", default: 2, help: "limit all api request rate ([limit]r/1s)" },
    ],
  },

  create(ctx) {
    const c = ctx.config;

    // Per-instance rate limiter (OpenList: rate.NewLimiter(limit, 1)).
    let nextSlot = 0;
    async function waitLimit() {
      const rate = Number(c.limitRate);
      if (!(rate > 0)) return;
      const now = Date.now();
      const at = Math.max(now, nextSlot);
      nextSlot = at + 1000 / rate;
      if (at > now) await sleep(at - now);
    }

    /** Call a www.doubao.com endpoint; non-zero `code` is an error. */
    async function request<T = any>(path: string, method: "GET" | "POST", body?: unknown): Promise<T> {
      const res = await ctx.fetch(BASE + path, {
        method,
        headers: { cookie: c.cookie, "user-agent": UA, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data: any;
      try {
        data = JSON.parse(text);
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300));
      }
      if (!res.ok) throw errorFromStatus(res.status, data?.message || data?.msg || text.slice(0, 300));
      const code = Number(data?.code ?? 0);
      if (code !== 0) {
        const msg = data?.error?.message || data?.message || data?.msg || "";
        throw new DriverError("UPSTREAM", `doubao API error (code: ${code}): ${msg}`);
      }
      return data as T;
    }

    async function userId(): Promise<string> {
      const cached = await ctx.state.get<string>("user_id");
      if (cached) return cached;
      const r = await request<{ data?: { user_id?: number | string; user_id_str?: string }; message?: string }>("/passport/account/info/v2/", "GET");
      const id = r.data?.user_id_str || (r.data?.user_id ? String(r.data.user_id) : "");
      if (!id || id === "0") throw new DriverError("UNAUTHORIZED", `cannot read account info (cookie invalid or expired): ${r.message ?? ""}`);
      await ctx.state.set("user_id", id, 7 * 86400);
      return id;
    }

    async function uploadToken(force = false): Promise<UploadToken> {
      if (!force) {
        const cached = await ctx.state.get<UploadToken>("upload_token");
        if (cached) return cached;
      }
      const auth = (dataType: "file" | "image") =>
        request<{ data: UploadToken["alice"]["file"] }>("/alice/upload/auth_token", "POST", { scene: "bot_chat", data_type: dataType }).then((r) => r.data);
      const [file, image, media] = await Promise.all([
        auth("file"),
        auth("image"),
        request<{ data: UploadToken["samantha"] }>("/samantha/media/get_upload_token", "POST", {}).then((r) => r.data),
      ]);
      const t: UploadToken = { alice: { file, image }, samantha: media };
      const exp = [file.auth.expired_time, image.auth.expired_time, media.sts_token.expired_time]
        .map((s) => (s ? Date.parse(s) : NaN))
        .filter((n) => !Number.isNaN(n));
      const ttl = exp.length ? Math.floor((Math.min(...exp) - Date.now()) / 1000) - 120 : 1800;
      if (ttl > 60) await ctx.state.set("upload_token", t, ttl);
      return t;
    }

    const creds = (a: AuthToken): StsCredentials => ({ accessKeyId: a.access_key_id, secretAccessKey: a.secret_access_key, sessionToken: a.session_token });

    /** Signed ImageX/VOD OpenAPI call. */
    async function requestApi<T = any>(url: string, method: "GET" | "POST", dataType: DataType, tok: UploadToken, query: Record<string, string>, json?: unknown): Promise<T> {
      const body = json !== undefined ? JSON.stringify(json) : undefined;
      const headers: Record<string, string> = { "user-agent": UA_NT };
      if (method === "POST") headers["Content-Type"] = json !== undefined ? "application/json" : "text/plain;charset=UTF-8";
      const service = dataType === "video" ? "vod" : "imagex";
      const cred = dataType === "video" ? creds(tok.samantha.sts_token) : creds(tok.alice[dataType].auth);
      Object.assign(headers, await signHeaders(method, url, query, headers, body, service, cred));
      const qs = canonicalQuery(query);
      const res = await ctx.fetch(qs ? `${url}${url.includes("?") ? "&" : "?"}${qs}` : url, { method, headers, body });
      const text = await res.text();
      try {
        return JSON.parse(text) as T;
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300));
      }
    }

    async function getUploadConfig(dataType: DataType, name: string, size: number): Promise<UploadConfig> {
      let tok = await uploadToken();
      let refreshed = false;
      const params = (): [string, Record<string, string>] =>
        dataType === "video"
          ? [
              tok.samantha.upload_info.video_host,
              {
                Action: "ApplyUploadInner",
                Version: "2020-11-19",
                SpaceName: tok.samantha.upload_info.space_name,
                FileType: "video",
                IsInner: "1",
                NeedFallback: "true",
                FileSize: String(size),
                s: randomString(),
              },
            ]
          : [
              "https://" + tok.alice[dataType].upload_host,
              {
                Action: "ApplyImageUpload",
                Version: "2018-08-01",
                ServiceId: tok.alice[dataType].service_id,
                NeedFallback: "true",
                FileSize: String(size),
                FileExtension: ext(name),
                s: randomString(),
              },
            ];
      for (let attempt = 1; ; attempt++) {
        const [url, query] = params();
        const r = await requestApi<{ ResponseMetadata?: { Error?: { Code?: string; CodeN?: number; Message?: string } }; Result: UploadConfig }>(
          url, "GET", dataType, tok, query,
        );
        const err = r.ResponseMetadata?.Error;
        if (!err?.Code) {
          if (!r.Result?.InnerUploadAddress?.UploadNodes?.length) throw new DriverError("UPSTREAM", "get upload_config: no upload node returned");
          return r.Result;
        }
        // 100028: upload credentials expired.
        if (err.CodeN === 100028 && !refreshed) {
          tok = await uploadToken(true);
          refreshed = true;
          continue;
        }
        if (attempt >= MAX_ATTEMPTS) throw new DriverError("UPSTREAM", `get upload_config failed: ${err.Message ?? err.Code}`);
        await sleep(500 * 2 ** (attempt - 1));
      }
    }

    async function newSession(dataType: DataType, mime: string, name: string, size: number): Promise<Session> {
      const cfg = await getUploadConfig(dataType, name, size);
      const node = cfg.InnerUploadAddress.UploadNodes[0]!;
      const store = node.StoreInfos[0]!;
      return {
        dataType,
        mime,
        size,
        uploadUrl: `https://${node.UploadHost}/upload/v1/${store.StoreUri}`,
        storeUri: store.StoreUri,
        auth: store.Auth,
        sessionKey: node.SessionKey,
        key: dataType === "video" ? node.Vid : store.StoreUri,
        partSize: cfg.InnerUploadAddress.AdvanceOption?.SliceSize || DEFAULT_CHUNK,
      };
    }

    async function tosHeaders(s: Session, contentType: string): Promise<Record<string, string>> {
      return {
        Referer: BASE + "/",
        Origin: BASE,
        "User-Agent": UA_NT,
        "X-Storage-U": await userId(),
        Authorization: s.auth,
        "Content-Type": contentType,
      };
    }

    async function tosPost(s: Session, query: Record<string, string>, headers: Record<string, string>, body?: BodyInit) {
      const u = new URL(s.uploadUrl);
      for (const [k, v] of Object.entries(query)) u.searchParams.set(k, v);
      const res = await ctx.fetch(u.toString(), { method: "POST", headers, body });
      const text = await res.text();
      let d: { code?: number; message?: string; data?: { uploadid?: string; crc32?: string; etag?: string } };
      try {
        d = JSON.parse(text);
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 300));
      }
      return d;
    }

    /** Upload one buffer (whole small file or one part), verifying the CRC32 echoed back. */
    async function uploadBytes(s: Session, data: Uint8Array<ArrayBuffer>, query: Record<string, string>): Promise<string> {
      const crc = crc32Hex(data);
      const headers = {
        ...(await tosHeaders(s, "application/octet-stream")),
        "Content-Crc32": crc,
        "Content-Disposition": `attachment; filename=${awsEncode(s.storeUri).replace(/%20/g, "+")}`,
      };
      await retry(async () => {
        const d = await tosPost(s, query, headers, data);
        if (d.code !== 2000) throw new DriverError("UPSTREAM", `upload part failed: ${d.message ?? ""}`);
        if (d.data?.crc32 !== crc) throw new DriverError("UPSTREAM", `upload part failed: crc32 mismatch, expected ${crc}, got ${d.data?.crc32}`);
      });
      return crc;
    }

    async function initMultipart(s: Session): Promise<string> {
      return retry(async () => {
        const d = await tosPost(s, { uploadmode: "part", phase: "init" }, await tosHeaders(s, "text/plain;charset=UTF-8"));
        if (d.code !== 2000 || !d.data?.uploadid) throw new DriverError("UPSTREAM", `init upload failed: ${d.message ?? ""}`);
        return d.data.uploadid;
      });
    }

    async function finishMultipart(s: Session, crcs: string[]) {
      const body = crcs.map((crc, i) => `${i + 1}:${crc}`).join(",");
      await retry(async () => {
        const d = await tosPost(s, { uploadid: s.uploadId!, phase: "finish", uploadmode: "part" }, await tosHeaders(s, "text/plain;charset=UTF-8"), body);
        // 2000 success, 4024 parts still merging.
        if (d.code !== 2000 && d.code !== 4024) throw new DriverError("UPSTREAM", `finish upload failed: ${d.message ?? ""}`);
      });
      await retry(async () => {
        const tok = await uploadToken();
        const r = await requestApi<{ ResponseMetadata?: { Error?: { Code?: string; Message?: string } } }>(
          tok.samantha.upload_info.video_host,
          "POST",
          "video",
          tok,
          { Action: "CommitUploadInner", Version: "2020-11-19", SpaceName: tok.samantha.upload_info.space_name },
          { SessionKey: s.sessionKey, Functions: [] },
        );
        if (r.ResponseMetadata?.Error?.Code) throw new DriverError("UPSTREAM", `commit upload failed: ${r.ResponseMetadata.Error.Message ?? r.ResponseMetadata.Error.Code}`);
      });
    }

    async function registerNode(s: Session, dir: Obj, name: string): Promise<Obj> {
      const nodeType = s.dataType === "video" ? (s.mime.startsWith("audio/") ? AUDIO : VIDEO) : s.dataType === "image" ? IMAGE : FILE;
      const localId = crypto.randomUUID();
      const r = await retry(() =>
        request<{ data: { node_list: { id: string; name: string; key: string; node_type: number }[] } }>("/samantha/aispace/upload_node", "POST", {
          node_list: [{ local_id: localId, parent_id: id(dir), name, key: s.key, node_content: {}, node_type: nodeType, size: s.size }],
          request_id: localId,
        }),
      );
      const n = r.data?.node_list?.[0];
      return {
        id: n?.id,
        name: n?.name ?? name,
        size: s.size,
        isDir: false,
        mime: mimeFromName(name),
        extra: { key: n?.key ?? s.key, nodeType: n?.node_type ?? nodeType, parentId: id(dir) },
      };
    }

    const id = (o: Obj) => {
      if (o.id === undefined) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const toObj = (f: DbFile): Obj => {
      const isDir = f.node_type === DIRECTORY;
      return {
        id: f.id,
        name: f.name,
        size: f.size ?? 0,
        isDir,
        modified: f.update_time ? f.update_time * 1000 : undefined,
        created: f.create_time ? f.create_time * 1000 : undefined,
        mime: isDir ? undefined : mimeFromName(f.name),
        extra: { key: f.key, nodeType: f.node_type, parentId: f.parent_id },
      };
    };

    const sessionKey = (uploadId: string) => `upload:${uploadId}`;

    const driver: Driver = {
      async init() {
        await userId();
        await uploadToken();
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        await waitLimit();
        const out: Obj[] = [];
        const seen = new Set<string>();
        let cursor = "";
        for (;;) {
          const body: Record<string, unknown> = { node_id: id(dir) };
          if (cursor) {
            body.cursor = cursor;
            body.size = 50;
          } else body.need_full_path = false;
          const r = await request<{ data: { children?: DbFile[]; next_cursor?: string } }>("/samantha/aispace/node_info", "POST", body);
          for (const f of r.data?.children ?? []) out.push(toObj(f));
          const next = r.data?.next_cursor ?? "-1";
          if (next === "-1" || next === "" || seen.has(next)) break;
          seen.add(next);
          cursor = next;
        }
        return out;
      },

      async link(file) {
        await waitLimit();
        const key = String(file.extra?.key ?? "");
        const nodeType = Number(file.extra?.nodeType ?? FILE);
        let url: string | undefined;
        if (c.downloadApi === "get_download_info") {
          const r = await request<{ data: { download_infos?: { main_url: string }[] } }>("/samantha/aispace/get_download_info", "POST", {
            requests: [{ node_id: id(file) }],
          });
          url = r.data?.download_infos?.[0]?.main_url;
        } else if (nodeType === VIDEO || nodeType === AUDIO) {
          const r = await request<{ data: { original_media_info?: { main_url: string } } }>("/samantha/media/get_play_info", "POST", { key, node_id: id(file) });
          url = r.data?.original_media_info?.main_url;
        } else {
          const r = await request<{ data: { file_urls?: { main_url: string }[] } }>("/alice/message/get_file_url", "POST", {
            uris: [key],
            type: NODE_TYPE_NAME[nodeType],
          });
          url = r.data?.file_urls?.[0]?.main_url;
        }
        if (!url) throw new DriverError("UPSTREAM", "no download url returned");
        return { url, headers: { "user-agent": UA_NT }, expiresAt: Date.now() + 10 * 60 * 1000 };
      },

      async mkdir(parent, name) {
        await waitLimit();
        const r = await request<{ data: { node_list?: { id: string; name: string }[] } }>("/samantha/aispace/upload_node", "POST", {
          node_list: [{ local_id: crypto.randomUUID(), name, parent_id: id(parent), node_type: DIRECTORY }],
        });
        const n = r.data?.node_list?.[0];
        if (n?.id) return { id: n.id, name: n.name ?? name, size: 0, isDir: true, extra: { nodeType: DIRECTORY, parentId: id(parent) } };
      },

      async rename(obj, newName) {
        await waitLimit();
        await request("/samantha/aispace/rename_node", "POST", { node_id: id(obj), node_name: newName });
      },

      async move(obj, dst) {
        await waitLimit();
        await request("/samantha/aispace/move_node", "POST", {
          node_list: [{ id: id(obj) }],
          current_parent_id: String(obj.extra?.parentId ?? ""),
          target_parent_id: id(dst),
        });
      },

      async remove(obj) {
        await waitLimit();
        await request("/samantha/aispace/delete_node", "POST", { node_list: [{ id: id(obj) }] });
      },

      async put(dir, file) {
        await waitLimit();
        const mime = file.mime || mimeFromName(file.name);
        let stream = file.stream;
        let size = file.size;
        if (size < 0) {
          const buf = new Uint8Array(await new Response(stream).arrayBuffer());
          size = buf.byteLength;
          stream = new Response(buf).body!;
        }
        const s = await newSession(dataTypeOf(mime), mime, file.name, size);
        if (size <= MB) {
          // Small file: one request, CRC32 over the whole body.
          await uploadBytes(s, new Uint8Array(await new Response(stream).arrayBuffer()), {});
          return registerNode(s, dir, file.name);
        }
        s.uploadId = await initMultipart(s);
        const crcs: string[] = [];
        let part = 0;
        for await (const chunk of chunkStream(stream, s.partSize)) {
          part++;
          crcs.push(await uploadBytes(s, chunk, { uploadid: s.uploadId, part_number: String(part), phase: "transfer" }));
        }
        await finishMultipart(s, crcs);
        return registerNode(s, dir, file.name);
      },

      // uploadId is a random key into ctx.state holding the upload Session; etag = part CRC32.
      multipart: {
        async init(_dir, name, size, mime) {
          await waitLimit();
          const m = mime || mimeFromName(name);
          const s = await newSession(dataTypeOf(m), m, name, size);
          s.uploadId = await initMultipart(s);
          const uploadId = crypto.randomUUID();
          await ctx.state.set(sessionKey(uploadId), s, 86400);
          return { uploadId, partSize: s.partSize };
        },
        async part(_dir, _name, uploadId, partNumber, body) {
          const s = await ctx.state.get<Session>(sessionKey(uploadId));
          if (!s?.uploadId) throw new DriverError("NOT_FOUND", "upload session expired");
          const data = new Uint8Array(await new Response(body).arrayBuffer());
          const crc = await uploadBytes(s, data, { uploadid: s.uploadId, part_number: String(partNumber), phase: "transfer" });
          return { etag: crc };
        },
        async complete(dir, name, uploadId, parts) {
          const s = await ctx.state.get<Session>(sessionKey(uploadId));
          if (!s?.uploadId) throw new DriverError("NOT_FOUND", "upload session expired");
          const crcs = [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => p.etag);
          await finishMultipart(s, crcs);
          const obj = await registerNode(s, dir, name);
          await ctx.state.delete(sessionKey(uploadId));
          return obj;
        },
        async abort(_dir, _name, uploadId) {
          await ctx.state.delete(sessionKey(uploadId));
        },
      },
    };
    return driver;
  },
});
