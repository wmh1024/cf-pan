/**
 * Bunny Storage driver (bunny.net Edge Storage HTTP API). Path-based.
 *
 * Downloads go through the configured Pull Zone (CDN base URL, optionally token-signed) as a
 * redirect; without a CDN base URL the storage API itself is used, which needs the `AccessKey`
 * header and is therefore proxied. Empty directories are kept alive with a placeholder file.
 */
import {
  DriverError,
  defineDriver,
  errorFromStatus,
  fileBody,
  hmac,
  mimeFromName,
  sha256Hex,
  toBase64,
  fromHex,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";

interface Config {
  rootPath: string;
  storageZoneName: string;
  accessKey: string;
  endpoint: string;
  cdnBaseUrl: string;
  cdnTokenKey: string;
  cdnTokenMethod: "sha256" | "hmac_sha256";
  cdnTokenIncludeIp: boolean;
  signUrlExpire: number;
  placeholder: string;
}

interface BunnyObject {
  Guid: string;
  ObjectName: string;
  Length: number;
  LastChanged: string;
  IsDirectory: boolean;
  DateCreated: string;
}

const DEFAULT_ENDPOINT = "storage.bunnycdn.com";
const DEFAULT_PLACEHOLDER = ".openlist";

export default defineDriver<Config>({
  manifest: {
    name: "bunny-storage",
    displayName: "Bunny Storage",
    version: "1.0.0",
    sdk: 1,
    description: "bunny.net Edge Storage zone, with optional Pull Zone (CDN) links and token authentication.",
    openlist: ["Bunny Storage"],
    capabilities: { mkdir: true, remove: true, upload: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootPath", label: "Root path", type: "string", default: "/" },
      { key: "storageZoneName", label: "Storage zone name", type: "string", required: true },
      { key: "accessKey", label: "Access key", type: "password", required: true, help: "Storage zone password (FTP & API access → Password)." },
      { key: "endpoint", label: "Endpoint", type: "string", required: true, default: DEFAULT_ENDPOINT, help: "Region endpoint, e.g. `storage.bunnycdn.com`, `ny.storage.bunnycdn.com`, `sg.storage.bunnycdn.com`." },
      { key: "cdnBaseUrl", label: "CDN base URL", type: "url", help: "Pull Zone URL linked to this storage zone, e.g. `https://example.b-cdn.net`. Without it, downloads are proxied through the storage API." },
      { key: "cdnTokenKey", label: "CDN token key", type: "password", help: "Pull Zone token authentication key. Leave empty if token authentication is disabled." },
      {
        key: "cdnTokenMethod",
        label: "CDN token method",
        type: "select",
        default: "sha256",
        options: [
          { label: "sha256", value: "sha256" },
          { label: "hmac_sha256", value: "hmac_sha256" },
        ],
      },
      { key: "cdnTokenIncludeIp", label: "CDN token includes IP", type: "boolean", default: false, help: "Bind signed CDN URLs to the client IP." },
      { key: "signUrlExpire", label: "Sign URL expire (hours)", type: "number", default: 4 },
      { key: "placeholder", label: "Placeholder", type: "string", default: DEFAULT_PLACEHOLDER, help: "File created to keep empty directories; hidden from listings." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    if (!c.storageZoneName || !c.accessKey) throw new DriverError("INVALID_CONFIG", "storage zone name and access key are required");
    const endpoint = normalizeBaseURL(c.endpoint || DEFAULT_ENDPOINT, "endpoint");
    const cdnBase = c.cdnBaseUrl ? normalizeBaseURL(c.cdnBaseUrl, "cdn_base_url") : undefined;
    const zone = c.storageZoneName.replace(/^\/+|\/+$/g, "");
    const root = cleanPath(c.rootPath || "/");
    const placeholder = c.placeholder || DEFAULT_PLACEHOLDER;
    const expireHours = Number(c.signUrlExpire) > 0 ? Number(c.signUrlExpire) : 4;

    /** Mount path → absolute storage path (root path applied). */
    const full = (path: string) => cleanPath(root + "/" + path);
    const p = (o: Obj) => o.path ?? "/";

    function storageURL(path: string, dir: boolean) {
      const clean = cleanPath(path);
      if (clean === "/") return `${endpoint.origin}${endpoint.path}/${encodeSeg(zone)}/`;
      let u = `${endpoint.origin}${endpoint.path}/${encodeSeg(zone)}${encodePath(clean)}`;
      if (dir) u += "/";
      return u;
    }

    async function call(method: string, url: string, init: { body?: BodyInit; headers?: Record<string, string> } = {}) {
      const res = await ctx.fetch(url, { method, body: init.body, headers: { AccessKey: c.accessKey, ...init.headers } });
      if (res.ok) return res;
      let message = (await res.text()).trim();
      try {
        const errs = JSON.parse(message) as { Message?: string }[];
        if (Array.isArray(errs) && errs[0]?.Message) message = errs[0].Message;
      } catch {
        // not JSON
      }
      throw errorFromStatus(res.status, `bunny storage request failed: ${message.slice(0, 300) || res.statusText}`);
    }

    async function listAt(path: string, showPlaceholder: boolean): Promise<Obj[]> {
      const items = (await (await call("GET", storageURL(path, true), { headers: { accept: "application/json" } })).json()) as BunnyObject[];
      const out: Obj[] = [];
      for (const i of items ?? []) {
        if (!i.ObjectName) continue;
        if (!showPlaceholder && !i.IsDirectory && i.ObjectName === placeholder) continue;
        out.push({
          id: i.Guid,
          name: i.ObjectName,
          size: i.IsDirectory ? 0 : i.Length,
          isDir: i.IsDirectory,
          modified: parseBunnyTime(i.LastChanged),
          created: parseBunnyTime(i.DateCreated),
          mime: i.IsDirectory ? undefined : mimeFromName(i.ObjectName),
        });
      }
      return out;
    }

    async function putBytes(path: string, body: BodyInit, size: number, contentType: string) {
      const headers: Record<string, string> = { "content-type": contentType || "application/octet-stream" };
      if (size >= 0) headers["content-length"] = String(size);
      await call("PUT", storageURL(path, false), { body, headers });
    }

    function cdnURL(path: string) {
      const base = cdnBase!.path;
      const clean = cleanPath(path);
      return clean === "/" ? `${cdnBase!.origin}${base}/` : `${cdnBase!.origin}${base}${encodePath(clean)}`;
    }

    /** bunny.net token authentication (https://docs.bunny.net/docs/cdn-token-authentication). */
    async function signCDNURL(rawURL: string, clientIP: string) {
      const expires = String(Math.floor(Date.now() / 1000) + expireHours * 3600);
      const u = new URL(rawURL);
      const keys = [...new Set([...(u.searchParams as unknown as Iterable<[string, string]>)].map(([k]) => k))].filter((k) => k !== "token" && k !== "expires").sort();
      for (const k of keys) {
        if (u.searchParams.getAll(k).length > 1) throw new DriverError("INVALID_CONFIG", `duplicate query parameter "${k}" is not supported`);
      }
      const parameterData = keys.map((k) => `${k}=${u.searchParams.get(k)}`).join("&");
      let signaturePath: string;
      try {
        signaturePath = decodeURIComponent(u.pathname);
      } catch {
        signaturePath = u.pathname;
      }
      const ip = c.cdnTokenIncludeIp ? clientIP : "";
      let token: string;
      if ((c.cdnTokenMethod || "sha256").toLowerCase().trim() === "hmac_sha256") {
        token = "HS256-" + toBase64(await hmac("SHA-256", c.cdnTokenKey, signaturePath + expires + parameterData + ip), true);
      } else {
        token = toBase64(fromHex(await sha256Hex(c.cdnTokenKey + signaturePath + expires + parameterData + ip)), true);
      }
      u.searchParams.set("token", token);
      u.searchParams.set("expires", expires);
      return u.toString();
    }

    const driver: Driver = {
      async list(dir) {
        return listAt(full(p(dir)), false);
      },

      async get(path) {
        if (cleanPath(path) === "/") return { name: "", size: 0, isDir: true };
        const abs = full(path);
        const i = abs.lastIndexOf("/");
        const parent = i <= 0 ? "/" : abs.slice(0, i);
        const name = abs.slice(i + 1);
        try {
          return (await listAt(parent, true)).find((o) => o.name === name) ?? null;
        } catch (e) {
          if (e instanceof DriverError && e.code === "NOT_FOUND") return null;
          throw e;
        }
      },

      async link(file, args) {
        if (file.isDir) throw new DriverError("NOT_FOUND", "not a file");
        if (cdnBase) {
          const url = cdnURL(full(p(file)));
          return { url: c.cdnTokenKey ? await signCDNURL(url, args.ip ?? "") : url };
        }
        return { url: storageURL(full(p(file)), false), headers: { AccessKey: c.accessKey } };
      },

      async mkdir(parent, name) {
        await putBytes(full(`${p(parent)}/${name}/${placeholder}`), new Uint8Array(0), 0, "application/octet-stream");
      },

      async remove(obj) {
        await call("DELETE", storageURL(full(p(obj)), obj.isDir));
      },

      async put(dir, file) {
        const { body, size } = await fileBody(file);
        await putBytes(full(`${p(dir)}/${file.name}`), body, size, file.mime || "");
      },
    };
    return driver;
  },
});

function normalizeBaseURL(raw: string, what: string): { origin: string; path: string } {
  let s = raw.trim();
  if (!s.includes("://")) s = "https://" + s;
  try {
    const u = new URL(s);
    if (!u.host) throw new Error();
    return { origin: u.origin, path: u.pathname.replace(/\/+$/, "") };
  } catch {
    throw new DriverError("INVALID_CONFIG", `invalid ${what}`);
  }
}

/** `/a/b` form: leading slash, no trailing slash, no empty/`.`/`..` segments. */
function cleanPath(p: string) {
  const out: string[] = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return "/" + out.join("/");
}

const encodeSeg = (s: string) => encodeURIComponent(s);
const encodePath = (p: string) => p.split("/").map(encodeSeg).join("/");

/** Bunny returns times like `2024-01-02T03:04:05.123` (UTC, no zone) or RFC 3339. */
function parseBunnyTime(v: string): number | undefined {
  if (!v) return undefined;
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : v + "Z");
  return Number.isNaN(t) ? undefined : t;
}
