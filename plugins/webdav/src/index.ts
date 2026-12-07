/**
 * WebDAV driver (Nextcloud, ownCloud, 坚果云 Jianguoyun, Synology, Apache mod_dav, rclone serve, OpenList's own WebDAV…).
 *
 * Downloads need the Authorization header, so links are always proxied by the host.
 */
import { DriverError, defineDriver, errorFromStatus, fileBody, mimeFromName, notFound, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  url: string;
  username: string;
  password: string;
  rootPath: string;
}

const PROPFIND_BODY = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/><d:getetag/></d:prop></d:propfind>`;

export default defineDriver<Config>({
  manifest: {
    name: "webdav",
    displayName: "WebDAV",
    version: "1.0.0",
    sdk: 1,
    description: "Any WebDAV server: Nextcloud, ownCloud, Jianguoyun (坚果云), Synology, rclone, another OpenList…",
    openlist: ["WebDav"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "url", label: "Server URL", type: "url", required: true, placeholder: "https://dav.jianguoyun.com/dav/" },
      { key: "username", label: "Username", type: "string" },
      { key: "password", label: "Password", type: "password", help: "For Jianguoyun use an application password." },
      { key: "rootPath", label: "Root path", type: "string", default: "/", help: "Folder on the server to use as the mount root." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    if (!c.url) throw new DriverError("INVALID_CONFIG", "url is required");
    const server = new URL(c.url.endsWith("/") ? c.url : c.url + "/");
    const root = (c.rootPath ?? "/").replace(/^\/+|\/+$/g, "");
    const auth: Record<string, string> = c.username || c.password
      ? { authorization: "Basic " + b64(`${c.username ?? ""}:${c.password ?? ""}`) }
      : {};

    /** Mount-relative path → absolute URL. */
    const urlOf = (path: string, dir = false) => {
      const rel = [root, path.replace(/^\/+|\/+$/g, "")].filter(Boolean).join("/");
      const enc = rel.split("/").map(encodeURIComponent).join("/");
      return new URL(enc + (dir && enc ? "/" : ""), server).toString();
    };
    const p = (o: Obj) => o.path ?? "/";

    async function dav(method: string, url: string, headers: Record<string, string> = {}, body?: BodyInit): Promise<Response> {
      const res = await ctx.fetch(url, { method, headers: { ...auth, ...headers }, body });
      if (!res.ok && res.status !== 207) {
        const text = await res.text().catch(() => "");
        throw errorFromStatus(res.status, `${method} ${res.status} ${text.slice(0, 200) || res.statusText}`);
      }
      return res;
    }

    async function propfind(path: string, depth: "0" | "1") {
      const res = await dav("PROPFIND", urlOf(path, true), { depth, "content-type": "application/xml; charset=utf-8" }, PROPFIND_BODY);
      return parseMultistatus(await res.text(), server);
    }

    const toObj = (e: DavEntry): Obj => ({
      name: e.name,
      size: e.isDir ? 0 : e.size,
      isDir: e.isDir,
      modified: e.modified,
      mime: e.isDir ? undefined : e.mime || mimeFromName(e.name),
    });

    const target = (path: string, isDir: boolean) => urlOf(path, isDir);

    const driver: Driver = {
      async list(dir) {
        const self = new URL(urlOf(p(dir), true)).pathname;
        const entries = await propfind(p(dir), "1");
        return entries.filter((e) => trimSlash(e.pathname) !== trimSlash(decodeSafe(self))).map(toObj);
      },

      async get(path) {
        try {
          const [e] = await propfind(path, "0");
          if (!e) return null;
          return { ...toObj(e), name: path === "/" ? "" : path.slice(path.lastIndexOf("/") + 1) };
        } catch (err) {
          if (err instanceof DriverError && err.code === "NOT_FOUND") return null;
          throw err;
        }
      },

      async link(file) {
        return { url: urlOf(p(file)), headers: { ...auth } };
      },

      async mkdir(parent, name) {
        await dav("MKCOL", urlOf(joinRel(p(parent), name), true));
      },

      async rename(obj, newName) {
        const parent = p(obj).slice(0, p(obj).lastIndexOf("/"));
        await dav("MOVE", target(p(obj), obj.isDir), { destination: target(joinRel(parent, newName), obj.isDir), overwrite: "F" });
      },

      async move(obj, dst) {
        await dav("MOVE", target(p(obj), obj.isDir), { destination: target(joinRel(p(dst), obj.name), obj.isDir), overwrite: "F" });
      },

      async copy(obj, dst) {
        await dav("COPY", target(p(obj), obj.isDir), { destination: target(joinRel(p(dst), obj.name), obj.isDir), overwrite: "F", depth: "infinity" });
      },

      async remove(obj) {
        try {
          await dav("DELETE", target(p(obj), obj.isDir));
        } catch (err) {
          if (err instanceof DriverError && err.code === "NOT_FOUND") throw notFound(p(obj));
          throw err;
        }
      },

      async put(dir, file) {
        const headers: Record<string, string> = { "content-type": file.mime || mimeFromName(file.name) };
        const { body } = await fileBody(file);
        await dav("PUT", urlOf(joinRel(p(dir), file.name)), headers, body);
      },
    };
    return driver;
  },
});

interface DavEntry {
  pathname: string;
  name: string;
  isDir: boolean;
  size: number;
  modified?: number;
  mime?: string;
}

/** Namespace-prefix-agnostic multistatus parser (`d:`, `D:`, `lp1:`, no prefix…). */
function parseMultistatus(xml: string, base: URL): DavEntry[] {
  const out: DavEntry[] = [];
  const respRe = /<(?:[\w.-]+:)?response\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?response\s*>/gi;
  for (let m; (m = respRe.exec(xml)); ) {
    const body = m[1];
    const href = prop(body, "href");
    if (!href) continue;
    // Skip responses that only contain a non-2xx propstat (e.g. the whole resource 404s).
    const statuses = [...body.matchAll(/<(?:[\w.-]+:)?status\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?status\s*>/gi)].map((x) => x[1]);
    if (statuses.length && !statuses.some((s) => /\s2\d\d\s/.test(s + " "))) continue;
    const pathname = decodeSafe(new URL(unescapeXml(href.trim()), base).pathname);
    const resType = rawProp(body, "resourcetype") ?? "";
    const isDir = /<(?:[\w.-]+:)?collection\b/i.test(resType) || pathname.endsWith("/");
    const trimmed = trimSlash(pathname);
    out.push({
      pathname,
      name: trimmed.slice(trimmed.lastIndexOf("/") + 1),
      isDir,
      size: Number(prop(body, "getcontentlength") || 0),
      modified: Date.parse(prop(body, "getlastmodified") ?? "") || undefined,
      mime: prop(body, "getcontenttype") || undefined,
    });
  }
  return out;
}

function rawProp(xml: string, name: string): string | undefined {
  const re = new RegExp(`<(?:[\\w.-]+:)?${name}\\b[^>]*?(?:/>|>([\\s\\S]*?)</(?:[\\w.-]+:)?${name}\\s*>)`, "i");
  const m = re.exec(xml);
  return m ? (m[1] ?? "") : undefined;
}

function prop(xml: string, name: string): string | undefined {
  const v = rawProp(xml, name);
  return v === undefined ? undefined : unescapeXml(v.trim());
}

function unescapeXml(s: string) {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

function decodeSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function trimSlash(s: string) {
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

function joinRel(dir: string, name: string) {
  return (dir === "/" ? "" : dir) + "/" + name;
}

function b64(s: string) {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
