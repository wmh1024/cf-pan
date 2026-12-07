/**
 * Seafile driver (api2). Objects are addressed by (library id, in-library path), kept in `extra`.
 *
 * Root modes:
 * - `repoId` set: the mount root is `rootPath` inside that library.
 * - `rootPath` = "/": the mount root lists all libraries.
 * - `rootPath` = "/<library name>/sub": the library is found by name, root is "/sub" inside it.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, sizedBody, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  address: string;
  rootPath: string;
  username: string;
  password: string;
  token: string;
  repoId: string;
  repoPwd: string;
}

interface RepoItem {
  id: string;
  type: string; // repo, dir, file
  name: string;
  size?: number;
  mtime?: number;
  permission?: string;
  encrypted?: boolean;
}

/** Driver-private addressing data attached to every Obj. */
interface Loc {
  /** "repos" = the virtual list-of-libraries root. */
  kind?: "repos";
  repo?: string;
  p?: string;
  lib?: boolean;
  encrypted?: boolean;
}

/** State carried in the opaque multipart upload id. */
interface UploadState {
  link: string;
  parentDir: string;
  size: number;
  partSize: number;
}

const PART_SIZE = 32 * 1024 * 1024;
const enc = new TextEncoder();

const joinP = (dir: string, name: string) => (dir === "/" || dir === "" ? "" : dir.replace(/\/+$/, "")) + "/" + name;
const quoteField = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, " ");

/** Streaming multipart/form-data body: text fields first, then the file. */
async function multipartBody(fields: Record<string, string>, fileName: string, stream: ReadableStream<Uint8Array>, size: number) {
  const boundary = "----cfpan" + crypto.randomUUID().replace(/-/g, "");
  let head = "";
  for (const [k, v] of Object.entries(fields)) {
    head += `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  }
  head += `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${quoteField(fileName)}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  const pre = enc.encode(head);
  const post = enc.encode(`\r\n--${boundary}--\r\n`);
  const contentType = `multipart/form-data; boundary=${boundary}`;
  const file = await sizedBody(stream, size);
  const total = pre.byteLength + file.size + post.byteLength;
  const fl = new FixedLengthStream(total);
  (async () => {
    const w = fl.writable.getWriter();
    try {
      await w.write(pre);
      if (file.body instanceof ArrayBuffer) await w.write(new Uint8Array(file.body));
      else {
        const r = file.body.getReader();
        for (;;) {
          const { done, value } = await r.read();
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
  return { body: fl.readable, contentType, length: total };
}

export default defineDriver<Config>({
  manifest: {
    name: "seafile",
    displayName: "Seafile",
    version: "1.0.0",
    sdk: 1,
    description: "Seafile server through its Web API (api2).",
    openlist: ["Seafile"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "address", label: "Address", type: "url", required: true, placeholder: "https://seafile.example.com" },
      { key: "rootPath", label: "Root folder path", type: "string", default: "/", help: "With no repo id: `/` lists all libraries, `/<library>/sub` mounts a folder of a library." },
      { key: "username", label: "Username", type: "string" },
      { key: "password", label: "Password", type: "password" },
      { key: "token", label: "Token", type: "password", help: "API token; if set, username/password are not used." },
      { key: "repoId", label: "Repo id", type: "string", help: "Mount a single library (rootPath is then a path inside it)." },
      { key: "repoPwd", label: "Repo password", type: "password", help: "Password for encrypted libraries." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const address = (c.address ?? "").replace(/\/+$/, "");
    if (!address) throw new DriverError("INVALID_CONFIG", "address is required");
    const rootPath = "/" + (c.rootPath ?? "").split("/").filter(Boolean).join("/");

    async function login(): Promise<string> {
      if (c.token) return c.token;
      if (!c.username || !c.password) throw new DriverError("INVALID_CONFIG", "token or username/password required");
      const res = await ctx.fetch(`${address}/api2/auth-token/`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ username: c.username, password: c.password }).toString(),
      });
      const text = await res.text();
      if (res.status >= 400) throw new DriverError("UNAUTHORIZED", `get token failed: ${text.slice(0, 200)}`);
      const token = (JSON.parse(text) as { token?: string }).token;
      if (!token) throw new DriverError("UNAUTHORIZED", "get token failed: empty token");
      await ctx.state.set("token", token);
      return token;
    }

    async function token(force = false): Promise<string> {
      if (c.token) return c.token;
      if (!force) {
        const t = await ctx.state.get<string>("token");
        if (t) return t;
      }
      return login();
    }

    /** Authenticated API request; on 401 re-login once and retry (form bodies only, so retry is safe). */
    async function request(
      method: string,
      pathname: string,
      opts: { query?: Record<string, string>; form?: Record<string, string>; noRedirect?: boolean } = {},
    ): Promise<string> {
      let u = pathname.startsWith("http") ? pathname : address + pathname;
      if (opts.query) u += (u.includes("?") ? "&" : "?") + new URLSearchParams(opts.query).toString();
      for (let attempt = 0; ; attempt++) {
        const headers: Record<string, string> = { authorization: `Token ${await token(attempt > 0)}`, accept: "application/json" };
        let body: string | undefined;
        if (opts.form) {
          headers["content-type"] = "application/x-www-form-urlencoded";
          body = new URLSearchParams(opts.form).toString();
        }
        const res = await ctx.fetch(u, { method, headers, body, redirect: opts.noRedirect ? "manual" : "follow" });
        const text = await res.text();
        if (res.status === 401 && attempt === 0 && !c.token) continue;
        if (res.status >= 400) throw errorFromStatus(res.status, `request failed: ${text.slice(0, 300)}`);
        return text;
      }
    }

    const json = <T>(text: string): T => JSON.parse(text) as T;

    const loc = (o: Obj): Loc => (o.extra ?? {}) as Loc;
    const repoOf = (o: Obj): Loc & { repo: string; p: string } => {
      const l = loc(o);
      if (l.kind === "repos" || !l.repo) throw new DriverError("NOT_SUPPORTED", "operation not supported on the library list");
      return { ...l, repo: l.repo, p: l.p ?? "/" };
    };
    const fileTarget = (o: Obj) => {
      const l = repoOf(o);
      if (l.lib) throw new DriverError("NOT_SUPPORTED", "operation not supported on a library");
      return l;
    };

    const libObj = (r: RepoItem, p: string): Obj => ({
      id: r.id,
      name: r.name,
      size: r.size ?? 0,
      isDir: true,
      modified: r.mtime ? r.mtime * 1000 : undefined,
      extra: { repo: r.id, p, lib: true, encrypted: !!r.encrypted } satisfies Loc,
    });

    async function decryptLibrary(repo: string) {
      if (!c.repoPwd) throw new DriverError("FORBIDDEN", "library password not configured");
      const key = `decrypted:${repo}`;
      const cached = await ctx.state.get<boolean>(key);
      if (cached === true) return;
      if (cached === false) throw new DriverError("FORBIDDEN", "library password is incorrect");
      let ok = false;
      try {
        ok = (await request("POST", `/api2/repos/${encodeURIComponent(repo)}/`, { form: { password: c.repoPwd } })).includes("success");
      } catch (e) {
        await ctx.state.set(key, false, 10);
        throw e;
      }
      await ctx.state.set(key, ok, ok ? 1800 : 10);
      if (!ok) throw new DriverError("FORBIDDEN", "library password is incorrect");
    }

    let rootPromise: Promise<Obj> | null = null;
    async function resolveRoot(): Promise<Obj> {
      if (c.repoId) {
        const lib = json<RepoItem>(await request("GET", `/api2/repos/${encodeURIComponent(c.repoId)}/`));
        return { ...libObj(lib, rootPath), name: "" };
      }
      if (rootPath === "/") return { name: "", size: 0, isDir: true, extra: { kind: "repos" } satisfies Loc };
      const libs = json<RepoItem[]>(await request("GET", "/api2/repos/"));
      for (const lib of libs) {
        const rest = rootPath.slice(1);
        if (!rest.startsWith(lib.name)) continue;
        let p = rest.slice(lib.name.length);
        if (p === "") p = "/";
        else if (p[0] !== "/") continue;
        return { ...libObj(lib, p), name: "" };
      }
      throw new DriverError("INVALID_CONFIG", `library for root folder path "${rootPath}" not found`);
    }

    async function uploadLink(repo: string, p: string): Promise<string> {
      return json<string>(await request("GET", `/api2/repos/${encodeURIComponent(repo)}/upload-link/`, { query: { p } }));
    }

    async function postUpload(link: string, body: ReadableStream<Uint8Array>, contentType: string, length: number, extra: Record<string, string> = {}) {
      const res = await ctx.fetch(link, {
        method: "POST",
        headers: { authorization: `Token ${await token()}`, "content-type": contentType, "content-length": String(length), ...extra },
        body,
      });
      const text = await res.text();
      if (res.status >= 400) throw errorFromStatus(res.status, `upload failed: ${text.slice(0, 300)}`);
    }

    const driver: Driver = {
      async init() {
        await token();
      },

      async root() {
        rootPromise ??= resolveRoot().catch((e) => {
          rootPromise = null;
          throw e;
        });
        return rootPromise;
      },

      async list(dir) {
        const l = loc(dir);
        if (l.kind === "repos") {
          const libs = json<RepoItem[]>(await request("GET", "/api2/repos/"));
          return libs.map((r) => libObj(r, "/"));
        }
        const { repo, p, encrypted } = repoOf(dir);
        if (encrypted) await decryptLibrary(repo);
        const items = json<RepoItem[]>(await request("GET", `/api2/repos/${encodeURIComponent(repo)}/dir/`, { query: { p } }));
        return items.map((f): Obj => {
          const isDir = f.type === "dir";
          return {
            id: repo,
            name: f.name,
            size: f.size ?? 0,
            isDir,
            modified: f.mtime ? f.mtime * 1000 : undefined,
            mime: isDir ? undefined : mimeFromName(f.name),
            extra: { repo, p: joinP(p, f.name), encrypted } satisfies Loc,
          };
        });
      },

      async link(file) {
        const { repo, p } = fileTarget(file);
        const text = await request("GET", `/api2/repos/${encodeURIComponent(repo)}/file/`, { query: { p, reuse: "1" } });
        return { url: json<string>(text) };
      },

      async mkdir(parent, name) {
        const { repo, p } = repoOf(parent);
        await request("POST", `/api2/repos/${encodeURIComponent(repo)}/dir/`, { query: { p: joinP(p, name) }, form: { operation: "mkdir" } });
      },

      async move(obj, dstDir) {
        const src = fileTarget(obj);
        const dst = repoOf(dstDir);
        await request("POST", `/api2/repos/${encodeURIComponent(src.repo)}/file/`, {
          query: { p: src.p },
          form: { operation: "move", dst_repo: dst.repo, dst_dir: dst.p },
          noRedirect: true,
        });
      },

      async rename(obj, newName) {
        const src = fileTarget(obj);
        await request("POST", `/api2/repos/${encodeURIComponent(src.repo)}/file/`, {
          query: { p: src.p },
          form: { operation: "rename", newname: newName },
          noRedirect: true,
        });
      },

      async copy(obj, dstDir) {
        const src = fileTarget(obj);
        const dst = repoOf(dstDir);
        await request("POST", `/api2/repos/${encodeURIComponent(src.repo)}/file/`, {
          query: { p: src.p },
          form: { operation: "copy", dst_repo: dst.repo, dst_dir: dst.p },
        });
      },

      async remove(obj) {
        const { repo, p } = fileTarget(obj);
        await request("DELETE", `/api2/repos/${encodeURIComponent(repo)}/file/`, { query: { p } });
      },

      async put(dir, file) {
        const { repo, p } = repoOf(dir);
        const link = await uploadLink(repo, p);
        const mp = await multipartBody({ parent_dir: p, replace: "1" }, file.name, file.stream, file.size);
        await postUpload(link, mp.body, mp.contentType, mp.length);
      },

      // Seafile's resumable upload: sequential chunks POSTed to one upload link with Content-Range.
      multipart: {
        async init(dir, _name, size) {
          const { repo, p } = repoOf(dir);
          const st: UploadState = { link: await uploadLink(repo, p), parentDir: p, size, partSize: PART_SIZE };
          return { uploadId: JSON.stringify(st), partSize: PART_SIZE };
        },

        async part(_dir, name, uploadId, partNumber, body, size) {
          const st = JSON.parse(uploadId) as UploadState;
          const start = (partNumber - 1) * st.partSize;
          const end = start + size - 1;
          const mp = await multipartBody({ parent_dir: st.parentDir, replace: "1" }, name, body, size);
          await postUpload(st.link, mp.body, mp.contentType, mp.length, {
            "content-range": `bytes ${start}-${end}/${st.size}`,
            "content-disposition": `attachment; filename="${encodeURI(name)}"`,
          });
          return { etag: String(partNumber) };
        },

        async complete() {
          // The final chunk completes the file on the Seafile side.
        },
      },
    };
    return driver;
  },
});
