/**
 * HalalCloud Open (openapi.2dland.cn) driver. Path-based; requests are signed with the
 * HL6-HMAC-SHA256 scheme of halalcloud/golang-sdk-lite.
 *
 * Auth: developer client id/secret, plus an optional OAuth refresh token (not needed for
 * the personal-API approach). Rotated refresh tokens are saved back to the config.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  errorFromStatus,
  hmac,
  joinPath,
  basename,
  mimeFromName,
  sha256Hex,
  toHex,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";
import { cidV1 } from "./cid";

interface Config {
  rootFolderPath: string;
  refreshToken: string;
  uploadThread: number;
  clientId: string;
  clientSecret: string;
  host: string;
  timeout: number;
}

interface HFile {
  identity?: string;
  name?: string;
  path?: string;
  size?: string | number;
  create_ts?: string | number;
  update_ts?: string | number;
  dir?: boolean;
}

interface UploadTask {
  created?: boolean;
  upload_address?: string;
  task?: string;
  block_size?: string | number;
  block_hash_type?: string | number;
  block_codec?: string | number;
}

/** Upload session state, carried in the multipart uploadId. */
interface Session {
  created: boolean;
  address: string;
  task: string;
  blockSize: number;
  codec: number;
  mhType: number;
}

const enc = new TextEncoder();
const SLICE_RETRIES = 3;
/** Multipart part size target; rounded down to a multiple of the upstream block size. */
const PART_TARGET = 32 * 1024 * 1024;

const num = (v: string | number | undefined) => Number(v ?? 0) || 0;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export default defineDriver<Config>({
  manifest: {
    name: "halalcloud-open",
    displayName: "HalalCloud Open",
    version: "1.0.0",
    sdk: 1,
    description: "HalalCloud (2dland) through the open platform API.",
    openlist: ["HalalCloudOpen"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootFolderPath", label: "Root folder path", type: "string", default: "/" },
      {
        key: "refreshToken",
        label: "Refresh token",
        type: "password",
        help: "If using a personal API approach, the RefreshToken is not required.",
      },
      { key: "uploadThread", label: "Upload threads", type: "number", default: 3, help: "1 <= thread <= 32 (uploads run sequentially in Workers)" },
      { key: "clientId", label: "Client ID", type: "string", required: true },
      { key: "clientSecret", label: "Client secret", type: "password", required: true },
      { key: "host", label: "Host", type: "string", default: "openapi.2dland.cn" },
      { key: "timeout", label: "Timeout", type: "number", default: 60, help: "timeout in seconds" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const host = () => c.host || "openapi.2dland.cn";
    const timeoutMs = () => (c.timeout > 0 ? c.timeout : 60) * 1000;
    let inflight: Promise<string> | null = null;

    async function sign(method: string, path: string, body: string, accessToken: string): Promise<Record<string, string>> {
      const now = new Date();
      const ts = now.toISOString().replace(/\.\d{3}Z$/, "Z"); // RFC3339, second precision
      const date = ts.slice(0, 10);
      const nonce = (BigInt(now.getTime()) * 1_000_000n + BigInt(Math.floor(Math.random() * 1_000_000))).toString(36);
      const headers: Record<string, string> = {
        host: host(),
        "x-hl-nonce": nonce,
        "x-hl-timestamp": ts,
        "other-header": "other-value",
        "content-type": "application/json; charset=utf-8",
      };
      const signed = Object.keys(headers).sort();
      const canonicalHeaders = signed.map((k) => `${k}:${headers[k]}\n`).join("");
      const signedHeaders = signed.join(";");
      const canonicalRequest = [method, path, "", canonicalHeaders, signedHeaders, await sha256Hex(body)].join("\n");
      const scope = `${date}/${accessToken}/hl6_request`;
      const stringToSign = ["HL6-HMAC-SHA256", ts, scope, await sha256Hex(canonicalRequest)].join("\n");
      const kDate = await hmac("SHA-256", enc.encode("HL6" + c.clientSecret), date);
      const kToken = await hmac("SHA-256", kDate, accessToken);
      const kSign = await hmac("SHA-256", kToken, "hl6_request");
      const signature = toHex(await hmac("SHA-256", kSign, stringToSign));
      headers.authorization = `HL6-HMAC-SHA256 Credential=${c.clientId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
      delete headers.host; // set by fetch from the URL
      return headers;
    }

    async function raw(path: string, body: unknown, accessToken: string): Promise<{ status: number; text: string }> {
      const json = JSON.stringify(body ?? {});
      const res = await ctx.fetch(`https://${host()}${path}`, {
        method: "POST",
        headers: await sign("POST", path, json, accessToken),
        body: json,
        signal: AbortSignal.timeout(timeoutMs()),
      });
      return { status: res.status, text: await res.text() };
    }

    function apiError(status: number, text: string): DriverError {
      let msg = text.slice(0, 300);
      try {
        const e = JSON.parse(text) as { code?: string; message?: string };
        if (e.code || e.message) msg = `[${e.code ?? ""}] ${e.message ?? ""}`;
      } catch {}
      return errorFromStatus(status, msg);
    }

    async function refresh(): Promise<string> {
      const rt = c.refreshToken;
      if (!rt) throw new DriverError("UNAUTHORIZED", "refresh token is empty");
      const r = await raw("/v6/oauth/refresh_token", { refresh_token: rt, grant_type: "refresh_token", client_id: c.clientId }, (await ctx.state.get<string>("access_token")) ?? "");
      if (r.status < 200 || r.status >= 300) {
        const e = apiError(r.status, r.text);
        throw new DriverError("UNAUTHORIZED", `failed to refresh token: ${e.detail}`);
      }
      const data = JSON.parse(r.text) as { access_token?: string; refresh_token?: string; expires_in?: string | number };
      if (!data.access_token) throw new DriverError("UNAUTHORIZED", "failed to refresh token: empty access token");
      await ctx.state.set("access_token", data.access_token, Math.max(60, (num(data.expires_in) || 3600) - 120));
      if (data.refresh_token && data.refresh_token !== rt) await ctx.saveConfig({ refreshToken: data.refresh_token });
      return data.access_token;
    }

    async function api<T = any>(path: string, body: unknown): Promise<T> {
      let token = (await ctx.state.get<string>("access_token")) ?? "";
      for (let attempt = 0; ; attempt++) {
        const r = await raw(path, body, token);
        if (r.status === 401 && attempt === 0 && c.refreshToken) {
          inflight ??= refresh().finally(() => (inflight = null));
          token = await inflight;
          continue;
        }
        if (r.status < 200 || r.status >= 300) throw apiError(r.status, r.text);
        return (r.text ? JSON.parse(r.text) : {}) as T;
      }
    }

    const rootPath = () => joinPath(c.rootFolderPath || "/");
    /** Upstream absolute path of an object. */
    const upPath = (o: Obj) => (typeof o.extra?.path === "string" ? (o.extra.path as string) : joinPath(rootPath(), o.path ?? "/"));

    const toObj = (f: HFile): Obj => {
      const name = f.name || basename(f.path ?? "");
      const isDir = !!f.dir;
      return {
        id: f.identity || undefined,
        name,
        size: num(f.size),
        isDir,
        modified: num(f.update_ts) || undefined,
        created: num(f.create_ts) || undefined,
        mime: isDir ? undefined : mimeFromName(name),
        extra: f.path ? { path: f.path } : undefined,
      };
    };

    async function createTask(path: string, size: number): Promise<Session> {
      const t = await api<UploadTask>("/v6/userfile/create_upload_task", { path, size: size > 0 ? String(size) : undefined });
      return {
        created: !!t.created,
        address: t.upload_address ?? "",
        task: t.task ?? "",
        blockSize: num(t.block_size),
        codec: num(t.block_codec) > 0 ? num(t.block_codec) : 0x55,
        mhType: num(t.block_hash_type) > 0 ? num(t.block_hash_type) : 0x12,
      };
    }

    /** Upload one block (skipped when the server already has it). Returns its CID. */
    async function postSlice(s: Session, block: Uint8Array<ArrayBuffer>): Promise<string> {
      const cid = await cidV1(block, s.codec, s.mhType);
      const url = `${s.address}/${s.task}/${cid}`;
      let last = "";
      for (let i = 0; i < SLICE_RETRIES; i++) {
        if (i > 0) await sleep(2000 * i);
        const head = await ctx.fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) }).catch((e: Error) => e);
        if (head instanceof Error) {
          last = head.message;
          continue;
        }
        const exists = await head.text();
        if (head.status !== 200) {
          last = `HTTP ${head.status}`;
          continue;
        }
        if (exists.trim() === "true") return cid;
        const res = await ctx.fetch(url, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/octet-stream" },
          body: block,
        }).catch((e: Error) => e);
        if (res instanceof Error) {
          last = res.message;
          continue;
        }
        const text = await res.text();
        if (res.status === 200 || res.status === 201) return cid;
        last = `HTTP ${res.status}: ${text.slice(0, 200)}`;
      }
      throw new DriverError("UPSTREAM", `upload file slice failed after ${SLICE_RETRIES} times: ${last}`);
    }

    async function postBlocks(s: Session, stream: ReadableStream<Uint8Array>): Promise<string[]> {
      const cids: string[] = [];
      for await (const block of chunkStream(stream, s.blockSize)) cids.push(await postSlice(s, block));
      return cids;
    }

    async function makeFile(s: Session, cids: string[]): Promise<Obj> {
      let last = "";
      for (let i = 0; i < SLICE_RETRIES; i++) {
        if (i > 0) await sleep(2000 * i);
        const res = await ctx.fetch(`${s.address}/${s.task}`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify(cids),
        });
        const text = await res.text();
        if (res.status === 200 || res.status === 201) {
          const f = JSON.parse(text) as HFile;
          return toObj({ identity: f.identity, path: f.path, size: f.size });
        }
        last = `HTTP ${res.status}: ${text.slice(0, 200)}`;
        if (text.includes("not found")) break;
      }
      throw new DriverError("UPSTREAM", `mk file slice failed: ${last}`);
    }

    const checkSession = (s: Session) => {
      if (!s.address || !s.task || s.blockSize <= 0) throw new DriverError("UPSTREAM", "invalid upload task returned by server");
    };

    const driver: Driver = {
      async init() {
        await api("/v6/user/get", {});
      },

      async root() {
        return { name: "", size: 0, isDir: true, extra: { path: rootPath() } };
      },

      async list(dir) {
        const out: Obj[] = [];
        let token = "";
        do {
          const r = await api<{ files?: HFile[]; list_info?: { token?: string } }>("/v6/userfile/list", {
            parent: { path: upPath(dir) },
            list_info: { limit: "100", token: token || undefined },
          });
          for (const f of r.files ?? []) out.push(toObj(f));
          token = r.list_info?.token ?? "";
        } while (token);
        return out;
      },

      async link(file) {
        const r = await api<{ download_address?: string; expire_at?: string | number }>(
          "/v6/userfile/get_direct_download_address",
          file.id ? { identity: file.id } : { path: upPath(file) },
        );
        if (!r.download_address) throw new DriverError("UPSTREAM", "no download address");
        const exp = num(r.expire_at);
        return { url: r.download_address, expiresAt: exp > 0 ? exp : Date.now() + 3600_000 };
      },

      async mkdir(parent, name) {
        await api("/v6/userfile/create", { path: upPath(parent), name });
      },

      async move(obj, dst) {
        await api("/v6/userfile/move", { source: [{ path: upPath(obj) }], dest: { path: upPath(dst) } });
      },

      async rename(obj, newName) {
        await api("/v6/userfile/rename", { path: upPath(obj), name: newName });
      },

      async copy(obj, dst) {
        await api("/v6/userfile/copy", {
          source: [obj.id ? { identity: obj.id } : { path: upPath(obj) }],
          dest: dst.id ? { identity: dst.id } : { path: upPath(dst) },
        });
      },

      async remove(obj) {
        await api("/v6/userfile/delete", { source: [{ identity: obj.id, path: upPath(obj) }] });
      },

      async put(dir, file) {
        const s = await createTask(joinPath(upPath(dir), file.name), Math.max(0, file.size));
        if (s.created) {
          await file.stream.cancel();
          return;
        }
        checkSession(s);
        return makeFile(s, await postBlocks(s, file.stream));
      },

      // uploadId = JSON Session; each part's etag = comma-joined block CIDs.
      multipart: {
        async init(dir, name, size) {
          const s = await createTask(joinPath(upPath(dir), name), size);
          if (!s.created) checkSession(s);
          const partSize = s.blockSize > 0 ? Math.max(1, Math.floor(PART_TARGET / s.blockSize)) * s.blockSize : PART_TARGET;
          return { uploadId: JSON.stringify(s), partSize };
        },
        async part(_dir, _name, uploadId, _partNumber, body) {
          const s = JSON.parse(uploadId) as Session;
          if (s.created) {
            await body.cancel();
            return { etag: "" };
          }
          return { etag: (await postBlocks(s, body)).join(",") };
        },
        async complete(_dir, _name, uploadId, parts) {
          const s = JSON.parse(uploadId) as Session;
          if (s.created) return;
          const cids = [...parts]
            .sort((a, b) => a.partNumber - b.partNumber)
            .flatMap((p) => (p.etag ? p.etag.split(",") : []));
          return makeFile(s, cids);
        },
      },
    };
    return driver;
  },
});
