/**
 * 天翼云盘 TV (api.cloud.189.cn, FAMILY_TV client) driver. Id-based; personal or family cloud.
 *
 * Login is a QR scan: with no access token, init fetches a login UUID and fails with it in the
 * message; open/scan it in the 天翼云盘 app, then retry the mount. The resulting e189 access token
 * is saved to the config; session keys/secrets live in `ctx.state` and are renewed from it.
 *
 * Upload uses the "old" resumable upload API, which needs the file MD5 before the upload starts,
 * so files are buffered in memory (limited to MAX_BUFFER).
 */
import { DriverError, defineDriver, errorFromStatus, fileBody, hmacHex, mimeFromName, toHex, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootFolderId: string;
  accessToken: string;
  orderBy: "filename" | "filesize" | "lastOpTime";
  orderDirection: "asc" | "desc";
  type: "personal" | "family";
  familyId: string;
}

interface Session {
  loginName: string;
  sessionKey: string;
  sessionSecret: string;
  familySessionKey: string;
  familySessionSecret: string;
}

const API = "https://api.cloud.189.cn";
const TV_APP_KEY = "600100885";
const TV_APP_SECRET = "fe5734c74c2f96a38157f420b32dc995";
const CLIENT_UA = "EcloudTV/6.5.5 (PJX110; unknown; home02) Android/35";
const DOWNLOAD_UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const MAX_BUFFER = 64 * 1024 * 1024;

const CLIENT_SUFFIX: Record<string, string> = {
  clientType: "FAMILY_TV",
  version: "6.5.5",
  channelId: "home02",
  clientSn: "unknown",
  model: "PJX110",
  osFamily: "Android",
  osVersion: "35",
  networkAccessMode: "WIFI",
  telecomsOperator: "46011",
};

/** 189 ids exceed 2^53; quote long integers before JSON.parse so they survive as strings. */
const parseJson = (text: string): any => JSON.parse(text.replace(/([:\[,]\s*)(-?\d{16,})(?=\s*[,}\]])/g, '$1"$2"'));

const MONTHS: Record<string, string> = { Jan: "01", Feb: "02", Mar: "03", Apr: "04", May: "05", Jun: "06", Jul: "07", Aug: "08", Sep: "09", Oct: "10", Nov: "11", Dec: "12" };

/** "2006-01-02 15:04:05" or "Jan 2, 2006[,] 3:04:05 PM", optionally with "+08"/"-07"; default China time. */
function parseTime(s?: string): number | undefined {
  if (!s) return undefined;
  const v = s.replace(/[  ]/g, " ").trim();
  let m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})(?: ([+-]\d{2}))?$/.exec(v);
  if (m) {
    const t = Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${m[7] ?? "+08"}:00`);
    return Number.isNaN(t) ? undefined : t;
  }
  m = /^([A-Z][a-z]{2}) (\d{1,2}), (\d{4}),? (\d{1,2}):(\d{2}):(\d{2}) (AM|PM)(?: ([+-]\d{2}))?$/.exec(v);
  if (m && MONTHS[m[1]]) {
    let h = Number(m[4]) % 12;
    if (m[7] === "PM") h += 12;
    const t = Date.parse(`${m[3]}-${MONTHS[m[1]]}-${m[2].padStart(2, "0")}T${String(h).padStart(2, "0")}:${m[5]}:${m[6]}${m[8] ?? "+08"}:00`);
    return Number.isNaN(t) ? undefined : t;
  }
  return undefined;
}

const xmlTag = (xml: string, tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];
const urlPath = (u: string) => /:\/\/[^/]+((\/[^/\s?#]+)*)/.exec(u)?.[1] ?? "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Error detection for the four response shapes 189 uses (see OpenList RespErr). */
function respError(d: any): string | undefined {
  if (!d || typeof d !== "object") return undefined;
  if (d.res_code !== undefined && d.res_code !== 0 && d.res_code !== "" && d.res_code !== "0")
    return `res_code: ${d.res_code}, res_msg: ${d.res_message ?? ""}`;
  if (d.code && d.code !== "SUCCESS") return `code: ${d.code}, msg: ${d.msg || d.message || ""}`;
  if (d.errorCode) return `err_code: ${d.errorCode}, err_msg: ${d.errorMsg ?? ""}`;
  if (d.error) return `error: ${d.error}, message: ${d.message ?? ""}`;
  return undefined;
}

function toDriverError(msg: string, status: number): DriverError {
  if (/NotFound|NotExist/i.test(msg)) return new DriverError("NOT_FOUND", msg);
  if (/AlreadyExist|SameName/i.test(msg)) return new DriverError("ALREADY_EXISTS", msg);
  if (/InvalidSessionKey|userSessionBO is null|InvalidAccessToken/i.test(msg)) return new DriverError("UNAUTHORIZED", msg);
  return status >= 400 ? errorFromStatus(status, msg) : new DriverError("UPSTREAM", msg);
}

/** Parse a JSON or XML (`<error>…` / `<file>…`) body into a plain object. */
function parseBody(text: string): any {
  const t = text.trim();
  if (!t) return {};
  if (t.startsWith("<")) {
    if (/<error>/.test(t)) return { code: xmlTag(t, "code"), message: xmlTag(t, "message") };
    return { id: xmlTag(t, "id"), name: xmlTag(t, "name"), size: xmlTag(t, "size"), md5: xmlTag(t, "md5"), createDate: xmlTag(t, "createDate") };
  }
  try {
    return parseJson(t);
  } catch {
    return { error: "invalid response", message: t.slice(0, 200) };
  }
}

export default defineDriver<Config>({
  manifest: {
    name: "189-tv",
    displayName: "天翼云盘 TV",
    version: "1.0.0",
    sdk: 1,
    description: "China Telecom 189 Cloud via the TV client API (QR login), personal or family cloud.",
    openlist: ["189CloudTV"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "rootFolderId", label: "Root folder ID", type: "string", default: "-11", help: "Personal root is -11; leave empty for the family cloud root." },
      {
        key: "accessToken",
        label: "Access token",
        type: "password",
        help: "Leave empty and save: the mount error shows a login link. Scan it as a QR code (or open it) with the 天翼云盘 app, then save again; the token is filled in automatically.",
      },
      {
        key: "orderBy",
        label: "Order by",
        type: "select",
        default: "filename",
        options: ["filename", "filesize", "lastOpTime"].map((v) => ({ label: v, value: v })),
      },
      { key: "orderDirection", label: "Order direction", type: "select", default: "asc", options: ["asc", "desc"].map((v) => ({ label: v, value: v })) },
      { key: "type", label: "Type", type: "select", default: "personal", options: ["personal", "family"].map((v) => ({ label: v, value: v })) },
      { key: "familyId", label: "Family ID", type: "string", help: "Detected automatically for the family cloud when empty." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const isFamily = c.type === "family";
    let rootId = c.rootFolderId ?? "";
    if (isFamily && rootId === "-11") rootId = "";
    if (!isFamily && rootId === "") rootId = "-11";

    let session: Session | null = null;
    let refreshInflight: Promise<Session> | null = null;

    async function appKeyHeaders(url: string, method: string): Promise<Record<string, string>> {
      const ts = Date.now();
      return {
        Timestamp: String(ts),
        "X-Request-ID": crypto.randomUUID(),
        AppKey: TV_APP_KEY,
        AppSignature: (await hmacHex("SHA-1", TV_APP_SECRET, `AppKey=${TV_APP_KEY}&Operate=${method}&RequestURI=${urlPath(url)}&Timestamp=${ts}`)).toUpperCase(),
      };
    }

    /** Unsigned-session request signed with the TV app key (login endpoints). */
    async function appKeyGet<T = any>(path: string, params: Record<string, string> = {}): Promise<T> {
      const url = API + path;
      const u = new URL(url);
      for (const [k, v] of Object.entries({ ...CLIENT_SUFFIX, ...params })) u.searchParams.set(k, v);
      const res = await ctx.fetch(u.toString(), {
        headers: { accept: "application/json;charset=UTF-8", "user-agent": CLIENT_UA, ...(await appKeyHeaders(url, "GET")) },
      });
      const data = parseBody(await res.text());
      const err = respError(data);
      if (err || !res.ok) throw toDriverError(`${path}: ${err ?? `HTTP ${res.status}`}`, res.status);
      return data as T;
    }

    async function loginMerge(): Promise<Session> {
      if (!c.accessToken) throw new DriverError("UNAUTHORIZED", "189 TV: not logged in, re-save the mount to start a QR login");
      const r = await appKeyGet<Session>("/family/manage/loginFamilyMerge.action", { e189AccessToken: c.accessToken });
      session = {
        loginName: r.loginName,
        sessionKey: r.sessionKey,
        sessionSecret: r.sessionSecret,
        familySessionKey: r.familySessionKey,
        familySessionSecret: r.familySessionSecret,
      };
      await ctx.state.set("session", session);
      return session;
    }

    const refreshSession = () => (refreshInflight ??= loginMerge().finally(() => (refreshInflight = null)));

    async function getSession(): Promise<Session> {
      if (session) return session;
      session = await ctx.state.get<Session>("session");
      return session ?? refreshSession();
    }

    async function signHeaders(url: string, method: string, family: boolean): Promise<Record<string, string>> {
      const s = await getSession();
      const key = family ? s.familySessionKey : s.sessionKey;
      const secret = family ? s.familySessionSecret : s.sessionSecret;
      const date = new Date().toUTCString();
      return {
        Date: date,
        SessionKey: key,
        "X-Request-ID": crypto.randomUUID(),
        Signature: (await hmacHex("SHA-1", secret, `SessionKey=${key}&Operate=${method}&RequestURI=${urlPath(url)}&Date=${date}`)).toUpperCase(),
      };
    }

    /**
     * Session-signed request. `query` goes into the URL, `form` into an urlencoded body.
     * The body must be replayable (it is resent after a session refresh).
     */
    async function request<T = any>(
      url: string,
      method: "GET" | "POST" | "PUT",
      opts: { query?: Record<string, string>; form?: Record<string, string>; headers?: Record<string, string>; body?: Uint8Array<ArrayBuffer>; family?: boolean } = {},
    ): Promise<T> {
      const family = opts.family ?? false;
      for (let attempt = 0; ; attempt++) {
        const u = new URL(url);
        for (const [k, v] of Object.entries({ ...CLIENT_SUFFIX, ...opts.query })) u.searchParams.set(k, v);
        const headers: Record<string, string> = {
          accept: "application/json;charset=UTF-8",
          "user-agent": CLIENT_UA,
          ...opts.headers,
          ...(await signHeaders(url, method, family)),
        };
        let body: BodyInit | undefined = opts.body;
        if (opts.form) {
          headers["content-type"] = "application/x-www-form-urlencoded";
          body = new URLSearchParams(opts.form).toString();
        }
        const res = await ctx.fetch(u.toString(), { method, headers, body });
        const text = await res.text();
        if (/userSessionBO is null|InvalidSessionKey/.test(text)) {
          if (attempt < 2) {
            try {
              await refreshSession();
            } catch {
              await ctx.saveConfig({ accessToken: "" });
              throw new DriverError("UNAUTHORIZED", "189 TV session expired; re-save the mount to log in again");
            }
            continue;
          }
          await ctx.saveConfig({ accessToken: "" });
          throw new DriverError("UNAUTHORIZED", "189 TV session expired after retry");
        }
        const data = parseBody(text);
        const err = respError(data);
        const what = urlPath(url).split("/").pop();
        // A failed resumable PUT due to a broken input stream is tolerated (status is re-queried).
        if (err && !(method === "PUT" && data.code === "InputStreamReadError")) throw toDriverError(`${what}: ${err}`, res.status);
        if (!res.ok && method !== "PUT") throw errorFromStatus(res.status, `${what}: ${text.slice(0, 200)}`);
        return data as T;
      }
    }

    const id = (o: Obj) => {
      if (o.id === undefined) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no id`);
      return o.id;
    };

    const fileObj = (f: any): Obj => ({
      id: String(f.id),
      name: f.name,
      size: Number(f.size ?? 0),
      isDir: false,
      modified: parseTime(f.lastOpTime ?? f.createDate),
      created: parseTime(f.createDate),
      mime: mimeFromName(f.name ?? ""),
      thumb: f.icon?.smallUrl || undefined,
      hash: f.md5 ? { md5: String(f.md5).toLowerCase() } : undefined,
    });

    const folderObj = (f: any): Obj => ({
      id: String(f.id),
      name: f.name,
      size: 0,
      isDir: true,
      modified: parseTime(f.lastOpTime),
      created: parseTime(f.createDate),
    });

    const apiUrl = (action: string) => `${API}${isFamily ? "/family/file" : ""}/${action}`;

    async function batch(type: "MOVE" | "COPY" | "DELETE", obj: Obj, target: string, other: Record<string, string>, interval: number) {
      const form: Record<string, string> = {
        type,
        taskInfos: JSON.stringify([{ fileId: id(obj), fileName: obj.name, isFolder: obj.isDir ? 1 : 0 }]),
      };
      if (target !== "") form.targetFolderId = target;
      if (isFamily) form.familyId = c.familyId;
      Object.assign(form, other);
      const r = await request<{ taskId: string }>(`${API}/batch/createBatchTask.action`, "POST", { form, family: isFamily });
      for (let i = 0; i < 150; i++) {
        const s = await request<{ taskStatus: number }>(`${API}/batch/checkBatchTask.action`, "POST", { form: { type, taskId: String(r.taskId) } });
        if (s.taskStatus === 2) throw new DriverError("ALREADY_EXISTS", "there is a conflict with the target object");
        if (s.taskStatus === 4) return;
        await sleep(interval);
      }
      throw new DriverError("UPSTREAM", `${type} task did not finish in time`);
    }

    async function qrLogin() {
      const uuid = await ctx.state.get<string>("qr_uuid");
      if (!uuid) {
        const r = await appKeyGet<{ uuid?: string }>("/family/manage/getQrCodeUUID.action");
        if (!r.uuid) throw new DriverError("UPSTREAM", "uuidInfo is empty");
        await ctx.state.set("qr_uuid", r.uuid, 600);
        throw new DriverError(
          "UNAUTHORIZED",
          `need verify: scan this as a QR code (or open it) with the 天翼云盘 app, then reload: ${r.uuid}`,
        );
      }
      let r: { accessToken?: string };
      try {
        r = await appKeyGet<{ accessToken?: string }>("/family/manage/qrcodeLoginResult.action", { uuid });
      } catch (e) {
        throw new DriverError("UNAUTHORIZED", `QR login not confirmed yet (${uuid}): ${DriverError.from(e).detail}`);
      }
      if (!r.accessToken) throw new DriverError("UNAUTHORIZED", `QR login not confirmed yet: ${uuid}`);
      await ctx.state.delete("qr_uuid");
      await ctx.saveConfig({ accessToken: r.accessToken });
    }

    async function isLogin(): Promise<boolean> {
      if (!session) session = await ctx.state.get<Session>("session");
      if (!session) return false;
      try {
        await request(`${API}/getUserInfo.action`, "GET");
        return true;
      } catch {
        return false;
      }
    }

    async function familyId(): Promise<string> {
      const r = await request<{ familyInfoResp?: { familyId: string | number; remarkName: string }[] }>(
        `${API}/family/manage/getFamilyList.action`,
        "GET",
        { family: true },
      );
      const infos = r.familyInfoResp ?? [];
      if (!infos.length) throw new DriverError("INVALID_CONFIG", "cannot get family id automatically, please input family_id");
      const s = await getSession();
      const hit = infos.find((i) => (s.loginName ?? "").includes(i.remarkName));
      return String((hit ?? infos[0]).familyId);
    }

    async function uploadStatus(uploadFileId: string): Promise<any> {
      const query: Record<string, string> = { uploadFileId, resumePolicy: "1" };
      if (isFamily) query.familyId = c.familyId;
      return request(isFamily ? `${API}/family/file/getFamilyFileStatus.action` : `${API}/getUploadFileStatus.action`, "GET", { query, family: isFamily });
    }

    const driver: Driver = {
      async init() {
        if (!c.accessToken) await qrLogin();
        if (!(await isLogin())) await refreshSession();
        if (isFamily && !c.familyId) await ctx.saveConfig({ familyId: await familyId() });
      },

      async root() {
        return { id: rootId, name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const out: Obj[] = [];
        const pageSize = 130;
        for (let pageNum = 1; ; pageNum++) {
          const query: Record<string, string> = {
            folderId: id(dir),
            fileType: "0",
            mediaAttr: "0",
            iconOption: "5",
            pageNum: String(pageNum),
            pageSize: String(pageSize),
            descending: c.orderDirection === "desc" ? "true" : "false",
          };
          if (isFamily) {
            query.familyId = c.familyId;
            query.orderBy = { filename: "1", filesize: "2", lastOpTime: "3" }[c.orderBy] ?? "1";
          } else {
            query.recursive = "0";
            query.orderBy = c.orderBy || "filename";
          }
          const r = await request<{ fileListAO?: { count: number; fileList?: any[]; folderList?: any[] } }>(apiUrl("listFiles.action"), "GET", {
            query,
            family: isFamily,
          });
          const ao = r.fileListAO;
          if (!ao || ao.count === 0) break;
          const folders = ao.folderList ?? [];
          const files = ao.fileList ?? [];
          for (const f of folders) out.push(folderObj(f));
          for (const f of files) out.push(fileObj(f));
          if (folders.length + files.length < pageSize) break;
        }
        return out;
      },

      async link(file) {
        const query: Record<string, string> = { fileId: id(file) };
        if (isFamily) query.familyId = c.familyId;
        else Object.assign(query, { dt: "3", flag: "1" });
        const r = await request<{ fileDownloadUrl?: string }>(apiUrl("getFileDownloadUrl.action"), "GET", { query, family: isFamily });
        if (!r.fileDownloadUrl) throw new DriverError("UPSTREAM", "no download url");
        let url = r.fileDownloadUrl.replace(/&amp;/g, "&").replace("http://", "https://");
        const res = await ctx.fetch(url, { headers: { "user-agent": DOWNLOAD_UA }, redirect: "manual" });
        await res.body?.cancel();
        if (res.status === 302) url = res.headers.get("location") ?? url;
        return { url, headers: { "user-agent": DOWNLOAD_UA }, expiresAt: Date.now() + 10 * 60_000 };
      },

      async mkdir(parent, name) {
        const query: Record<string, string> = { folderName: name, relativePath: "" };
        if (isFamily) Object.assign(query, { familyId: c.familyId, parentId: id(parent) });
        else query.parentFolderId = id(parent);
        return folderObj(await request(apiUrl("createFolder.action"), "POST", { query, family: isFamily }));
      },

      async rename(obj, newName) {
        const query: Record<string, string> = {};
        if (isFamily) query.familyId = c.familyId;
        if (obj.isDir) Object.assign(query, { folderId: id(obj), destFolderName: newName });
        else Object.assign(query, { fileId: id(obj), destFileName: newName });
        const r = await request(apiUrl(obj.isDir ? "renameFolder.action" : "renameFile.action"), isFamily ? "GET" : "POST", { query, family: isFamily });
        return obj.isDir ? folderObj(r) : fileObj(r);
      },

      async move(obj, dst) {
        await batch("MOVE", obj, id(dst), { targetFileName: dst.name }, 400);
      },

      async copy(obj, dst) {
        await batch("COPY", obj, id(dst), { targetFileName: dst.name }, 1000);
      },

      async remove(obj) {
        await batch("DELETE", obj, "", {}, 200);
      },

      async put(dir, file) {
        if (file.size > MAX_BUFFER) throw new DriverError("NOT_SUPPORTED", `189 TV uploads need the whole file in memory; files over ${MAX_BUFFER >> 20} MiB are not supported`);
        const { body } = await fileBody(file);
        const data = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(await new Response(body).arrayBuffer());
        if (data.length > MAX_BUFFER) throw new DriverError("NOT_SUPPORTED", `files over ${MAX_BUFFER >> 20} MiB are not supported`);
        const size = data.length;
        const md5 = toHex(new Uint8Array(await crypto.subtle.digest("MD5", data)));

        let status: any = isFamily
          ? await request(`${API}/family/file/createFamilyFile.action`, "POST", {
              query: { familyId: c.familyId, parentId: id(dir), fileMd5: md5, fileName: file.name, fileSize: String(size), resumePolicy: "1" },
              family: true,
            })
          : await request(`${API}/createUploadFile.action`, "POST", {
              form: { parentFolderId: id(dir), fileName: file.name, size: String(size), md5, opertype: "3", flag: "1", resumePolicy: "1", isLog: "0" },
            });
        const uploadFileId = String(status.uploadFileId);
        const done = (s: any) => Number(s.dataSize ?? 0) + Number(s.size ?? 0);

        for (let i = 0; done(status) < size && Number(status.fileDataExists) !== 1; i++) {
          if (i >= 5) throw new DriverError("UPSTREAM", "upload did not complete");
          const headers: Record<string, string> = { ResumePolicy: "1" };
          if (isFamily) Object.assign(headers, { FamilyId: c.familyId, UploadFileId: uploadFileId });
          else headers["Edrive-UploadFileId"] = uploadFileId;
          await request(status.fileUploadUrl, "PUT", { headers, body: data.subarray(done(status)), family: isFamily });
          status = { ...status, ...(await uploadStatus(uploadFileId)) };
        }

        const commit = isFamily
          ? await request(status.fileCommitUrl, "POST", { headers: { ResumePolicy: "1", UploadFileId: uploadFileId, FamilyId: c.familyId }, family: true })
          : await request(status.fileCommitUrl, "POST", { form: { opertype: "3", resumePolicy: "1", uploadFileId, isLog: "0" } });
        return fileObj({ ...commit, lastOpTime: commit.createDate });
      },
    };
    return driver;
  },
});
