/**
 * 阿里云盘 (web API, api.alipan.com) driver. Id-based.
 *
 * Port of OpenList's deprecated `Aliyundrive` driver. Requests carry a device-session
 * signature: a secp256k1 key derived from sha256(user_id) signs `appId:deviceId:userId:0`;
 * when the server answers `DeviceSessionSignatureInvalid` a session is (re)created with that key.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  errorFromStatus,
  fileBody,
  fromHex,
  mimeFromName,
  sha256Hex,
  sizedBody,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";
import { publicKeyHex, signHex } from "./secp256k1";

interface Config {
  refreshToken: string;
  rootFolderId: string;
  orderBy: string;
  orderDirection: string;
  internalUpload: boolean;
}

interface AliFile {
  file_id: string;
  name: string;
  type: string;
  size?: number;
  thumbnail?: string;
  created_at?: string;
  updated_at?: string;
}

interface UploadResp {
  file_id: string;
  upload_id: string;
  rapid_upload?: boolean;
  part_info_list?: { upload_url: string; internal_upload_url?: string }[];
}

interface Session {
  userId: string;
  driveId: string;
  deviceId: string;
  privHex: string;
  signature: string;
}

const API = "https://api.alipan.com";
const SECP_APP_ID = "5dde4e1bdf9e4966b387ba58f4b3fdc3";
/** Part size used by OpenList for single-request uploads. */
const PUT_PART = 10 * 1024 * 1024;
/** Part size for host-driven multipart uploads. */
const MP_PART = 32 * 1024 * 1024;
/** Upload URLs are stored in ctx.state in groups of this many (state values must stay < 100 KB). */
const URL_GROUP = 64;

export default defineDriver<Config>({
  manifest: {
    name: "aliyundrive",
    displayName: "阿里云盘",
    version: "1.0.0",
    sdk: 1,
    description: "Aliyun Drive (阿里云盘) through the web API with refresh token. Deprecated upstream; prefer aliyundrive-open.",
    openlist: ["Aliyundrive"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "refreshToken",
        label: "Refresh token",
        type: "password",
        required: true,
        help: "Web refresh token: log in at www.alipan.com and copy `refresh_token` from localStorage `token`.",
      },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "root" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "name",
        options: ["name", "size", "updated_at", "created_at"].map((v) => ({ label: v, value: v })),
      },
      {
        key: "orderDirection",
        label: "Order direction",
        type: "select",
        default: "ASC",
        options: ["ASC", "DESC"].map((v) => ({ label: v, value: v })),
      },
      { key: "internalUpload", label: "Internal upload", type: "boolean", default: false, help: "Upload through Aliyun internal OSS endpoints (only works inside Aliyun networks)." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    let session: Session | null = null;
    let tokenInflight: Promise<string> | null = null;
    let sessionInflight: Promise<void> | null = null;

    async function refreshAccessToken(): Promise<string> {
      const res = await ctx.fetch("https://auth.alipan.com/v2/account/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refresh_token: c.refreshToken, grant_type: "refresh_token" }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        access_token?: string;
        refresh_token?: string;
        expires_in?: number;
        code?: string;
        message?: string;
      };
      if (data.code || !data.refresh_token || !data.access_token) {
        throw new DriverError("UNAUTHORIZED", `failed to refresh token: ${data.message || data.code || `HTTP ${res.status}`}`);
      }
      // OpenList refreshes every 2 hours.
      await ctx.state.set("access_token", data.access_token, Math.max(60, Math.min(data.expires_in ?? 7200, 7200) - 300));
      if (data.refresh_token !== c.refreshToken) await ctx.saveConfig({ refreshToken: data.refresh_token });
      return data.access_token;
    }

    async function accessToken(force = false): Promise<string> {
      if (!force) {
        const cached = await ctx.state.get<string>("access_token");
        if (cached) return cached;
      }
      tokenInflight ??= refreshAccessToken().finally(() => (tokenInflight = null));
      return tokenInflight;
    }

    async function makeSignature(s: Omit<Session, "signature">): Promise<string> {
      const digest = fromHex(await sha256Hex(`${SECP_APP_ID}:${s.deviceId}:${s.userId}:0`));
      return signHex(s.privHex, digest);
    }

    async function createSession() {
      const s = session!;
      await call("/users/v1/users/device/create_session", {
        deviceName: "samsung",
        modelName: "SM-G9810",
        nonce: 0,
        pubKey: publicKeyHex(s.privHex),
        refreshToken: c.refreshToken,
      }, false);
    }

    async function call<T = any>(uri: string, body: unknown = {}, sessionRetry = true): Promise<T> {
      let tokenRetried = false;
      let sessionRetries = 0;
      for (;;) {
        const headers: Record<string, string> = {
          authorization: "Bearer\t" + (await accessToken(false)),
          "content-type": "application/json",
          origin: "https://www.alipan.com",
          referer: "https://alipan.com/",
          "x-request-id": crypto.randomUUID(),
          "x-canary": "client=Android,app=adrive,version=v4.1.0",
          "x-signature": session?.signature ?? "",
          "x-device-id": session?.deviceId ?? "",
        };
        const res = await ctx.fetch(uri.startsWith("https://") ? uri : API + uri, { method: "POST", headers, body: JSON.stringify(body) });
        const text = await res.text();
        let data: any = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300));
        }
        const code: string = res.ok ? "" : data?.code ?? "";
        if (!code) {
          if (!res.ok) throw errorFromStatus(res.status, res.statusText);
          return data as T;
        }
        if (code === "AccessTokenInvalid" && !tokenRetried) {
          tokenRetried = true;
          await accessToken(true);
          continue;
        }
        if (code === "DeviceSessionSignatureInvalid" && sessionRetry && session && sessionRetries < 3) {
          sessionRetries++;
          sessionInflight ??= createSession().finally(() => (sessionInflight = null));
          await sessionInflight;
          continue;
        }
        const msg = `${code}: ${data.message ?? ""}`;
        if (code === "AccessTokenInvalid" || code === "DeviceSessionSignatureInvalid") throw new DriverError("UNAUTHORIZED", msg);
        if (code.startsWith("NotFound")) throw new DriverError("NOT_FOUND", msg);
        if (code.startsWith("AlreadyExist")) throw new DriverError("ALREADY_EXISTS", msg);
        if (code === "TooManyRequests") throw new DriverError("RATE_LIMITED", msg);
        if (code.startsWith("ForbiddenNoPermission") || code === "QuotaExhausted.Drive") throw new DriverError("FORBIDDEN", msg);
        throw errorFromStatus(res.status, msg);
      }
    }

    const sess = () => {
      if (!session) throw new DriverError("INTERNAL", "driver not initialised");
      return session;
    };

    const toObj = (f: AliFile): Obj => {
      const isDir = f.type === "folder";
      return {
        id: f.file_id,
        name: f.name,
        size: f.size ?? 0,
        isDir,
        modified: f.updated_at ? Date.parse(f.updated_at) : undefined,
        created: f.created_at ? Date.parse(f.created_at) : undefined,
        mime: isDir ? undefined : mimeFromName(f.name),
        thumb: f.thumbnail || undefined,
      };
    };

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    async function batch(src: Obj, dst: Obj, url: "/file/move" | "/file/copy") {
      const driveId = sess().driveId;
      const r = await call<{ responses?: { status?: number; body?: { code?: string; message?: string } }[] }>("/v3/batch", {
        requests: [
          {
            headers: { "Content-Type": "application/json" },
            method: "POST",
            id: id(src),
            body: { drive_id: driveId, file_id: id(src), to_drive_id: driveId, to_parent_file_id: id(dst) },
            url,
          },
        ],
        resource: "file",
      });
      const item = r.responses?.[0];
      const status = item?.status ?? 0;
      if (status >= 100 && status < 400) return;
      const code = item?.body?.code ?? "";
      const msg = `${code}: ${item?.body?.message ?? ""}`;
      if (code.startsWith("AlreadyExist")) throw new DriverError("ALREADY_EXISTS", msg);
      throw errorFromStatus(status || 502, msg);
    }

    async function createUpload(dir: Obj, name: string, size: number, partSize: number) {
      const count = Math.ceil(size / partSize);
      return call<UploadResp>("/adrive/v2/file/createWithFolders", {
        check_name_mode: "overwrite",
        drive_id: sess().driveId,
        name,
        parent_file_id: id(dir),
        part_info_list: Array.from({ length: count }, (_, i) => ({ part_number: i + 1 })),
        size,
        type: "file",
        content_hash_name: "none",
        proof_version: "v1",
      });
    }

    const partUrl = (p: { upload_url: string; internal_upload_url?: string }) =>
      c.internalUpload && p.internal_upload_url ? p.internal_upload_url : p.upload_url;

    async function putPart(url: string, body: BodyInit, length: number) {
      // Pre-signed OSS URL: no Content-Type header.
      const res = await ctx.fetch(url, { method: "PUT", headers: { "content-length": String(length) }, body });
      if (!res.ok && res.status !== 409 /* PartAlreadyExist */) {
        throw new DriverError("UPSTREAM", `part upload failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      }
    }

    async function complete(fileId: string, uploadId: string): Promise<Obj> {
      const r = await call<AliFile>("/v2/file/complete", { drive_id: sess().driveId, file_id: fileId, upload_id: uploadId });
      if (r.file_id !== fileId) throw new DriverError("UPSTREAM", "upload complete failed");
      return toObj(r);
    }

    const driver: Driver = {
      async init() {
        const u = await call<{ default_drive_id?: string; user_id?: string }>("/v2/user/get", {}, false);
        if (!u.user_id || !u.default_drive_id) throw new DriverError("UPSTREAM", "failed to get user info");
        const deviceId = await sha256Hex(u.user_id);
        const base = { userId: u.user_id, driveId: u.default_drive_id, deviceId, privHex: deviceId };
        const key = `signature:${deviceId}`;
        let signature = await ctx.state.get<string>(key);
        if (!signature) {
          signature = await makeSignature(base);
          await ctx.state.set(key, signature);
        }
        session = { ...base, signature };
      },

      async root() {
        return { id: c.rootFolderId || "root", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        let marker = "";
        do {
          const r = await call<{ items: AliFile[]; next_marker: string }>("/v2/file/list", {
            drive_id: sess().driveId,
            fields: "*",
            image_thumbnail_process: "image/resize,w_400/format,jpeg",
            image_url_process: "image/resize,w_1920/format,jpeg",
            limit: 200,
            marker,
            order_by: c.orderBy,
            order_direction: c.orderDirection,
            parent_file_id: id(dir),
            video_thumbnail_process: "video/snapshot,t_0,f_jpg,ar_auto,w_300",
            url_expire_sec: 14400,
          });
          for (const f of r.items ?? []) out.push(toObj(f));
          marker = r.next_marker;
        } while (marker);
        return out;
      },

      async link(file) {
        const r = await call<{ url?: string; expiration?: string }>("/v2/file/get_download_url", {
          drive_id: sess().driveId,
          file_id: id(file),
          expire_sec: 14400,
        });
        if (!r.url) throw new DriverError("UPSTREAM", "no download url");
        const exp = r.expiration ? Date.parse(r.expiration) : NaN;
        return {
          url: r.url,
          headers: { Referer: "https://www.alipan.com/" },
          expiresAt: Number.isFinite(exp) ? exp - 60_000 : Date.now() + 3600_000,
        };
      },

      async mkdir(parent, name) {
        const r = await call<AliFile & { exist?: boolean }>("/adrive/v2/file/createWithFolders", {
          check_name_mode: "refuse",
          drive_id: sess().driveId,
          name,
          parent_file_id: id(parent),
          type: "folder",
        });
        if (r.exist) throw new DriverError("ALREADY_EXISTS", `${name} already exists`);
      },

      async rename(obj, newName) {
        return toObj(
          await call<AliFile>("/v3/file/update", { check_name_mode: "refuse", drive_id: sess().driveId, file_id: id(obj), name: newName }),
        );
      },

      async move(obj, dst) {
        await batch(obj, dst, "/file/move");
      },

      async copy(obj, dst) {
        await batch(obj, dst, "/file/copy");
      },

      async remove(obj) {
        await call("/v2/recyclebin/trash", { drive_id: sess().driveId, file_id: id(obj) });
      },

      async put(dir, file) {
        const { body: sized, size } = await fileBody(file);
        const stream = new Response(sized).body!;
        const created = await createUpload(dir, file.name, size, PUT_PART);
        const parts = created.part_info_list ?? [];
        let n = 0;
        for await (const chunk of chunkStream(stream, PUT_PART)) {
          const p = parts[n++];
          if (!p) throw new DriverError("UPSTREAM", "upstream returned too few upload urls");
          await putPart(partUrl(p), chunk, chunk.byteLength);
        }
        if (n === 0 && parts[0]) await putPart(partUrl(parts[0]), new Uint8Array(0), 0);
        return complete(created.file_id, created.upload_id);
      },

      // uploadId = "<file_id>|<upload_id>"; part URLs are kept in ctx.state in groups.
      multipart: {
        async init(dir, name, size) {
          const r = await createUpload(dir, name, size, MP_PART);
          const urls = (r.part_info_list ?? []).map(partUrl);
          for (let g = 0; g * URL_GROUP < urls.length; g++) {
            await ctx.state.set(`mp:${r.file_id}:${g}`, urls.slice(g * URL_GROUP, (g + 1) * URL_GROUP), 86400);
          }
          return { uploadId: `${r.file_id}|${r.upload_id}`, partSize: MP_PART };
        },
        async part(_dir, _name, uploadId, partNumber, body, size) {
          const [fileId] = uploadId.split("|");
          const i = partNumber - 1;
          const group = await ctx.state.get<string[]>(`mp:${fileId}:${Math.floor(i / URL_GROUP)}`);
          const url = group?.[i % URL_GROUP];
          if (!url) throw new DriverError("NOT_FOUND", "upload session expired or unknown part");
          const fl = await sizedBody(body, size);
          await putPart(url, fl.body, size);
          return { etag: String(partNumber) };
        },
        async complete(_dir, _name, uploadId, parts) {
          const [fileId, up] = uploadId.split("|");
          const obj = await complete(fileId, up);
          const groups = Math.ceil(Math.max(1, parts.length) / URL_GROUP);
          for (let g = 0; g < groups; g++) await ctx.state.delete(`mp:${fileId}:${g}`);
          return obj;
        },
      },
    };
    return driver;
  },
});
