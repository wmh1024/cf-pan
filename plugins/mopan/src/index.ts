/**
 * 天翼云盘·魔盘 (MoPan, mopan.sc.189.cn) driver. Id-based. Port of OpenList `mopan` + mopan-sdk-go.
 *
 * Every request carries a random 16-byte AES key, RSA-encrypted (PKCS#1 v1.5) in the
 * `encrypted-key` header; the JSON body and the device info are AES-128-ECB encrypted with it,
 * and encrypted responses are decrypted with the same key.
 *
 * Upload is not offered: `initMultiUpload` needs the whole-file MD5 and every 10 MiB slice MD5
 * before the first byte is sent, which would require reading (buffering) the file twice.
 */
import { DriverError, defineDriver, errorFromStatus, md5Hex, mimeFromName, toBase64, fromBase64, type Driver, type Obj } from "@cf-pan/sdk";
import { aesEcbDecrypt, aesEcbEncrypt, rsaEncryptPkcs1 } from "./crypto";

interface Config {
  phone: string;
  password: string;
  smsCode: string;
  rootFolderId: string;
  cloudId: string;
  orderBy: "filename" | "filesize" | "lastOpTime";
  orderDirection: "asc" | "desc";
  deviceInfo: string;
}

const PROXY = "https://mopan.sc.189.cn/mopanproxy";
const FAMILY = `${PROXY}/family`;
const AUTH = `${PROXY}/auth`;

const PUBLIC_KEY_V2 =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAgRb5UBbJFi3DFnxMxqqWZ0waO5a+dXLih6g47tT8H0ie+uYT3L7" +
  "nte63Cm04KX7HRovmN6zHI60m/gg6gukvqYqUtf3R2tP0i8T3KtWSZFjGqcDFLF2yvj3ntZUwU0/O3wZT3CbxOz2YoA6YXz" +
  "c0MlAjc8tu/YpBxN5CsO9auiaVSODiCNiUCFqEGBiHvQiRsX08bTOfSaTPw3SEavO24tknjAUahP/++uz2JOgLTN+zY0nmh" +
  "RZD3ArrPM84dtrldByc7g2kCwxSU3OsCpYuBZ8Po/Q/09p+Xpz2YP9dBGNnFR3sHIQcNA2Fj/nyNLRNw7FnWAcRwOvQhl8h" +
  "NqC40wIDAQAB";
const PUBLIC_KEY_V1 =
  "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAzDzuXrkkYjcb0N2/oiZXxNNaYM0PKPZE0aXeCJWo/VBSFE3+Q/1m5u1hI7y6U6OP8Kj5w6BStHU4lqs3/OOW" +
  "G8GYKqGD6pz+b8Vp6m22lk8/7lL9375w2siAz+xSWwovAIKTfbMRwUsmJWoGI2vxrwok6jJoWacP6GcsI335cD7fNsHSOFYTb7SCjKWvAowsHhAWu7W8oP7bB3HE3Xth" +
  "6Wy/gbZl/4Hp9rJU8w44/1Hc6O+uzfw4ZNtE0E4cIsK40XifW5SSokpCQkIlPNKHRuzjIuGQRbCjvl682M/DixSouc4whOcOB6Rf102p2XaKvrmmT1OXCA4dFkRa5rjA" +
  "pQIDAQAB";

/** Field order of the SDK's DeviceInfo struct (it is marshalled in this order). */
const DEVICE_KEYS = [
  "deviceNo",
  "mp_remoteType",
  "mp_remoteChannel",
  "mp_version",
  "mp_version_code",
  "mp_deviceSerialNum",
  "mp_manufcaturer",
  "mp_model",
  "mp_os",
  "mp_osVersion",
  "mp_osVersion2",
] as const;

const defaultDevice = (): Record<string, unknown> => ({
  deviceNo: "1104a897925070c638d",
  mp_remoteType: "3",
  mp_remoteChannel: "100",
  mp_version: "1.1.202",
  mp_version_code: 145,
  mp_deviceSerialNum: crypto.randomUUID().replace(/-/g, ""),
  mp_manufcaturer: "Windows端",
  mp_model: "",
  mp_os: "windows",
  mp_osVersion: "31",
  mp_osVersion2: "12",
});

type Json = Record<string, unknown>;

interface MoFolder {
  id: string;
  name: string;
  createDate?: string;
  lastOpTime?: string;
}
interface MoFile extends MoFolder {
  size: number | string;
  md5?: string;
  icon?: { smallUrl?: string };
}
interface Session {
  phone: string;
  token: string;
  userId: string;
}

/** Go encoding/json marshals maps with sorted keys. */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Json)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as Json)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

/** "2006-01-02 15:04:05" in UTC+8 → epoch ms. */
function parseTime(s?: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(s ?? "");
  if (!m) return undefined;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 8 * 3600_000;
}

function versionGte(a: string, b: string): boolean {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0;
  }
  return true;
}

class MoError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

export default defineDriver<Config>({
  manifest: {
    name: "mopan",
    displayName: "魔盘",
    version: "1.0.0",
    sdk: 1,
    description: "MoPan (mopan.sc.189.cn). Warning: the service may store your password in clear text.",
    openlist: ["MoPan"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "phone", label: "Phone", type: "string", required: true },
      { key: "password", label: "Password", type: "password", required: true },
      {
        key: "smsCode",
        label: "SMS code",
        type: "string",
        help: "input 'send' send sms; save, then enter the received code and save again",
      },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "", help: "Empty = the \"/文件\" folder" },
      { key: "cloudId", label: "Cloud id", type: "string", help: "Shared cloud space id; empty = personal space" },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "filename",
        options: ["filename", "filesize", "lastOpTime"].map((v) => ({ label: v, value: v })),
      },
      { key: "orderDirection", label: "Order direction", type: "select", default: "asc", options: ["asc", "desc"].map((v) => ({ label: v, value: v })) },
      { key: "deviceInfo", label: "Device info", type: "text", help: "JSON device info; generated automatically when empty" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    let device: Record<string, unknown> = defaultDevice();
    let rootId = c.rootFolderId;
    let relogging: Promise<Session> | null = null;

    const share = (j: Json): Json => (c.cloudId ? { ...j, source: 2, cloudId: c.cloudId } : j);

    async function rawRequest<T = any>(url: string, data: Json | null, auth: string): Promise<T> {
      const key = crypto.randomUUID().slice(0, 16);
      const keyBytes = new TextEncoder().encode(key);
      const version = String(device.mp_version ?? "");
      const deviceJson = `{${DEVICE_KEYS.map((k) => `${JSON.stringify(k)}:${JSON.stringify(device[k] ?? (k === "mp_version_code" ? 0 : ""))}`).join(",")}}`;
      const headers: Record<string, string> = {
        authorization: auth,
        remoteInfo: toBase64(await aesEcbEncrypt(keyBytes, new TextEncoder().encode(deviceJson))),
        "user-agent": "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30",
      };
      if (versionGte(version, "1.1.202")) {
        headers.version = version;
        headers["encrypted-key"] = toBase64(await rsaEncryptPkcs1(PUBLIC_KEY_V2, keyBytes));
      } else {
        headers["encrypted-key"] = toBase64(await rsaEncryptPkcs1(PUBLIC_KEY_V1, keyBytes));
      }
      let body: string | undefined;
      if (data) {
        headers["content-type"] = "application/json";
        body = toBase64(await aesEcbEncrypt(keyBytes, new TextEncoder().encode(stableStringify(data))));
      }
      const res = await ctx.fetch(url, { method: "POST", headers, body });
      let text = await res.text();
      if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
        text = new TextDecoder().decode(await aesEcbDecrypt(keyBytes, fromBase64(text.slice(1, -1))));
      }
      let r: { code?: number; message?: string; data?: unknown } = {};
      try {
        // Ids may be bare integers beyond 2^53 (the SDK's String type); keep them exact.
        r = JSON.parse(text.replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));
      } catch {
        if (res.status !== 401 && !res.ok) throw errorFromStatus(res.status, text.slice(0, 200));
      }
      const code = res.status === 401 ? 401 : Number(r.code ?? 0);
      if (code !== 200) throw new MoError(code, `Code:${code}, Message:${r.message ?? ""}`);
      return r.data as T;
    }

    async function login(): Promise<Session> {
      let resp: { token: string; userCloudStorageRelations?: { path: string; folderId: string }[] };
      try {
        if (c.smsCode) {
          resp = await rawRequest(`${AUTH}/through/login/sms`, { phone: c.phone, smsCode: c.smsCode }, "");
        } else {
          const time = Date.now();
          const random = Math.fround(Math.random()).toFixed(20);
          const sign = await md5Hex(`${c.phone}${c.password}${time}${random}`);
          resp = await rawRequest(`${AUTH}/through/login/pwd`, { phone: c.phone, password: c.password, random, time, sign }, "");
        }
      } catch (e) {
        throw new DriverError("UNAUTHORIZED", `login failed: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        if (c.smsCode) await ctx.saveConfig({ smsCode: "" });
      }
      const token = resp.token.startsWith("Bearer") ? resp.token : `Bearer ${resp.token}`;
      const info = await rawRequest<{ userId: string }>(`${FAMILY}/user/info/getUserInfo`, {}, token);
      const session = { phone: c.phone, token, userId: info.userId };
      await ctx.state.set("session", session);
      if (!rootId) {
        for (const r of resp.userCloudStorageRelations ?? []) if (r.path === "/文件") rootId = r.folderId;
        if (rootId) await ctx.saveConfig({ rootFolderId: rootId });
      }
      return session;
    }

    function relogin(): Promise<Session> {
      relogging ??= login().finally(() => (relogging = null));
      return relogging;
    }

    /** Cached session, ignored when it belongs to another account (config changed). */
    async function cached(): Promise<Session | null> {
      const s = await ctx.state.get<Session>("session");
      return s && s.phone === c.phone ? s : null;
    }

    async function session(): Promise<Session> {
      return (await cached()) ?? relogin();
    }

    async function api<T = any>(url: string, data: Json): Promise<T> {
      const s = await session();
      try {
        return await rawRequest<T>(url, data, s.token);
      } catch (e) {
        if (e instanceof MoError && e.code === 401) {
          const s2 = await relogin();
          return rawRequest<T>(url, data, s2.token).catch((e2) => {
            throw toDriverError(e2);
          });
        }
        throw toDriverError(e);
      }
    }

    function toDriverError(e: unknown): unknown {
      if (!(e instanceof MoError)) return e;
      if (e.code === 401) return new DriverError("UNAUTHORIZED", e.message);
      if (e.code === 404) return new DriverError("NOT_FOUND", e.message);
      if (e.code === 403) return new DriverError("FORBIDDEN", e.message);
      return new DriverError("UPSTREAM", e.message);
    }

    const id = (o: Obj) => {
      if (!o.id) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const folderObj = (f: MoFolder): Obj => ({
      id: String(f.id),
      name: f.name,
      size: 0,
      isDir: true,
      modified: parseTime(f.lastOpTime),
      created: parseTime(f.createDate),
    });

    const fileObj = (f: MoFile): Obj => ({
      id: String(f.id),
      name: f.name,
      size: Number(f.size) || 0,
      isDir: false,
      modified: parseTime(f.lastOpTime),
      created: parseTime(f.createDate),
      mime: mimeFromName(f.name),
      thumb: f.icon?.smallUrl || undefined,
      hash: f.md5 ? { md5: f.md5.toLowerCase() } : undefined,
    });

    async function task(obj: Obj, dst: Obj, taskType: "MOVE" | "COPY") {
      const s = await session();
      const owner = c.cloudId || s.userId;
      const source = c.cloudId ? 2 : 1;
      const t = await api<{ taskIdList: string[]; taskType: string; targetFolderId: string }>(`${FAMILY}/task/status/addTask`, {
        userOrCloudId: owner,
        source,
        taskType,
        targetUserOrCloudId: owner,
        targetSource: source,
        targetType: 1,
        targetFolderId: id(dst),
        taskStatusDetailDTOList: [{ fileId: id(obj), isFolder: obj.isDir, fileName: obj.name }],
      });
      for (let count = 0; count < 5; count++) {
        const st = await api<{ taskId: string; taskStatus: number }>(`${FAMILY}/task/status/checkBatchTask`, {
          taskId: t.taskIdList[0],
          taskType: t.taskType,
          targetType: 1,
          targetFolderId: t.targetFolderId,
          targetSource: source,
          targetUserOrCloudId: owner,
        });
        if (st.taskStatus === 2) {
          await api(`${FAMILY}/task/status/cancelBatchTask`, { taskId: st.taskId, taskType: t.taskType });
          throw new DriverError("ALREADY_EXISTS", "file name conflict");
        }
        if (st.taskStatus === 4) return;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    const driver: Driver = {
      async init() {
        if (c.deviceInfo?.trim()) {
          try {
            device = { ...device, ...JSON.parse(c.deviceInfo) };
          } catch {
            // Invalid JSON: keep the default device, as OpenList does.
          }
        }
        const deviceStr = JSON.stringify(Object.fromEntries(DEVICE_KEYS.map((k) => [k, device[k]])));
        if (deviceStr !== c.deviceInfo) await ctx.saveConfig({ deviceInfo: deviceStr });

        if (c.smsCode?.includes("send")) {
          await ctx.saveConfig({ smsCode: "" });
          try {
            await rawRequest(`${AUTH}/through/auth/getSmsCode`, { phone: c.phone }, "");
          } catch (e) {
            throw new DriverError("UPSTREAM", `send sms: ${e instanceof Error ? e.message : String(e)}`);
          }
          throw new DriverError("INVALID_CONFIG", "please enter the SMS code");
        }
        if (c.smsCode || !rootId || !(await cached())) await relogin();
        if (!rootId) throw new DriverError("INVALID_CONFIG", "root folder id not found; set it manually");
      },

      async root() {
        return { id: rootId, name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        for (let page = 1; ; page++) {
          const d = await api<{ fileListAO?: { folderList?: MoFolder[]; fileList?: MoFile[] } }>(
            `${FAMILY}/file/listFiles`,
            share({
              folderId: id(dir),
              pageNum: String(page),
              source: 1,
              type: 1,
              remark: 60,
              fileType: 0,
              mediaType: 0,
              orderBy: c.orderBy || "filename",
              descending: c.orderDirection === "desc",
              pageSize: "1024",
              mediaAttr: 1,
              iconOption: 1,
            }),
          );
          const folders = d.fileListAO?.folderList ?? [];
          const files = d.fileListAO?.fileList ?? [];
          if (folders.length + files.length === 0) break;
          for (const f of folders) out.push(folderObj(f));
          for (const f of files) out.push(fileObj(f));
        }
        return out;
      },

      async link(file) {
        const d = await api<{ downloadUrl: string }>(
          `${FAMILY}/file/getFileDownloadUrl`,
          share({ fileId: id(file), forcedGet: 0, ifShort: false, limitRate: "10485760", source: 1 }),
        );
        if (!d?.downloadUrl) throw new DriverError("UPSTREAM", "no download url returned");
        let url = d.downloadUrl.replace(/&amp;/g, "&").replace("http://", "https://");
        const res = await ctx.fetch(url, { redirect: "manual" });
        await res.body?.cancel();
        if (res.status === 302) url = res.headers.get("location") ?? url;
        return { url };
      },

      async mkdir(parent, name) {
        const f = await api<MoFolder>(`${FAMILY}/file/createFolder`, share({ folderName: name, parentFolderId: id(parent), relativePath: "/", source: 1 }));
        return folderObj({ ...f, name: f.name || name });
      },

      async rename(obj, newName) {
        if (obj.isDir) await api(`${FAMILY}/file/renameFolder`, share({ folderId: id(obj), destFolderName: newName, source: 1 }));
        else await api(`${FAMILY}/file/renameFile`, share({ fileId: id(obj), destFileName: newName, source: 1 }));
      },

      move: (obj, dst) => task(obj, dst, "MOVE"),
      copy: (obj, dst) => task(obj, dst, "COPY"),

      async remove(obj) {
        await api(
          `${FAMILY}/recycle/deleteToRecycle`,
          share({ source: 1, type: 1, taskInfos: [{ fileId: id(obj), isFolder: obj.isDir, fileName: obj.name }] }),
        );
      },
    };
    return driver;
  },
});
