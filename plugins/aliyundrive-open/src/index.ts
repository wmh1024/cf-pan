/**
 * 阿里云盘 Open (openapi.alipan.com) driver. Id-based.
 *
 * Token refresh: either your own developer clientId/clientSecret, or (default) OpenList's
 * public renew API, which accepts refresh tokens issued to the OpenList app.
 */
import { chunkStream, oauthTokenManager, fileBody, sizedBody, DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  refreshToken: string;
  useOnlineApi: boolean;
  oauthTokenUrl: string;
  alipanType: "default" | "alipanTV";
  clientId: string;
  clientSecret: string;
  driveType: "default" | "resource" | "backup";
  rootFolderId: string;
  removeWay: "trash" | "delete";
  orderBy: string;
  orderDirection: string;
}

const API = "https://openapi.alipan.com";
const PART_SIZE = 16 * 1024 * 1024;

interface AliFile {
  drive_id: string;
  file_id: string;
  parent_file_id?: string;
  name?: string;
  file_name?: string;
  size?: number;
  type: "file" | "folder";
  content_hash?: string;
  thumbnail?: string;
  created_at?: string;
  updated_at?: string;
}

interface PartInfo {
  part_number: number;
  upload_url: string;
}

export default defineDriver<Config>({
  manifest: {
    name: "aliyundrive-open",
    displayName: "阿里云盘 Open",
    version: "1.0.0",
    sdk: 1,
    description: "Aliyun Drive (阿里云盘) through the official open platform API.",
    openlist: ["AliyundriveOpen"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "refreshToken", label: "Refresh token", type: "password", required: true },
      { key: "useOnlineApi", label: "Use online token API", type: "boolean", default: true, help: "Refresh tokens through the OpenList renew API (for tokens obtained from the OpenList token page). Disable to use your own client id/secret." },
      { key: "oauthTokenUrl", label: "Online API address", type: "url", default: "https://api.oplist.org/alicloud/renewapi" },
      {
        key: "alipanType",
        label: "Token type",
        type: "select",
        default: "default",
        options: [
          { label: "Default (QR)", value: "default" },
          { label: "Alipan TV", value: "alipanTV" },
        ],
      },
      { key: "clientId", label: "Client ID", type: "string", help: "Leave empty when using the online API." },
      { key: "clientSecret", label: "Client secret", type: "password", help: "Leave empty when using the online API." },
      {
        key: "driveType",
        label: "Drive",
        type: "select",
        default: "resource",
        options: [
          { label: "Resource (资源库)", value: "resource" },
          { label: "Backup (备份盘)", value: "backup" },
          { label: "Default", value: "default" },
        ],
      },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "root" },
      {
        key: "removeWay",
        label: "Remove",
        type: "select",
        default: "trash",
        options: [
          { label: "Move to recycle bin", value: "trash" },
          { label: "Delete permanently", value: "delete" },
        ],
      },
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
    ],
  },

  create(ctx) {
    const c = ctx.config;
    let driveId = "";
    const tokens = oauthTokenManager(ctx, {
      async refresh(refreshToken) {
        let data: { refresh_token?: string; access_token?: string; text?: string; message?: string };
        if (c.useOnlineApi !== false && c.oauthTokenUrl) {
          const u = new URL(c.oauthTokenUrl);
          u.searchParams.set("refresh_ui", refreshToken);
          u.searchParams.set("server_use", "true");
          u.searchParams.set("driver_txt", c.alipanType === "alipanTV" ? "alicloud_tv" : "alicloud_qr");
          data = (await (await ctx.fetch(u.toString())).json().catch(() => ({}))) as typeof data;
          if (!data.access_token || !data.refresh_token)
            throw new DriverError("UNAUTHORIZED", `token refresh failed: ${data.text || "empty token (wrong refresh token?)"}`);
        } else {
          if (!c.clientId || !c.clientSecret) throw new DriverError("INVALID_CONFIG", "clientId/clientSecret required when the online API is disabled");
          const res = await ctx.fetch(`${API}/oauth/access_token`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ client_id: c.clientId, client_secret: c.clientSecret, grant_type: "refresh_token", refresh_token: refreshToken }),
          });
          data = (await res.json().catch(() => ({}))) as typeof data;
          if (!res.ok || !data.access_token) throw new DriverError("UNAUTHORIZED", `token refresh failed: ${data.message ?? res.status}`);
        }
        // Access tokens live ~2h; cache for 6700s (manager subtracts 120s).
        return { accessToken: data.access_token!, refreshToken: data.refresh_token, expiresIn: 6820 };
      },
    });
    const token = tokens.token;

    async function api<T = any>(uri: string, body: Record<string, unknown> = {}): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const res = await ctx.fetch(API + uri, {
          method: "POST",
          headers: { authorization: `Bearer ${await token(attempt > 0)}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        const text = await res.text();
        if (res.ok) return (text ? JSON.parse(text) : {}) as T;
        let code = "";
        let message = text;
        try {
          const e = JSON.parse(text);
          code = e.code ?? "";
          message = `${e.code}: ${e.message}`;
        } catch {}
        if (attempt === 0 && (res.status === 401 || code === "AccessTokenInvalid" || code === "AccessTokenExpired")) continue;
        if (code === "NotFound.File" || code === "NotFound.FileId") throw new DriverError("NOT_FOUND", message);
        if (code === "AlreadyExist.File") throw new DriverError("ALREADY_EXISTS", message);
        if (code === "TooManyRequests") throw new DriverError("RATE_LIMITED", message);
        throw errorFromStatus(res.status, message);
      }
    }

    const toObj = (f: AliFile): Obj => {
      const name = f.name || f.file_name || "";
      const isDir = f.type === "folder";
      return {
        id: f.file_id,
        name,
        size: f.size ?? 0,
        isDir,
        modified: f.updated_at ? Date.parse(f.updated_at) : undefined,
        created: f.created_at ? Date.parse(f.created_at) : undefined,
        mime: isDir ? undefined : mimeFromName(name),
        thumb: f.thumbnail || undefined,
        hash: f.content_hash ? { sha1: f.content_hash.toLowerCase() } : undefined,
      };
    };

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    async function createUpload(dir: Obj, name: string, size: number) {
      const count = Math.max(1, Math.ceil(size / PART_SIZE));
      return api<{ file_id: string; upload_id: string; part_info_list: PartInfo[] }>("/adrive/v1.0/openFile/create", {
        drive_id: driveId,
        parent_file_id: id(dir),
        name,
        type: "file",
        check_name_mode: "ignore",
        size,
        part_info_list: Array.from({ length: count }, (_, i) => ({ part_number: i + 1 })),
      });
    }

    async function uploadUrl(fileId: string, uploadId: string, partNumber: number): Promise<string> {
      const r = await api<{ part_info_list: PartInfo[] }>("/adrive/v1.0/openFile/getUploadUrl", {
        drive_id: driveId,
        file_id: fileId,
        upload_id: uploadId,
        part_info_list: [{ part_number: partNumber }],
      });
      return r.part_info_list[0].upload_url;
    }

    async function putPart(url: string, body: BodyInit, length: number) {
      // Signed OSS URL: must not send a Content-Type header.
      const res = await ctx.fetch(url, { method: "PUT", headers: { "content-length": String(length) }, body });
      if (!res.ok && res.status !== 409 /* PartAlreadyExist */) {
        throw new DriverError("UPSTREAM", `part upload failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      }
    }

    async function complete(fileId: string, uploadId: string) {
      return toObj(await api<AliFile>("/adrive/v1.0/openFile/complete", { drive_id: driveId, file_id: fileId, upload_id: uploadId }));
    }

    const driver: Driver = {
      async init() {
        const info = await api<Record<string, string>>("/adrive/v1.0/user/getDriveInfo");
        driveId = info[`${c.driveType || "resource"}_drive_id`] || info.default_drive_id;
        if (!driveId) throw new DriverError("INVALID_CONFIG", `drive "${c.driveType}" not available for this account`);
      },

      async root() {
        return { id: c.rootFolderId || "root", name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        let marker = "";
        do {
          const r = await api<{ items: AliFile[]; next_marker: string }>("/adrive/v1.0/openFile/list", {
            drive_id: driveId,
            parent_file_id: id(dir),
            limit: 200,
            marker: marker || undefined,
            order_by: c.orderBy || undefined,
            order_direction: c.orderDirection || undefined,
          });
          for (const f of r.items) out.push(toObj(f));
          marker = r.next_marker;
        } while (marker);
        return out;
      },

      async link(file) {
        const r = await api<{ url: string; expiration?: string }>("/adrive/v1.0/openFile/getDownloadUrl", {
          drive_id: driveId,
          file_id: id(file),
          expire_sec: 14400,
        });
        if (!r.url) throw new DriverError("UPSTREAM", "no download url (file may be a livp / blocked file)");
        return { url: r.url, expiresAt: r.expiration ? Date.parse(r.expiration) - 60_000 : Date.now() + 3600_000 };
      },

      async mkdir(parent, name) {
        return toObj(
          await api<AliFile>("/adrive/v1.0/openFile/create", {
            drive_id: driveId,
            parent_file_id: id(parent),
            name,
            type: "folder",
            check_name_mode: "refuse",
          }),
        );
      },

      async rename(obj, newName) {
        return toObj(await api<AliFile>("/adrive/v1.0/openFile/update", { drive_id: driveId, file_id: id(obj), name: newName, check_name_mode: "refuse" }));
      },

      async move(obj, dst) {
        await api("/adrive/v1.0/openFile/move", { drive_id: driveId, file_id: id(obj), to_parent_file_id: id(dst), check_name_mode: "ignore" });
      },

      async copy(obj, dst) {
        await api("/adrive/v1.0/openFile/copy", { drive_id: driveId, file_id: id(obj), to_parent_file_id: id(dst), auto_rename: false });
      },

      async remove(obj) {
        const uri = c.removeWay === "delete" ? "/adrive/v1.0/openFile/delete" : "/adrive/v1.0/openFile/recyclebin/trash";
        await api(uri, { drive_id: driveId, file_id: id(obj) });
      },

      async put(dir, file) {
        const { body: sized, size: total } = await fileBody(file);
        const stream = new Response(sized).body!;
        const created = await createUpload(dir, file.name, total);
        let n = 0;
        for await (const chunk of chunkStream(stream, PART_SIZE)) {
          const info = created.part_info_list[n];
          // Pre-signed URLs expire after ~1h; refresh lazily for later parts.
          const url = n === 0 && info?.upload_url ? info.upload_url : await uploadUrl(created.file_id, created.upload_id, n + 1);
          await putPart(url, chunk, chunk.byteLength);
          n++;
        }
        if (n === 0) await putPart(created.part_info_list[0].upload_url, new Uint8Array(0), 0);
        return complete(created.file_id, created.upload_id);
      },

      // uploadId = "<file_id>|<upload_id>"
      multipart: {
        async init(dir, name, size) {
          const r = await createUpload(dir, name, size);
          return { uploadId: `${r.file_id}|${r.upload_id}`, partSize: PART_SIZE };
        },
        async part(_dir, _name, uploadId, partNumber, body, size) {
          const [fileId, up] = uploadId.split("|");
          const fl = await sizedBody(body, size);
          await putPart(await uploadUrl(fileId, up, partNumber), fl.body, size);
          return { etag: String(partNumber) };
        },
        async complete(_dir, _name, uploadId) {
          const [fileId, up] = uploadId.split("|");
          return complete(fileId, up);
        },
      },
    };
    return driver;
  },
});
