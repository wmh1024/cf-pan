/**
 * KodBox (可道云) driver. Path-based on KodBox's own internal paths (e.g. `{source:1}/docs/`),
 * which are kept in `extra.kpath` because they differ from cf-pan's display paths.
 *
 * Auth: username/password login (`user/index/loginSubmit`) returns an access token, cached in
 * `ctx.state`; the API answers code "10001" when it expires, and we log in again once.
 */
import { DriverError, defineDriver, errorFromStatus, fileBody, mimeFromName, type Driver, type FileStream, type Obj } from "@cf-pan/sdk";

interface Config {
  address: string;
  rootFolderPath: string;
  username: string;
  password: string;
}

interface CommonResp {
  code: boolean | string;
  data: any;
  info: any;
}

interface FolderOrFile {
  name: string;
  path: string;
  type: string;
  size: number;
  createTime: number;
  modifyTime: number;
}

const UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const TOKEN_KEY = "access_token";

export default defineDriver<Config>({
  manifest: {
    name: "kodbox",
    displayName: "KodBox",
    version: "1.0.0",
    sdk: 1,
    description: "KodBox (可道云) self-hosted cloud via its web API.",
    openlist: ["KodBox"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "address", label: "Address", type: "url", required: true, placeholder: "https://kodbox.example.com" },
      {
        key: "rootFolderPath",
        label: "Root folder path",
        type: "string",
        default: "",
        help: "KodBox path to mount, e.g. `{source:1}/folder`. Empty = KodBox root.",
      },
      { key: "username", label: "Username", type: "string" },
      { key: "password", label: "Password", type: "password" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const address = (c.address ?? "").trim().replace(/\/+$/, "");
    if (!address) throw new DriverError("INVALID_CONFIG", "address is required");
    // OpenList: TrimPrefix(FixAndCleanPath(root), "/")
    const rootPath = cleanPath(c.rootFolderPath ?? "").replace(/^\//, "");

    async function login(): Promise<string> {
      const qs = new URLSearchParams({ name: c.username ?? "", password: c.password ?? "" });
      const res = await ctx.fetch(`${address}/?user/index/loginSubmit&${qs}`, {
        method: "POST",
        headers: { "user-agent": UA, accept: "application/json" },
      });
      const text = await res.text();
      if (res.status >= 400) throw errorFromStatus(res.status === 400 ? 401 : res.status, "KodBox login failed");
      let r: CommonResp;
      try {
        r = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", "KodBox login: invalid response");
      }
      if (r.code !== true) throw new DriverError("UNAUTHORIZED", `KodBox login failed: ${msg(r.data)}`);
      const token = String(r.info ?? "");
      await ctx.state.set(TOKEN_KEY, token);
      return token;
    }

    async function token(force = false): Promise<string> {
      if (!force) {
        const t = await ctx.state.get<string>(TOKEN_KEY);
        if (t) return t;
      }
      return login();
    }

    /** POST a form to `/?<route>`; re-login once on code "10001". */
    async function request(route: string, form: Record<string, string>): Promise<CommonResp> {
      for (let attempt = 0; ; attempt++) {
        const body = new URLSearchParams({ accessToken: await token(attempt > 0), ...form });
        const res = await ctx.fetch(`${address}/?${route}`, {
          method: "POST",
          headers: { "user-agent": UA, accept: "application/json" },
          body,
          redirect: "manual",
        });
        const r = await parse(res);
        if (r.code === "10001" && attempt === 0) continue;
        return check(r);
      }
    }

    async function parse(res: Response): Promise<CommonResp> {
      const text = await res.text();
      try {
        return JSON.parse(text) as CommonResp;
      } catch {
        throw errorFromStatus(res.ok ? 502 : res.status, text.slice(0, 200) || res.statusText);
      }
    }

    function check(r: CommonResp): CommonResp {
      if (r.code === true) return r;
      if (r.code === "10001") throw new DriverError("UNAUTHORIZED", "KodBox token expired");
      throw new DriverError("UPSTREAM", `KodBox request failed: ${msg(r.data)}`);
    }

    const kpath = (o: Obj): string => {
      const p = o.extra?.kpath;
      if (typeof p === "string") return p;
      if (!o.path || o.path === "/") return rootPath;
      throw new DriverError("INTERNAL", `object ${o.path} has no KodBox path`);
    };
    const dataArr = (o: Obj) => JSON.stringify([{ path: kpath(o), name: o.name }]);

    const toObj = (f: FolderOrFile): Obj => {
      const isDir = f.type === "folder";
      return {
        name: f.name,
        size: isDir ? 0 : Number(f.size) || 0,
        isDir,
        modified: f.modifyTime ? f.modifyTime * 1000 : undefined,
        created: f.createTime ? f.createTime * 1000 : undefined,
        mime: isDir ? undefined : mimeFromName(f.name),
        extra: { kpath: f.path },
      };
    };

    const driver: Driver = {
      async init() {
        await token(true);
      },

      async root() {
        return { name: "", size: 0, isDir: true, extra: { kpath: rootPath } };
      },

      async list(dir) {
        const r = await request("explorer/list/path", { path: kpath(dir) });
        const d = (r.data ?? {}) as { folderList?: FolderOrFile[]; fileList?: FolderOrFile[] };
        return [...(d.folderList ?? []), ...(d.fileList ?? [])].map(toObj);
      },

      async link(file) {
        const qs = new URLSearchParams({ path: kpath(file), download: "1", accessToken: await token() });
        // The access token rides in the query string, so the link must never reach the browser:
        // returning headers makes the host always proxy it.
        return { url: `${address}/?explorer/index/fileOut&${qs}`, headers: { "user-agent": UA } };
      },

      async mkdir(parent, name) {
        const r = await request("explorer/index/mkdir", { path: joinK(kpath(parent), name) });
        return { name, size: 0, isDir: true, modified: Date.now(), extra: { kpath: String(r.info ?? "") } };
      },

      async rename(obj, newName) {
        await request("explorer/index/pathRename", { path: kpath(obj), newName });
      },

      async move(obj, dstDir) {
        await request("explorer/index/pathCuteTo", { dataArr: dataArr(obj), path: kpath(dstDir) });
      },

      async copy(obj, dstDir) {
        await request("explorer/index/pathCopyTo", { dataArr: dataArr(obj), path: kpath(dstDir) });
      },

      async remove(obj) {
        await request("explorer/index/pathDelete", { dataArr: dataArr(obj), shiftDelete: "1" });
      },

      async put(dir, file) {
        const tk = await token();
        const { body, length, contentType } = await multipartBody(
          { path: kpath(dir), accessToken: tk },
          "file",
          file,
        );
        const res = await ctx.fetch(`${address}/?explorer/upload/fileUpload`, {
          method: "POST",
          headers: { "user-agent": UA, accept: "application/json", "content-type": contentType },
          body,
        });
        const r = await parse(res);
        if (r.code === "10001") {
          // The stream is consumed; renew the token so a retry by the client succeeds.
          await token(true);
          throw new DriverError("UNAUTHORIZED", "KodBox token expired, please retry the upload");
        }
        check(r);
        return {
          name: file.name,
          size: file.size < 0 ? length : file.size,
          isDir: false,
          modified: Date.now(),
          extra: { kpath: String(r.info ?? "") },
        };
      },
    };
    return driver;
  },
});

function msg(data: unknown): string {
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data).slice(0, 300);
  } catch {
    return String(data);
  }
}

/** Go filepath.Join(parent, name) for KodBox paths. */
function joinK(parent: string, name: string): string {
  const j = cleanPath(`${parent}/${name}`);
  return parent.startsWith("/") ? j : j.slice(1);
}

/** utils.FixAndCleanPath: ensure leading "/", collapse "//", resolve "." and "..". */
function cleanPath(p: string): string {
  const out: string[] = [];
  for (const seg of p.replace(/\\/g, "/").split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return "/" + out.join("/");
}

/**
 * Build a streamed multipart/form-data body (fields first, then the file) with a known length,
 * so the file is not buffered when its size is known.
 */
async function multipartBody(
  fields: Record<string, string>,
  fileField: string,
  file: FileStream,
): Promise<{ body: ReadableStream<Uint8Array>; length: number; contentType: string }> {
  const boundary = "----cfpan" + crypto.randomUUID().replace(/-/g, "");
  const enc = new TextEncoder();
  const q = (s: string) => s.replace(/[\r\n"]/g, (ch) => encodeURIComponent(ch));
  let head = "";
  for (const [k, v] of Object.entries(fields)) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${q(k)}"\r\n\r\n${v}\r\n`;
  }
  head +=
    `--${boundary}\r\nContent-Disposition: form-data; name="${q(fileField)}"; filename="${q(file.name)}"\r\n` +
    `Content-Type: ${file.mime || "application/octet-stream"}\r\n\r\n`;
  const pre = enc.encode(head);
  const post = enc.encode(`\r\n--${boundary}--\r\n`);
  const { body: content, size } = file.size >= 0 ? { body: file.stream, size: file.size } : await fileBody(file);
  const length = pre.length + size + post.length;
  const fl = new FixedLengthStream(length);
  (async () => {
    const w = fl.writable.getWriter();
    try {
      await w.write(pre);
      if (content instanceof ArrayBuffer) await w.write(new Uint8Array(content));
      else {
        const reader = content.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await w.write(value);
        }
      }
      await w.write(post);
      await w.close();
    } catch (e) {
      await w.abort(e).catch(() => {});
    }
  })();
  return { body: fl.readable, length, contentType: `multipart/form-data; boundary=${boundary}` };
}
