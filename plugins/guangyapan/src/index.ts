/**
 * 光鸭云盘 (GuangYaPan) driver, ported from OpenList's `guangyapan`. Id-based.
 *
 * Login priority: access token → refresh token → two-stage SMS login driven by config saves
 * (1: phone number + "Send code" → save; 2: fill the SMS code → save).
 */
import { DriverError, chunkStream, defineDriver, errorFromStatus, fileBody, mimeFromName, sizedBody, type Driver, type Obj } from "@cf-pan/sdk";
import { ossAbortMultipart, ossCompleteMultipart, ossInitMultipart, ossPutObject, ossUploadPart, type OssTarget } from "./oss";

interface Config {
  rootPath: string;
  phoneNumber: string;
  captchaToken: string;
  sendCode: boolean;
  verifyCode: string;
  verificationId: string;
  accessToken: string;
  refreshToken: string;
  clientId: string;
  deviceId: string;
  deviceSign: string;
  pageSize: number;
  orderBy: number;
  sortType: number;
}

const ACCOUNT = "https://account.guangyapan.com";
const API = "https://api.guangyapan.com";
const RATE_INTERVAL = 500;
const MP_PART_SIZE = 16 * 1024 * 1024;

interface FileItem {
  fileId: string;
  fileName: string;
  fileSize: number;
  resType: number;
  ctime: number;
  utime: number;
}

interface ApiResp<T = Record<string, never>> {
  code: number;
  msg: string;
  data: T;
}

interface UploadToken {
  taskId: string;
  objectPath: string;
  bucketName: string;
  endPoint: string;
  fullEndPoint: string;
  accessKeyID: string;
  secretAccessKey: string;
  sessionToken: string;
  creds?: { accessKeyID?: string; secretAccessKey?: string; sessionToken?: string };
}

interface MpState {
  taskId: string;
  target: OssTarget | null;
  key: string;
  uploadId: string;
}

const isSuccessMsg = (msg?: string) => {
  const m = (msg ?? "").trim();
  return m === "" || m.toLowerCase() === "success";
};
const isUploadAlreadyDone = (msg?: string) => ["上传已完成", "upload completed", "already uploaded", "秒传成功"].includes((msg ?? "").trim().toLowerCase());
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const unixMs = (v: number) => (v > 0 ? v * 1000 : undefined);

function normalizeDeviceId(v = ""): string {
  const s = v.trim().toLowerCase().replace(/-/g, "");
  return /^[0-9a-f]{32}$/.test(s) ? s : "";
}

function normalizePhoneE164(phone = ""): string {
  let p = phone.trim();
  if (!p) return "";
  p = p.replace(/ /g, "");
  if (p.startsWith("+")) return p.startsWith("+86") && p.length > 3 ? "+86 " + p.slice(3) : p;
  let digits = p.replace(/[^0-9]/g, "");
  if (digits.startsWith("86") && digits.length > 11) digits = digits.slice(2);
  return digits.length === 11 ? "+86 " + digits : p;
}

function calcUploadPartSize(size: number): number {
  const MB = 1024 * 1024;
  const GB = 1024 * MB;
  if (size <= 100 * MB) return MB;
  if (size <= 16 * GB) return 2 * MB;
  if (size <= 160 * GB) return 4 * MB;
  return 8 * MB;
}

export default defineDriver<Config>({
  manifest: {
    name: "guangyapan",
    displayName: "光鸭云盘",
    version: "1.0.0",
    sdk: 1,
    description: "GuangYaPan (光鸭云盘) cloud drive.",
    openlist: ["GuangYaPan"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootPath", label: "Root path", type: "string", default: "", help: "Full path in GuangYaPan cloud drive" },
      { key: "phoneNumber", label: "Phone number", type: "string", help: "Phone number for SMS login, e.g. +86 13800000000" },
      { key: "captchaToken", label: "Captcha token", type: "password", help: "Captcha token required by /v1/auth/verification" },
      { key: "sendCode", label: "Send code", type: "boolean", default: false, help: "Set true and save to send SMS code, it auto-resets to false after sending" },
      { key: "verifyCode", label: "Verify code", type: "string", help: "SMS verification code used with phone_number; fill then save to finish login" },
      { key: "verificationId", label: "Verification id", type: "string", help: "Auto-generated after sending SMS code; do not edit manually" },
      { key: "accessToken", label: "Access token", type: "password", help: "Bearer access token (optional if refresh_token is provided)" },
      { key: "refreshToken", label: "Refresh token", type: "password", help: "Refresh token for auto-login/auto-refresh" },
      { key: "clientId", label: "Client id", type: "string", required: true, help: "Client ID for GuangYaPan API, must be provided" },
      { key: "deviceId", label: "Device id", type: "string", help: "Optional custom device id (32 hex chars), auto-generated when empty" },
      { key: "deviceSign", label: "Device sign", type: "string", help: "Optional custom X-Device-Sign header (generated from device_id when empty)" },
      { key: "pageSize", label: "Page size", type: "number", default: 100 },
      { key: "orderBy", label: "Order by", type: "number", default: 3, help: "Sort field used by the file list (0-4)" },
      { key: "sortType", label: "Sort type", type: "number", default: 1, help: "Sort direction used by the file list (0 or 1)" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const clientId = (c.clientId ?? "").trim();
    let deviceId = "";
    let deviceSign = "";
    let rootId = "";
    let refreshing: Promise<void> | null = null;
    const nextAt = new Map<string, number>();

    const pageSize = () => (c.pageSize > 0 ? c.pageSize : 100);
    const orderBy = () => (c.orderBy >= 0 ? c.orderBy : 3);
    const sortType = () => (c.sortType === 0 || c.sortType === 1 ? c.sortType : 1);
    const access = () => (c.accessToken ?? "").trim();
    const refreshTokenValue = () => (c.refreshToken ?? "").trim();

    function accountHeaders(extra: Record<string, string> = {}): Record<string, string> {
      return {
        accept: "application/json, text/plain, */*",
        "content-type": "application/json",
        "x-device-model": "chrome%2F147.0.0.0",
        "x-device-name": "PC-Chrome",
        "x-device-sign": deviceSign,
        "x-net-work-type": "NONE",
        "x-os-version": "MacIntel",
        "x-platform-version": "1",
        "x-protocol-version": "301",
        "x-provider-name": "NONE",
        "x-sdk-version": "9.0.2",
        "x-client-id": clientId,
        "x-client-version": "0.0.1",
        "x-device-id": deviceId,
        ...extra,
      };
    }

    /** Account-server call; returns the parsed body plus an error message when it failed. */
    async function account<T extends { error?: string; error_description?: string }>(
      method: string,
      path: string,
      body?: unknown,
      headers?: Record<string, string>,
    ): Promise<{ data: T; failed: boolean; message: string }> {
      const res = await ctx.fetch(ACCOUNT + path, { method, headers: accountHeaders(headers), body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      let data = {} as T;
      try {
        data = text ? JSON.parse(text) : data;
      } catch {}
      const message = (data.error_description ?? "").trim() || (data.error ?? "").trim() || text.trim().slice(0, 300) || `status=${res.status}`;
      return { data, failed: res.status >= 400 || !!data.error, message };
    }

    async function validateToken(): Promise<void> {
      const r = await account<{ sub?: string; error?: string }>("GET", "/v1/user/me", undefined, { authorization: "Bearer " + access() });
      if (r.failed) throw new DriverError("UNAUTHORIZED", `validate token failed: ${r.message}`);
      if (!(r.data.sub ?? "").trim()) throw new DriverError("UNAUTHORIZED", "validate token failed: empty user sub");
    }

    function refreshToken(): Promise<void> {
      refreshing ??= (async () => {
        if (!refreshTokenValue()) throw new DriverError("UNAUTHORIZED", "refresh_token is empty");
        const r = await account<{ access_token?: string; refresh_token?: string; error?: string; error_description?: string }>("POST", "/v1/auth/token", {
          client_id: clientId,
          grant_type: "refresh_token",
          refresh_token: refreshTokenValue(),
        });
        const at = (r.data.access_token ?? "").trim();
        if (r.failed || !at) throw new DriverError("UNAUTHORIZED", `refresh token failed: ${r.message}`);
        await ctx.saveConfig({ accessToken: at, refreshToken: (r.data.refresh_token ?? "").trim() || refreshTokenValue() });
      })().finally(() => (refreshing = null));
      return refreshing;
    }

    async function ensureAccessToken(): Promise<void> {
      if (access()) return;
      if (!refreshTokenValue()) throw new DriverError("UNAUTHORIZED", "not logged in, please re-init storage");
      await refreshToken();
    }

    async function rateWait(path: string): Promise<void> {
      const now = Date.now();
      const at = Math.max(now, nextAt.get(path) ?? 0);
      nextAt.set(path, at + RATE_INTERVAL);
      if (at > now) await sleep(at - now);
    }

    async function postAPI<T = Record<string, never>>(path: string, body: unknown): Promise<ApiResp<T>> {
      await ensureAccessToken();
      await rateWait(path);
      const send = () =>
        ctx.fetch(API + path, {
          method: "POST",
          headers: { accept: "application/json, text/plain, */*", "content-type": "application/json", did: deviceId, dt: "4", authorization: "Bearer " + access() },
          body: JSON.stringify(body),
        });
      let res = await send();
      if (res.status === 401 || res.status === 403) {
        if (!refreshTokenValue()) throw errorFromStatus(res.status, `request failed: ${(await res.text()).slice(0, 300)}`);
        await res.body?.cancel();
        await refreshToken();
        res = await send();
      }
      const text = await res.text();
      if (!res.ok) throw errorFromStatus(res.status, `request failed: ${text.slice(0, 300)}`);
      try {
        return (text ? JSON.parse(text) : {}) as ApiResp<T>;
      } catch {
        throw new DriverError("UPSTREAM", `invalid response: ${text.slice(0, 200)}`);
      }
    }

    async function checked<T = Record<string, never>>(what: string, path: string, body: unknown): Promise<ApiResp<T>> {
      const r = await postAPI<T>(path, body);
      if (!isSuccessMsg(r.msg)) throw new DriverError("UPSTREAM", `${what} failed: code=${r.code} msg=${(r.msg ?? "").trim()}`);
      return r;
    }

    async function waitTaskDone(taskId: string): Promise<void> {
      for (let i = 0; i < 30; i++) {
        const r = await checked<{ status: number }>("get task status", "/nd.bizuserres.s/v1/get_task_status", { taskId });
        const status = r.data?.status;
        if (status === 2) return;
        if (status === -1 || status === 3) throw new DriverError("UPSTREAM", `task ${taskId} failed with status=${status}`);
        if (i < 29) await sleep(300);
      }
      throw new DriverError("UPSTREAM", `task ${taskId} timeout`);
    }

    async function taskOp(what: string, path: string, body: unknown): Promise<void> {
      const r = await checked<{ taskId?: string }>(what, path, body);
      const taskId = (r.data?.taskId ?? "").trim();
      if (taskId) await waitTaskDone(taskId);
    }

    async function findChildFolderId(parentId: string, name: string): Promise<string> {
      let seen = 0;
      for (let page = 0; page < 10000; page++) {
        const r = await checked<{ total: number; list: FileItem[] }>("list files", "/nd.bizuserres.s/v1/file/get_file_list", {
          parentId,
          page,
          pageSize: pageSize(),
          orderBy: orderBy(),
          sortType: sortType(),
        });
        const list = r.data?.list ?? [];
        for (const item of list) {
          seen++;
          if (item.resType === 2 && item.fileName === name) return item.fileId;
        }
        if (list.length < pageSize() || (r.data.total > 0 && seen >= r.data.total)) break;
      }
      throw new DriverError("NOT_FOUND", `resolve root folder path failed: folder "${name}" not found under ${parentId ? "parent " + parentId : "/"}`);
    }

    async function prepareRoot(): Promise<void> {
      let parentId = "";
      for (const name of (c.rootPath ?? "").trim().replace(/\\/g, "/").split("/")) {
        if (name) parentId = await findChildFolderId(parentId, name);
      }
      rootId = parentId;
    }

    // ------------------------------------------------------------------ SMS login

    async function ensureCaptchaToken(force: boolean): Promise<void> {
      if (!force && c.captchaToken) return;
      const phone = normalizePhoneE164(c.phoneNumber);
      const r = await account<{ captcha_token?: string; error?: string; error_description?: string }>(
        "POST",
        "/v1/shield/captcha/init",
        { client_id: clientId, action: "POST:/v1/auth/verification", device_id: deviceId, meta: { username: phone, phone_number: phone, VERIFICATION_PHONE: phone } },
        c.captchaToken ? { "x-captcha-token": c.captchaToken } : undefined,
      );
      const token = (r.data.captcha_token ?? "").trim();
      if (r.failed || !token) throw new DriverError("UNAUTHORIZED", `init captcha token failed: ${r.message}`);
      await ctx.saveConfig({ captchaToken: token });
    }

    async function requestVerificationId(retried = false): Promise<string> {
      const r = await account<{ verification_id?: string; error?: string; error_description?: string }>(
        "POST",
        "/v1/auth/verification",
        { phone_number: normalizePhoneE164(c.phoneNumber), target: "ANY", client_id: clientId },
        c.captchaToken ? { "x-captcha-token": c.captchaToken } : undefined,
      );
      const id = (r.data.verification_id ?? "").trim();
      if (r.failed || !id) {
        if (!retried && ((r.data.error ?? "").includes("captcha_invalid") || (r.data.error_description ?? "").includes("captcha_token expired"))) {
          const ok = await ensureCaptchaToken(true).then(
            () => true,
            () => false,
          );
          if (ok) return requestVerificationId(true);
        }
        throw new DriverError("UNAUTHORIZED", `request verification failed: ${r.message}`);
      }
      return id;
    }

    async function loginBySMSCode(): Promise<void> {
      const verificationId = (c.verificationId ?? "").trim() || (await requestVerificationId());
      const code = c.verifyCode.trim();
      const step2 = await account<{ verification_token?: string; error?: string; error_description?: string }>("POST", "/v1/auth/verification/verify", {
        verification_id: verificationId,
        verification_code: code,
        client_id: clientId,
      });
      const vt = (step2.data.verification_token ?? "").trim();
      if (step2.failed || !vt) throw new DriverError("UNAUTHORIZED", `verify code failed: ${step2.message}`);
      const out = await account<{ access_token?: string; refresh_token?: string; error?: string; error_description?: string }>("POST", "/v1/auth/signin", {
        verification_code: code,
        verification_token: vt,
        username: normalizePhoneE164(c.phoneNumber),
        client_id: clientId,
      });
      const at = (out.data.access_token ?? "").trim();
      if (out.failed || !at) throw new DriverError("UNAUTHORIZED", `signin failed: ${out.message}`);
      await ctx.saveConfig({ accessToken: at, refreshToken: (out.data.refresh_token ?? "").trim(), verificationId: "", verifyCode: "" });
    }

    // ------------------------------------------------------------------ upload

    async function getUploadToken(parentId: string, name: string, size: number): Promise<{ token: UploadToken; done: boolean }> {
      const r = await postAPI<UploadToken>("/nd.bizuserres.s/v1/get_res_center_token", { capacity: 2, name, parentId, res: { fileSize: size } });
      const msg = (r.msg ?? "").trim();
      if (!isSuccessMsg(msg) && !isUploadAlreadyDone(msg)) throw new DriverError("UPSTREAM", `get upload token failed: ${msg}`);
      const t = r.data;
      if (!t?.taskId) throw new DriverError("UPSTREAM", "get upload token failed: empty task id");
      t.accessKeyID ||= t.creds?.accessKeyID ?? "";
      t.secretAccessKey ||= t.creds?.secretAccessKey ?? "";
      t.sessionToken ||= t.creds?.sessionToken ?? "";
      if (!(t.endPoint ?? "").trim()) t.endPoint = (t.fullEndPoint ?? "").trim();
      const ep = (t.endPoint ?? "").trim();
      if (ep && !/^https?:\/\//.test(ep)) {
        const full = (t.fullEndPoint ?? "").trim();
        const bucket = (t.bucketName ?? "").trim();
        if (full) t.endPoint = full;
        else if (bucket) t.endPoint = ep.startsWith(bucket + ".") ? "https://" + ep : `https://${bucket}.${ep}`;
        else t.endPoint = "https://" + ep;
      }
      return { token: t, done: r.code === 156 || isUploadAlreadyDone(msg) };
    }

    /** normalizeOSSEndpoint: strip the bucket from the host; the OSS client adds it back. */
    function ossTarget(t: UploadToken): OssTarget {
      if (!t.objectPath || !t.bucketName || !t.endPoint || !t.accessKeyID || !t.secretAccessKey) throw new DriverError("UPSTREAM", "upload token is incomplete");
      let endpoint = t.endPoint.trim();
      if (!/^https?:\/\//.test(endpoint)) endpoint = "https://" + endpoint;
      try {
        const u = new URL(endpoint);
        const bucket = t.bucketName.trim();
        if (bucket && u.host.startsWith(bucket + ".")) u.host = u.host.slice(bucket.length + 1);
        endpoint = u.origin;
      } catch {}
      return { endpoint, bucket: t.bucketName, accessKeyId: t.accessKeyID, accessKeySecret: t.secretAccessKey, securityToken: t.sessionToken };
    }

    async function waitUploadTaskInfo(taskId: string): Promise<void> {
      for (let i = 0; i < 300; i++) {
        const r = await postAPI<{ fileId?: string }>("/nd.bizuserres.s/v1/file/get_info_by_task_id", { taskId });
        if (r.data?.fileId) return;
        if (![145, 146, 147, 155, 163, 0].includes(r.code) && (r.msg ?? "").trim()) {
          throw new DriverError("UPSTREAM", `upload task failed: code=${r.code} msg=${r.msg.trim()}`);
        }
        if (i < 299) await sleep(1000);
      }
      throw new DriverError("UPSTREAM", `upload task ${taskId} timeout`);
    }

    const toObj = (item: FileItem): Obj => {
      const isDir = item.resType === 2;
      return {
        id: item.fileId,
        name: item.fileName,
        size: item.fileSize ?? 0,
        isDir,
        modified: unixMs(item.utime),
        created: unixMs(item.ctime),
        mime: isDir ? undefined : mimeFromName(item.fileName),
      };
    };
    const id = (o: Obj) => (o.id ?? "").trim();

    const driver: Driver = {
      async init() {
        if (!clientId) throw new DriverError("INVALID_CONFIG", "client_id is required, please provide a valid client_id");
        deviceId = normalizeDeviceId(c.deviceId) || crypto.randomUUID().replace(/-/g, "");
        if (deviceId !== c.deviceId) await ctx.saveConfig({ deviceId });
        deviceSign = (c.deviceSign ?? "").trim() || "wdi10." + deviceId;

        let lastErr = "";
        if (access()) {
          try {
            await validateToken();
            return prepareRoot();
          } catch (e) {
            lastErr = e instanceof Error ? e.message : String(e);
          }
        }
        if (refreshTokenValue()) {
          try {
            await refreshToken();
            await validateToken();
            return prepareRoot();
          } catch (e) {
            lastErr = e instanceof Error ? e.message : String(e);
          }
        }
        if ((c.phoneNumber ?? "").trim()) {
          if ((c.verifyCode ?? "").trim()) {
            await loginBySMSCode();
            await validateToken();
            return prepareRoot();
          }
          if (c.sendCode) {
            // send_code is reset either way so a failing send is not retried on every request.
            let verificationId = "";
            try {
              await ensureCaptchaToken(false);
              verificationId = await requestVerificationId();
            } catch (e) {
              await ctx.saveConfig({ verificationId: "", sendCode: false });
              throw new DriverError("INVALID_CONFIG", `SMS send failed: ${e instanceof Error ? e.message : e}. Please check captcha_token and set send_code=true to retry.`);
            }
            await ctx.saveConfig({ verificationId, sendCode: false });
            throw new DriverError("INVALID_CONFIG", "SMS sent successfully. Please fill verify_code and save to complete login.");
          }
          throw new DriverError("INVALID_CONFIG", "fill verify_code (or set send_code to receive one) and save to complete login");
        }
        throw new DriverError(
          "UNAUTHORIZED",
          `login failed: provide a valid access_token, or refresh_token, or phone_number + verify_code + captcha_token${lastErr ? ` (${lastErr})` : ""}`,
        );
      },

      async root() {
        return { id: rootId, name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        for (let page = 0; page < 10000; page++) {
          const r = await checked<{ total: number; list: FileItem[] }>("list files", "/userres/v1/file/get_file_list", {
            parentId: dir.id ?? "",
            page,
            pageSize: pageSize(),
            orderBy: orderBy(),
            sortType: sortType(),
          });
          const list = r.data?.list ?? [];
          for (const item of list) out.push(toObj(item));
          if (list.length < pageSize() || (r.data.total > 0 && out.length >= r.data.total)) break;
        }
        return out;
      },

      async link(file) {
        if (file.isDir) throw new DriverError("NOT_FOUND", "not a file");
        const r = await postAPI<{ signedURL?: string; downloadUrl?: string }>("/nd.bizuserres.s/v1/get_res_download_url", { fileId: file.id ?? "" });
        const url = (r.data?.signedURL ?? "").trim() || (r.data?.downloadUrl ?? "").trim();
        if (!url) throw new DriverError("UPSTREAM", `empty download url${r.msg ? ": " + r.msg : ""}`);
        return { url };
      },

      async mkdir(parent, dirName) {
        const name = dirName.trim();
        if (!name) throw new DriverError("UPSTREAM", "dir name is empty");
        await checked("make dir", "/nd.bizuserres.s/v1/file/create_dir", { parentId: parent.id ?? "", dirName: name });
      },

      async rename(obj, newName) {
        const name = newName.trim();
        if (!id(obj) || !name) throw new DriverError("UPSTREAM", "file id or new name is empty");
        await checked("rename", "/nd.bizuserres.s/v1/file/rename", { fileId: id(obj), newName: name });
      },

      async remove(obj) {
        await taskOp("delete", "/nd.bizuserres.s/v1/file/delete_file", { fileIds: [id(obj)] });
      },

      async move(obj, dst) {
        await taskOp("move", "/nd.bizuserres.s/v1/file/move_file", { fileIds: [id(obj)], parentId: dst.id ?? "" });
      },

      async copy(obj, dst) {
        await taskOp("copy", "/nd.bizuserres.s/v1/file/copy_file", { fileIds: [id(obj)], parentId: dst.id ?? "" });
      },

      async put(dir, file) {
        const name = file.name.trim();
        if (!name) throw new DriverError("UPSTREAM", "file name is empty");
        const { body, size } = await fileBody(file);
        const { token, done } = await getUploadToken(dir.id ?? "", name, size);
        const taskId = token.taskId.trim();
        if (done) {
          await new Response(body).body?.cancel();
          return waitUploadTaskInfo(taskId);
        }
        const target = ossTarget(token);
        if (size === 0) {
          await ossPutObject(ctx.fetch, target, token.objectPath, "");
        } else {
          const uploadId = await ossInitMultipart(ctx.fetch, target, token.objectPath, true);
          try {
            const parts: { partNumber: number; etag: string }[] = [];
            for await (const chunk of chunkStream(new Response(body).body!, calcUploadPartSize(size))) {
              const partNumber = parts.length + 1;
              parts.push({ partNumber, etag: await ossUploadPart(ctx.fetch, target, token.objectPath, uploadId, partNumber, chunk) });
            }
            await ossCompleteMultipart(ctx.fetch, target, token.objectPath, uploadId, parts);
          } catch (e) {
            await ossAbortMultipart(ctx.fetch, target, token.objectPath, uploadId).catch(() => {});
            throw e;
          }
        }
        if (taskId) await waitUploadTaskInfo(taskId);
      },

      // uploadId = key of an MpState record in ctx.state (keeps the OSS STS credentials server-side).
      multipart: {
        async init(dir, name, size) {
          const { token, done } = await getUploadToken(dir.id ?? "", name.trim(), size);
          const st: MpState = { taskId: token.taskId.trim(), target: null, key: "", uploadId: "" };
          if (!done) {
            st.target = ossTarget(token);
            st.key = token.objectPath;
            st.uploadId = await ossInitMultipart(ctx.fetch, st.target, st.key, true);
          }
          const key = crypto.randomUUID();
          await ctx.state.set(`mp:${key}`, st, 86400);
          return { uploadId: key, partSize: MP_PART_SIZE };
        },
        async part(_dir, _name, key, partNumber, body, size) {
          const st = await ctx.state.get<MpState>(`mp:${key}`);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          if (!st.target) {
            await body.cancel();
            return { etag: String(partNumber) };
          }
          const { body: sized } = await sizedBody(body, size);
          return { etag: await ossUploadPart(ctx.fetch, st.target, st.key, st.uploadId, partNumber, sized) };
        },
        async complete(_dir, _name, key, parts) {
          const st = await ctx.state.get<MpState>(`mp:${key}`);
          if (!st) throw new DriverError("NOT_FOUND", "upload session expired");
          if (st.target) await ossCompleteMultipart(ctx.fetch, st.target, st.key, st.uploadId, parts);
          await ctx.state.delete(`mp:${key}`);
          if (st.taskId) await waitUploadTaskInfo(st.taskId);
        },
        async abort(_dir, _name, key) {
          const st = await ctx.state.get<MpState>(`mp:${key}`);
          if (st?.target) await ossAbortMultipart(ctx.fetch, st.target, st.key, st.uploadId).catch(() => {});
          await ctx.state.delete(`mp:${key}`);
        },
      },
    };
    return driver;
  },
});
