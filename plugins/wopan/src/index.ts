/**
 * 联通云盘 (WoPan, pan.wo.cn) driver. Id-based. Port of OpenList `wopan` + wopan-sdk-go.
 *
 * Every dispatcher request carries an MD5-signed header; the `param` body is AES-128-CBC
 * encrypted (key = first 16 chars of the access token for `wohome`, client secret for `api-user`).
 * Uploads use the `upload2C` endpoint in 8 MiB parts; the upstream's last part absorbs the
 * remainder (floor(size / 8 MiB) parts), which does not fit cf-pan's fixed-size multipart
 * contract, so only single-request `put` is offered.
 */
import { DriverError, defineDriver, errorFromStatus, fileBody, md5Hex, toBase64, fromBase64, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootFolderId: string;
  refreshToken: string;
  accessToken: string;
  familyId: string;
  sortRule: string;
}

const CLIENT_ID = "1001000021";
const CLIENT_SECRET = "XFmi9GS2hzk98jGX";
const APP_ID = "10000001";
const BASE = "https://panservice.mail.wo.cn";
const DEFAULT_ZONE = "https://tjupload.pan.wo.cn";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 Edg/114.0.1823.37";
const IV = new TextEncoder().encode("wNSOYIB1k1DjY5lA");
const PART_SIZE = 8 * 1024 * 1024;
const MIN_TOKEN_LEN = 16;

type Channel = "api-user" | "wohome";
type Json = Record<string, unknown>;

const SORT: Record<string, number> = { name_asc: 1, name_desc: 2, size_asc: 3, size_desc: 4, time_asc: 5, time_desc: 6 };

interface WoFile {
  fid: string;
  id: string;
  name: string;
  size: number;
  createTime: string;
  type: number;
  thumbUrl?: string;
}

/** "20230607214351" in UTC+8 → epoch ms. */
function parseTime(s: string): number | undefined {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(s ?? "");
  if (!m) return undefined;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 8 * 3600_000;
}

/** Go's time.Now().Format("20060102150405") in UTC+8 (the upstream's zone). */
function batchNo(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().replace(/\D/g, "").slice(0, 14);
}

async function aesKey(raw: string) {
  return crypto.subtle.importKey("raw", new TextEncoder().encode(raw.slice(0, 16)), "AES-CBC", false, ["encrypt", "decrypt"]);
}

export default defineDriver<Config>({
  manifest: {
    name: "wopan",
    displayName: "联通云盘",
    version: "1.0.0",
    sdk: 1,
    description: "China Unicom WoPan (pan.wo.cn).",
    openlist: ["WoPan"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "0" },
      {
        key: "refreshToken",
        label: "Refresh token",
        type: "password",
        help: "Provide a refresh token or an access token (at least 16 characters). Copy them from the pan.wo.cn web storage after logging in (SMS login cannot run headless).",
      },
      { key: "familyId", label: "Family id", type: "string", help: "Keep it empty if you want to use your personal drive" },
      {
        key: "sortRule",
        label: "Sort rule",
        type: "select",
        default: "name_asc",
        options: Object.keys(SORT).map((v) => ({ label: v, value: v })),
      },
      {
        key: "accessToken",
        label: "Access token",
        type: "password",
        help: "Optional when a refresh token is provided; it is refreshed automatically when missing or too short",
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const spaceType = () => (c.familyId ? "1" : "0");
    const userKey = aesKey(CLIENT_SECRET);
    let tokenKey: { token: string; key: Promise<CryptoKey> } | null = null;
    let refreshing: Promise<void> | null = null;
    let fileTypes: Record<string, { type: string }> | null = null;
    let zoneUrl = "";
    let defaultFamilyId = "";

    function keyFor(channel: Channel): Promise<CryptoKey> {
      if (channel === "api-user") return userKey;
      const t = c.accessToken ?? "";
      if (t.length < MIN_TOKEN_LEN) throw new DriverError("UNAUTHORIZED", "invalid access token");
      if (tokenKey?.token !== t) tokenKey = { token: t, key: aesKey(t) };
      return tokenKey.key;
    }

    async function encrypt(channel: Channel, param: Json): Promise<string> {
      const data = new TextEncoder().encode(JSON.stringify(param));
      const out = await crypto.subtle.encrypt({ name: "AES-CBC", iv: IV }, await keyFor(channel), data);
      return toBase64(out);
    }

    async function decrypt(channel: Channel, b64: string): Promise<string> {
      const out = await crypto.subtle.decrypt({ name: "AES-CBC", iv: IV }, await keyFor(channel), fromBase64(b64));
      return new TextDecoder().decode(out);
    }

    async function header(channel: Channel, key: string) {
      const resTime = Date.now();
      const reqSeq = 100000 + Math.floor(Math.random() * 8999);
      const version = "";
      const sign = await md5Hex(`${key}${resTime}${reqSeq}${channel}${version}`);
      return { key, resTime, reqSeq, channel, sign, version };
    }

    async function request<T = any>(channel: Channel, key: string, param: Json | null, other: Json, retry = true): Promise<T> {
      const body: Json = param === null ? other : { ...other, param: await encrypt(channel, param) };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
        origin: "https://pan.wo.cn",
        referer: "https://pan.wo.cn/",
        "user-agent": UA,
      };
      if (c.accessToken) headers.accesstoken = c.accessToken;
      const res = await ctx.fetch(`${BASE}/${channel}/dispatcher`, {
        method: "POST",
        headers,
        body: JSON.stringify({ header: await header(channel, key), body }),
      });
      const text = await res.text();
      if (!res.ok) throw errorFromStatus(res.status, `${key}: ${text.slice(0, 300)}`);
      let r: { STATUS?: string; MSG?: string; RSP?: { RSP_CODE?: string; RSP_DESC?: string; DATA?: unknown } };
      try {
        r = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", `${key}: invalid response`);
      }
      if (r.STATUS !== "200") throw new DriverError("UPSTREAM", `${key}: status ${r.STATUS}, msg: ${r.MSG}`);
      if (r.RSP?.RSP_CODE !== "0000") {
        // The SDK refreshes the token and retries once on any wohome error.
        if (channel !== "api-user" && retry && c.refreshToken) {
          await refreshToken();
          return request<T>(channel, key, param, other, false);
        }
        throw new DriverError("UPSTREAM", `${key}: rsp_code ${r.RSP?.RSP_CODE}, ${r.RSP?.RSP_DESC ?? ""}`);
      }
      const data = r.RSP.DATA;
      if (typeof data === "string") return JSON.parse(await decrypt(channel, data)) as T;
      return data as T;
    }

    const wohome = <T = any>(key: string, param: Json | null, other: Json = { secret: true }) => request<T>("wohome", key, param, other);

    function refreshToken(): Promise<void> {
      refreshing ??= (async () => {
        if (!c.refreshToken) throw new DriverError("UNAUTHORIZED", "access token expired and no refresh token configured");
        const r = await request<{ access_token?: string; refresh_token?: string }>(
          "api-user",
          "AppRefreshToken",
          { refreshToken: c.refreshToken, clientSecret: CLIENT_SECRET },
          { clientId: CLIENT_ID, secret: true },
        ).catch((e: unknown) => {
          throw new DriverError("UNAUTHORIZED", `refresh access token: ${DriverError.from(e).detail}`);
        });
        if (!r.access_token || r.access_token.length < MIN_TOKEN_LEN)
          throw new DriverError("UNAUTHORIZED", "refresh access token: the server returned an invalid access token");
        await ctx.saveConfig({ accessToken: r.access_token, refreshToken: r.refresh_token || c.refreshToken });
      })().finally(() => (refreshing = null));
      return refreshing;
    }

    async function fileType(name: string): Promise<string> {
      const i = name.lastIndexOf(".");
      if (i < 0) return "5";
      if (!fileTypes) {
        try {
          fileTypes = (await wohome<{ fileTypes: Record<string, { type: string }> }>("ClassifyRule", {}, { key: true })).fileTypes ?? {};
        } catch {
          return "5";
        }
      }
      return fileTypes[name.slice(i + 1)]?.type ?? "5";
    }

    const toObj = (f: WoFile): Obj => {
      const isDir = f.type === 0;
      return {
        id: f.id,
        name: f.name,
        size: f.size ?? 0,
        isDir,
        modified: parseTime(f.createTime),
        mime: isDir ? undefined : mimeFromName(f.name),
        thumb: f.thumbUrl || undefined,
        extra: { fid: f.fid },
      };
    };

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };
    const lists = (o: Obj) => ({ dirList: o.isDir ? [id(o)] : [], fileList: o.isDir ? [] : [id(o)] });

    async function listAll(dirId: string): Promise<Obj[]> {
      const out: Obj[] = [];
      const pageSize = 100;
      for (let pageNum = 0; ; pageNum++) {
        const param: Json = {
          spaceType: spaceType(),
          parentDirectoryId: dirId,
          pageNum,
          pageSize,
          sortRule: SORT[c.sortRule] ?? 1,
          clientId: CLIENT_ID,
        };
        if (c.familyId) param.familyId = c.familyId;
        const data = await wohome<{ files: WoFile[] }>("QueryAllFiles", param);
        const files = data.files ?? [];
        for (const f of files) out.push(toObj(f));
        if (files.length < pageSize) break;
      }
      return out;
    }

    async function rename(obj: Obj, newName: string) {
      const type = obj.isDir ? 0 : 1;
      const param: Json = {
        spaceType: spaceType(),
        type,
        fileType: type === 0 ? "0" : await fileType(newName),
        id: id(obj),
        name: newName,
        clientId: CLIENT_ID,
      };
      if (c.familyId) param.familyId = c.familyId;
      await wohome("RenameFileOrDirectory", param);
    }

    async function transfer(key: "MoveFile" | "CopyFile", obj: Obj, dst: Obj) {
      const param: Json = {
        targetDirId: id(dst),
        sourceType: spaceType(),
        targetType: spaceType(),
        ...lists(obj),
        secret: false,
        clientId: CLIENT_ID,
      };
      if (c.familyId) {
        param.fromFamilyId = c.familyId;
        param.familyId = c.familyId;
      }
      await wohome(key, param);
    }

    async function remove(obj: Obj) {
      await wohome("DeleteFile", { spaceType: spaceType(), vipLevel: "0", ...lists(obj), clientId: CLIENT_ID });
    }

    async function upload(dir: Obj, name: string, size: number, mime: string, stream: ReadableStream<Uint8Array>) {
      const fileInfo: Json = {
        spaceType: spaceType(),
        directoryId: id(dir),
        batchNo: batchNo(),
        fileName: name,
        fileSize: size,
        fileType: await fileType(name),
      };
      if (c.familyId) fileInfo.familyId = c.familyId;
      const fileInfoStr = await encrypt("wohome", fileInfo);
      const totalPart = Math.max(1, Math.floor(size / PART_SIZE));
      const uniqueId = String(Date.now());
      const reader = stream.getReader();
      let pending: Uint8Array | null = null;
      // Read exactly `n` bytes from the stream (the last part may be up to 2×PART_SIZE).
      async function readN(n: number): Promise<Uint8Array<ArrayBuffer>> {
        const buf = new Uint8Array(n);
        let got = 0;
        while (got < n) {
          let chunk = pending;
          pending = null;
          if (!chunk) {
            const r = await reader.read();
            if (r.done) throw new DriverError("UPSTREAM", "upload stream ended early");
            chunk = r.value;
          }
          const take = Math.min(n - got, chunk.length);
          buf.set(chunk.subarray(0, take), got);
          got += take;
          if (take < chunk.length) pending = chunk.subarray(take);
        }
        return buf;
      }
      let fid = "";
      let done = 0;
      for (let partIndex = 1; partIndex <= totalPart; partIndex++) {
        const partSize = partIndex === totalPart ? size - done : PART_SIZE;
        const data = await readN(partSize);
        const fd = new FormData();
        const fields: Record<string, string> = {
          uniqueId,
          accessToken: c.accessToken,
          fileName: name,
          psToken: "undefined",
          fileSize: String(size),
          totalPart: String(totalPart),
          channel: "wocloud",
          directoryId: id(dir),
          fileInfo: fileInfoStr,
          partSize: String(partSize),
          partIndex: String(partIndex),
        };
        for (const [k, v] of Object.entries(fields)) fd.append(k, v);
        fd.append("file", new Blob([data], { type: mime }), name);
        const res = await ctx.fetch(`${zoneUrl || DEFAULT_ZONE}/openapi/client/upload2C`, {
          method: "POST",
          headers: { origin: "https://pan.wo.cn", referer: "https://pan.wo.cn/", "user-agent": UA },
          body: fd,
        });
        const text = await res.text();
        if (!res.ok) throw errorFromStatus(res.status, `partIndex ${partIndex}: upload2C failed: ${text.slice(0, 300)}`);
        let r: { code?: string; msg?: string; data?: { fid?: string } };
        try {
          r = JSON.parse(text);
        } catch {
          throw new DriverError("UPSTREAM", `partIndex ${partIndex}: invalid upload2C response`);
        }
        if (r.code !== "0000") throw new DriverError("UPSTREAM", `partIndex ${partIndex}: upload2C failed with code ${r.code}, msg: ${r.msg}`);
        if (r.data?.fid) fid = r.data.fid;
        done += partSize;
      }
      reader.releaseLock();
      return fid;
    }

    const driver: Driver = {
      async init() {
        if ((c.accessToken ?? "").length < MIN_TOKEN_LEN) {
          if (!c.refreshToken)
            throw new DriverError("INVALID_CONFIG", `an access token of at least ${MIN_TOKEN_LEN} characters or a refresh token is required`);
          await refreshToken();
        }
        const [zone, fml] = await Promise.all([
          wohome<{ url: string }>("GetZoneInfo", { appId: APP_ID }, { key: true }),
          wohome<{ defaultHomeId: number }>("FamilyUserCurrentEncode", { clientId: CLIENT_ID }),
        ]);
        zoneUrl = zone?.url ?? "";
        defaultFamilyId = String(fml?.defaultHomeId ?? "");
      },

      async root() {
        return { id: c.rootFolderId || "0", name: "", size: 0, isDir: true };
      },

      list: (dir) => listAll(id(dir)),

      async link(file) {
        const fid = file.extra?.fid as string | undefined;
        if (!fid) throw new DriverError("INTERNAL", "missing fid");
        const r = await wohome<{ list: { fid: string; downloadUrl: string }[] }>("GetDownloadUrlV2", {
          type: "1",
          fidList: [fid],
          clientId: CLIENT_ID,
        });
        const url = r.list?.[0]?.downloadUrl;
        if (!url) throw new DriverError("UPSTREAM", "no download url returned");
        return { url };
      },

      async mkdir(parent, name) {
        const r = await wohome<{ id: string }>("CreateDirectory", {
          spaceType: spaceType(),
          familyId: c.familyId || defaultFamilyId,
          parentDirectoryId: id(parent),
          directoryName: name,
          clientId: CLIENT_ID,
        });
        return { id: r.id, name, size: 0, isDir: true, modified: Date.now() };
      },

      rename,
      move: (obj, dst) => transfer("MoveFile", obj, dst),
      copy: (obj, dst) => transfer("CopyFile", obj, dst),
      remove,

      async put(dir, file) {
        const { body, size } = await fileBody(file);
        const stream = new Response(body).body!;
        // WoPan does not overwrite (OpenList NoOverwriteUpload): park the old file under a temp name,
        // upload, then delete it, or restore it if the upload fails.
        const old = (await listAll(id(dir))).find((o) => !o.isDir && o.name === file.name && o.size > 0);
        const temp = `${file.name}.cfpan_tmp_${Date.now()}`;
        if (old) await rename(old, temp);
        try {
          await upload(dir, file.name, size, file.mime || mimeFromName(file.name), stream);
        } catch (e) {
          if (old) await rename(old, file.name).catch(() => {});
          throw e;
        }
        if (old) await remove(old);
      },
    };
    return driver;
  },
});
