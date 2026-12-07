/**
 * WPS 云盘 / 金山文档 driver (cookie auth).
 *
 * Tree layout (as in OpenList): the mount root lists the account's groups (team/personal spaces);
 * below a group are its folders and files. Objects carry `{ kind, groupId, fileId }` in `extra`.
 *
 * Uploads: `create_update` needs the SHA-1 and SHA-256 of the whole file before the upload URL
 * is handed out, so `put` has to buffer the file in memory. It is therefore limited to
 * MAX_PUT_SIZE to stay inside the Worker memory limit; WPS has no chunked upload API to fall back to.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, toHex, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootFolderPath: string;
  cookie: string;
  mode: "Personal" | "Business";
  customUa: string;
}

const ENDPOINT_BUSINESS = "https://365.kdocs.cn";
const ENDPOINT_PERSONAL = "https://drive.wps.cn";
const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const MAX_PUT_SIZE = 64 * 1024 * 1024;

type Kind = "root" | "group" | "folder" | "file";

interface LoginState {
  companyid?: number;
  is_company_account?: boolean;
}

interface Group {
  group_id: number;
  name: string;
}

interface FileInfo {
  groupid: number;
  parentid: number;
  fname: string;
  fsize: number;
  ftype: string;
  ctime: number;
  mtime: number;
  id: number;
  file_perms_acl?: { download?: number };
}

interface UploadInfo {
  result?: string;
  msg?: string;
  method?: string;
  url?: string;
  store?: string;
  request?: { headers?: Record<string, string>; formData?: Record<string, string> };
  response?: { expect_code?: number[]; args_etag?: string; args_key?: string };
}

interface Ext {
  kind: Kind;
  groupId: number;
  fileId: number;
  canDownload?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function normalizeETag(v: string): string {
  v = v.trim();
  if (v.startsWith("W/")) v = v.slice(2).trim();
  return v.replace(/^"+|"+$/g, "");
}

function extractXMLTag(v: string, tag: string): string {
  const s = v.trim();
  if (!s) return "";
  const ls = s.toLowerCase();
  const open = `<${tag.toLowerCase()}>`;
  const close = `</${tag.toLowerCase()}>`;
  let i = ls.indexOf(open);
  if (i < 0) return "";
  i += open.length;
  const j = ls.indexOf(close, i);
  if (j < 0) return "";
  return s.slice(i, j).trim().replace(/&quot;/g, "").replace(/^["']+|["']+$/g, "");
}

function respArg(arg: string | undefined, headers: Headers, body: string): string {
  const a = (arg ?? "").trim();
  if (!a) return "";
  const l = a.toLowerCase();
  if (l.startsWith("header.")) {
    const h = a.slice(7).trim();
    return h ? (headers.get(h) ?? "").trim() : "";
  }
  if (l.startsWith("body.")) {
    const k = a.slice(5).trim();
    if (!k) return "";
    try {
      const v = JSON.parse(body)?.[k];
      return typeof v === "string" ? v.trim() : "";
    } catch {
      return "";
    }
  }
  return "";
}

/** Read a stream into one buffer, at most `max` bytes (preallocated when the size is known). */
async function readAll(stream: ReadableStream<Uint8Array>, size: number, max: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooBig = () => new DriverError("NOT_SUPPORTED", `files above ${max / 1048576} MiB cannot be uploaded (the file must be hashed in memory first)`);
  if (size > max) {
    await stream.cancel();
    throw tooBig();
  }
  let buf = new Uint8Array(size >= 0 ? size : 1 << 20);
  let n = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.length > buf.length) {
      if (size >= 0 || n + value.length > max) {
        await reader.cancel();
        throw size >= 0 ? new DriverError("UPSTREAM", "stream longer than declared size") : tooBig();
      }
      const next = new Uint8Array(Math.min(max, Math.max(buf.length * 2, n + value.length)));
      next.set(buf.subarray(0, n));
      buf = next;
    }
    buf.set(value, n);
    n += value.length;
  }
  if (size >= 0 && n !== size) throw new DriverError("UPSTREAM", `stream size mismatch: got ${n}, expected ${size}`);
  return buf.subarray(0, n);
}

export default defineDriver<Config>({
  manifest: {
    name: "wps",
    displayName: "WPS 云盘",
    version: "1.0.0",
    sdk: 1,
    description: "WPS cloud drive / Kdocs (personal or business) via browser cookie.",
    openlist: ["WPS"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "rootFolderPath",
        label: "Root folder path",
        type: "string",
        default: "/",
        help: "`/` lists all groups; otherwise `/<group name>/<folder>/…`.",
      },
      {
        key: "cookie",
        label: "Cookie",
        type: "password",
        required: true,
        help: "Log in at www.kdocs.cn (or drive.wps.cn) in a browser and copy the whole `Cookie` request header.",
      },
      {
        key: "mode",
        label: "Mode",
        type: "select",
        default: "Personal",
        options: ["Personal", "Business"].map((v) => ({ label: v, value: v })),
      },
      { key: "customUa", label: "Custom UA", type: "string" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const ua = () => c.customUa || DEFAULT_UA;

    async function login(): Promise<LoginState | null> {
      const cached = await ctx.state.get<LoginState>("login");
      if (cached) return cached;
      const res = await ctx.fetch("https://account.kdocs.cn/api/v3/islogin", {
        headers: { cookie: c.cookie, accept: "application/json", "user-agent": ua() },
      });
      const text = await res.text();
      if (!res.ok) throw errorFromStatus(res.status === 403 ? 401 : res.status, `failed to check login status: ${text.slice(0, 200)}`);
      let data: LoginState;
      try {
        data = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", "invalid islogin response");
      }
      await ctx.state.set("login", data, 3600);
      return data;
    }

    async function isPersonal(): Promise<boolean> {
      const l = await login();
      return l ? !l.is_company_account : c.mode.trim() === "Personal";
    }
    const driveHost = async () => ((await isPersonal()) ? ENDPOINT_PERSONAL : ENDPOINT_BUSINESS);
    const driveBase = async () => ((await isPersonal()) ? ENDPOINT_PERSONAL : ENDPOINT_BUSINESS + "/3rd/drive");

    interface Resp {
      status: number;
      ok: boolean;
      data: any;
      text: string;
      headers: Headers;
    }

    async function call(method: string, url: string, json?: unknown): Promise<Resp> {
      const headers: Record<string, string> = { cookie: c.cookie, accept: "application/json", "user-agent": ua() };
      if (json !== undefined) {
        headers["content-type"] = "application/json";
        headers.origin = await driveHost();
      }
      const res = await ctx.fetch(url, { method, headers, body: json !== undefined ? JSON.stringify(json) : undefined });
      const text = await res.text();
      let data: any = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {}
      return { status: res.status, ok: res.ok, data, text, headers: res.headers };
    }

    function fail(status: number, result: string | undefined, msg: string | undefined): never {
      const detail = result && result !== "ok" ? `${result}: ${msg || "unknown error"}` : msg || `http error: ${status}`;
      if (result && /login|unauthor/i.test(result)) throw new DriverError("UNAUTHORIZED", detail);
      if (result && /notexist|notfound/i.test(result)) throw new DriverError("NOT_FOUND", detail);
      if (result && /exist|dup/i.test(result)) throw new DriverError("ALREADY_EXISTS", detail);
      if (status >= 400) throw errorFromStatus(status, detail);
      throw new DriverError("UPSTREAM", detail);
    }

    /** checkAPI: body `result` must be empty or "ok", and HTTP status must be < 400. */
    function checkAPI(r: Resp) {
      const result = r.data?.result as string | undefined;
      if ((result && result !== "ok") || r.status >= 400) fail(r.status, result, r.data?.msg);
    }

    /** POST/PUT JSON, retrying while WPS reports a concurrent batch task (403 fileTaskDuplicated). */
    async function doJSON(method: "POST" | "PUT", url: string, body: unknown, waitDuplicated = false) {
      for (let i = 0; ; i++) {
        const r = await call(method, url, body);
        if (waitDuplicated && r.status === 403 && r.data?.result === "fileTaskDuplicated" && i < 120) {
          await sleep(500);
          continue;
        }
        checkAPI(r);
        return r;
      }
    }

    async function getGroups(): Promise<Group[]> {
      if (c.mode === "Business") {
        const l = await login();
        const r = await call("GET", `${ENDPOINT_BUSINESS}/3rd/plus/groups/v1/companies/${l?.companyid ?? 0}/users/self/groups/private`);
        if (r.status >= 400) fail(r.status, r.data?.result, r.data?.msg);
        return ((r.data?.groups ?? []) as Group[]).map((g) => ({ group_id: g.group_id, name: g.name }));
      }
      const r = await call("GET", `${await driveBase()}/api/v3/groups`);
      checkAPI(r);
      return ((r.data?.groups ?? []) as { id: number; name: string }[]).map((g) => ({ group_id: g.id, name: g.name }));
    }

    async function getFiles(groupId: number, parentId: number): Promise<FileInfo[]> {
      const files: FileInfo[] = [];
      let offset = 0;
      const base = await driveBase();
      for (let i = 0; i < 50; i++) {
        const r = await call("GET", `${base}/api/v5/groups/${groupId}/files?parentid=${parentId}&offset=${offset}`);
        if (r.status >= 400) fail(r.status, r.data?.result, r.data?.msg);
        files.push(...((r.data?.files ?? []) as FileInfo[]));
        if (r.data?.next_offset === -1 || r.data?.next_offset === undefined) break;
        offset = r.data.next_offset;
      }
      return files;
    }

    const groupObj = (g: Group): Obj => ({
      id: String(g.group_id),
      name: g.name,
      size: 0,
      isDir: true,
      extra: { kind: "group", groupId: g.group_id, fileId: 0 } satisfies Ext,
    });

    const fileObj = (f: FileInfo, personal: boolean): Obj => {
      const isDir = f.ftype === "folder";
      return {
        id: String(f.id),
        name: f.fname,
        size: f.fsize ?? 0,
        isDir,
        modified: f.mtime > 0 ? f.mtime * 1000 : undefined,
        created: f.ctime > 0 ? f.ctime * 1000 : undefined,
        mime: isDir ? undefined : mimeFromName(f.fname),
        extra: {
          kind: isDir ? "folder" : "file",
          groupId: f.groupid,
          fileId: f.id,
          canDownload: !isDir && ((f.file_perms_acl?.download ?? 0) !== 0 || personal),
        } satisfies Ext,
      };
    };

    const ext = (o: Obj): Ext => {
      const e = o.extra as Ext | undefined;
      if (!e?.kind) throw new DriverError("INTERNAL", `object ${o.path ?? o.name} has no WPS metadata`);
      return e;
    };

    /** A directory that can hold files: group or folder. Returns [groupId, parentId]. */
    function container(o: Obj): [number, number] {
      const e = ext(o);
      if (e.kind !== "group" && e.kind !== "folder") throw new DriverError("NOT_SUPPORTED", "operation not supported at the group list level");
      return [e.groupId, e.kind === "folder" ? e.fileId : 0];
    }

    function entry(o: Obj): Ext {
      const e = ext(o);
      if (e.kind !== "file" && e.kind !== "folder") throw new DriverError("NOT_SUPPORTED", "groups cannot be modified");
      return e;
    }

    async function batch(op: "move" | "copy" | "delete", src: Ext, body: Record<string, unknown>) {
      await doJSON("POST", `${await driveBase()}/api/v3/groups/${src.groupId}/files/batch/${op}`, body, true);
    }

    const driver: Driver = {
      async init() {
        if (!c.cookie) throw new DriverError("INVALID_CONFIG", "cookie is empty");
        await ctx.state.delete("login");
        await login();
      },

      async root() {
        const rootObj: Obj = { id: "", name: "root", size: 0, isDir: true, extra: { kind: "root", groupId: 0, fileId: 0 } satisfies Ext };
        const rootPath = (c.rootFolderPath || "/").trim();
        if (rootPath === "" || rootPath === "/") return rootObj;
        const parts = rootPath.replace(/^\/+|\/+$/g, "").split("/");
        const g = (await getGroups()).find((x) => x.name === parts[0]);
        if (!g) throw new DriverError("INVALID_CONFIG", `root path "${rootPath}" not found`);
        let current = groupObj(g);
        const personal = await isPersonal();
        for (const name of parts.slice(1)) {
          const e = ext(current);
          const f = (await getFiles(e.groupId, e.kind === "folder" ? e.fileId : 0)).find((x) => x.ftype === "folder" && x.fname === name);
          if (!f) throw new DriverError("INVALID_CONFIG", `root path "${rootPath}" not found`);
          current = fileObj(f, personal);
        }
        return current;
      },

      async list(dir) {
        const e = ext(dir);
        if (e.kind === "root") return (await getGroups()).map(groupObj);
        if (e.kind !== "group" && e.kind !== "folder") return [];
        const personal = await isPersonal();
        return (await getFiles(e.groupId, e.kind === "folder" ? e.fileId : 0)).map((f) => fileObj(f, personal));
      },

      async link(file) {
        const e = ext(file);
        if (e.kind !== "file") throw new DriverError("NOT_SUPPORTED", "not a file");
        if (!e.canDownload) throw new DriverError("FORBIDDEN", "can not download");
        const host = await driveHost();
        const r = await call("GET", `${await driveBase()}/api/v5/groups/${e.groupId}/files/${e.fileId}/download?support_checksums=sha1`);
        if (r.status >= 400) fail(r.status, r.data?.result, r.data?.msg);
        const url = r.data?.url as string | undefined;
        if (!url) throw new DriverError("UPSTREAM", "empty download url");
        return { url, headers: { "user-agent": ua(), referer: host }, expiresAt: Date.now() + 5 * 60 * 1000 };
      },

      async mkdir(parent, name) {
        const [groupid, parentid] = container(parent);
        await doJSON("POST", `${await driveBase()}/api/v5/files/folder`, { groupid, name, parentid });
      },

      async rename(obj, newName) {
        const e = entry(obj);
        await doJSON("PUT", `${await driveBase()}/api/v3/groups/${e.groupId}/files/${e.fileId}`, { fname: newName });
      },

      async move(obj, dst) {
        const e = entry(obj);
        const [target_groupid, target_parentid] = container(dst);
        await batch("move", e, { fileids: [e.fileId], target_groupid, target_parentid });
      },

      async copy(obj, dst) {
        const e = entry(obj);
        const [target_groupid, target_parentid] = container(dst);
        await batch("copy", e, { fileids: [e.fileId], groupid: e.groupId, target_groupid, target_parentid, duplicated_name_model: 1 });
      },

      async remove(obj) {
        const e = entry(obj);
        await batch("delete", e, { fileids: [e.fileId] });
      },

      async put(dir, file) {
        const [groupId, parentId] = container(dir);
        // Buffer (bounded): WPS needs SHA-1/SHA-256 of the whole file up front.
        const buf = await readAll(file.stream, file.size, MAX_PUT_SIZE);
        const size = buf.length;
        const sha1 = toHex(await crypto.subtle.digest("SHA-1", buf));
        const sha256 = toHex(await crypto.subtle.digest("SHA-256", buf));

        // WPS cannot store hidden files: they are uploaded with a "_" prefix.
        const uploadName = file.name.startsWith(".") ? "_" + file.name : file.name;
        const base = await driveBase();
        const cr = await doJSON("PUT", `${base}/api/v5/files/upload/create_update`, {
          group_id: String(groupId),
          name: uploadName,
          parent_id: String(parentId),
          sha1,
          sha256,
          size: String(size),
        });
        const info = cr.data as UploadInfo;
        if (!info.url) throw new DriverError("UPSTREAM", "empty upload url");

        const method = (info.method ?? "").trim().toUpperCase() || "PUT";
        const headers = new Headers(info.request?.headers ?? {});
        let body: BodyInit;
        const formData = info.request?.formData ?? {};
        if (method === "POST" && Object.keys(formData).length > 0) {
          const fd = new FormData();
          for (const [k, v] of Object.entries(formData)) fd.append(k, v);
          fd.append("file", new Blob([buf]), uploadName);
          headers.delete("content-type");
          body = fd;
        } else {
          body = buf;
        }
        const res = await ctx.fetch(info.url, { method, headers, body });
        const text = await res.text();
        const expect = info.response?.expect_code ?? [];
        const okStatus = expect.length ? expect.includes(res.status) : res.status >= 200 && res.status < 300;
        if (!okStatus) throw errorFromStatus(res.status >= 400 ? res.status : 502, `upload failed: http error: ${res.status}`);

        let etag = normalizeETag(respArg(info.response?.args_etag, res.headers, text));
        if (!etag) etag = normalizeETag(res.headers.get("etag") ?? "");
        let key = respArg(info.response?.args_key, res.headers, text).trim();
        if (!key) key = (res.headers.get("x-obs-save-key") ?? "").trim();

        let serverSha1 = "";
        try {
          const pr = JSON.parse(text) as { newfilename?: string; sha1?: string; md5?: string };
          serverSha1 = (pr.newfilename ?? "").trim() || (pr.sha1 ?? "").trim();
          if (!etag && pr.md5) etag = pr.md5.trim();
        } catch {}
        if (!serverSha1) {
          const v = extractXMLTag(text, "ETag");
          if (v) {
            serverSha1 = v;
            if (!etag) etag = v;
          }
        }
        if (!serverSha1 && key.length === 40) serverSha1 = key;
        if (!serverSha1) serverSha1 = sha1;
        if (!etag) throw new DriverError("UPSTREAM", "upload returned an empty etag");

        const commitKey = (info.response?.args_key ?? "").trim() ? key || serverSha1 : "";
        await doJSON("POST", `${base}/api/v5/files/file`, {
          etag,
          groupid: groupId,
          key: commitKey,
          name: uploadName,
          parentid: parentId,
          sha1: serverSha1,
          size,
          store: (info.store ?? "").trim() || "ks3",
          storekey: commitKey,
        });
      },
    };
    return driver;
  },
});
