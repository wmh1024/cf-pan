/**
 * OneDrive / SharePoint via an Azure AD application (client-credentials flow, no user login).
 * Port of OpenList's `onedrive_app` driver. Path-based: every request addresses
 * `/users/{email}/drive/root:/path:` or `/sites/{siteId}/drive/root:/path:`.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  encodePath,
  errorFromStatus,
  fileBody,
  mimeFromName,
  normalizePath,
  sizedBody,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";

interface Config {
  region: "global" | "cn" | "us" | "de";
  clientId: string;
  clientSecret: string;
  tenantId: string;
  email: string;
  isSharepoint: boolean;
  siteId: string;
  chunkSize: number;
  customHost: string;
  rootPath: string;
}

const HOSTS: Record<Config["region"], { oauth: string; api: string }> = {
  global: { oauth: "https://login.microsoftonline.com", api: "https://graph.microsoft.com" },
  cn: { oauth: "https://login.chinacloudapi.cn", api: "https://microsoftgraph.chinacloudapi.cn" },
  us: { oauth: "https://login.microsoftonline.us", api: "https://graph.microsoft.us" },
  de: { oauth: "https://login.microsoftonline.de", api: "https://graph.microsoft.de" },
};

const SIMPLE_UPLOAD_MAX = 4 * 1024 * 1024;
/** Upload-session fragments must be multiples of 320 KiB and at most 60 MiB. */
const FRAGMENT_UNIT = 320 * 1024;
const FRAGMENT_MAX = 60 * 1024 * 1024;

interface GraphFile {
  id: string;
  name: string;
  size?: number;
  lastModifiedDateTime?: string;
  "@microsoft.graph.downloadUrl"?: string;
  file?: { mimeType?: string };
  thumbnails?: { medium?: { url?: string } }[];
  parentReference?: { driveId?: string };
}

/**
 * Accepts `<host>,<siteGuid>,<webGuid>`, `<host>:/sites/<name>[:]`, a full site URL or a bare host,
 * and returns the `/sites/{site-id}` segment form.
 */
function normalizeSiteId(siteId: string): string {
  siteId = siteId.trim();
  if (!siteId) return "";
  let host: string;
  let path: string;
  if (siteId.startsWith("https://") || siteId.startsWith("http://")) {
    let u: URL;
    try {
      u = new URL(siteId);
    } catch {
      return siteId;
    }
    if (!u.host) return siteId;
    host = u.host;
    path = decodeURIComponent(u.pathname);
  } else if (siteId.includes(":/")) {
    const i = siteId.indexOf(":/");
    host = siteId.slice(0, i);
    path = siteId.slice(i + 2);
  } else {
    return siteId.replace(/\/$/, "");
  }
  path = path.replace(/^[/:]+|[/:]+$/g, "");
  return path ? `${host}:/${path}:` : host;
}

function parseUploadId(id: string): [number, number, string] {
  const a = id.indexOf("|");
  const b = id.indexOf("|", a + 1);
  return [Number(id.slice(0, a)), Number(id.slice(a + 1, b)), id.slice(b + 1)];
}

export default defineDriver<Config>({
  manifest: {
    name: "onedrive-app",
    displayName: "OneDrive App",
    version: "1.0.0",
    sdk: 1,
    description: "OneDrive for Business / SharePoint through an Azure AD application (client credentials, no user login).",
    openlist: ["OnedriveAPP"],
    capabilities: { mkdir: true, rename: true, move: true, copy: true, remove: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      {
        key: "region",
        label: "Region",
        type: "select",
        required: true,
        default: "global",
        options: [
          { label: "global", value: "global" },
          { label: "cn", value: "cn" },
          { label: "us", value: "us" },
          { label: "de", value: "de" },
        ],
      },
      { key: "clientId", label: "Client ID", type: "string", required: true },
      { key: "clientSecret", label: "Client secret", type: "password", required: true },
      { key: "tenantId", label: "Tenant ID", type: "string", help: "Azure AD tenant (directory) ID. The app needs the Files.ReadWrite.All / Sites.ReadWrite.All application permission." },
      { key: "email", label: "Email", type: "string", help: "User whose OneDrive is mounted. Required unless SharePoint is enabled." },
      { key: "isSharepoint", label: "Is SharePoint", type: "boolean", default: false, help: "Mount a SharePoint site's default document library instead of a user's OneDrive" },
      {
        key: "siteId",
        label: "Site ID",
        type: "string",
        help: "One of: `<host>,<siteGuid>,<webGuid>`; `<host>:/sites/<name>`; or a full site URL. Point it at the site that owns the library — a bare host resolves to the empty root-site library",
      },
      { key: "chunkSize", label: "Chunk size (MB)", type: "number", default: 5 },
      { key: "customHost", label: "Custom host", type: "string", default: "", help: "Custom host for onedrive download link" },
      { key: "rootPath", label: "Root folder path", type: "string", default: "/" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const hosts = HOSTS[c.region] ?? HOSTS.global;
    if (!c.clientId || !c.clientSecret) throw new DriverError("INVALID_CONFIG", "client_id and client_secret are required");
    if (c.isSharepoint && !c.siteId) throw new DriverError("INVALID_CONFIG", "site_id is required when is_sharepoint is enabled");
    if (!c.isSharepoint && !c.email) throw new DriverError("INVALID_CONFIG", "email is required when is_sharepoint is disabled");
    const rootPath = normalizePath(c.rootPath || "/");
    const chunkMb = Number(c.chunkSize) >= 1 ? Number(c.chunkSize) : 5;
    const partSize = Math.min(FRAGMENT_MAX, Math.max(FRAGMENT_UNIT, Math.floor((chunkMb * 1024 * 1024) / FRAGMENT_UNIT) * FRAGMENT_UNIT));

    const siteId = () => normalizeSiteId(c.siteId);
    const driveBase = () => (c.isSharepoint ? `${hosts.api}/v1.0/sites/${siteId()}/drive` : `${hosts.api}/v1.0/users/${c.email}/drive`);
    /** Graph URL of a mount-relative path. */
    const metaUrl = (p: string) => {
      const full = normalizePath(rootPath + "/" + p);
      return full === "/" ? `${driveBase()}/root` : `${driveBase()}/root:${encodePath(full)}:`;
    };
    const childPath = (dir: Obj, name: string) => (dir.path ?? "/") + "/" + name;

    // ---- client-credentials token -------------------------------------------------
    let inflight: Promise<string> | null = null;
    async function fetchToken(): Promise<string> {
      let lastErr: unknown;
      for (let i = 0; i < 3; i++) {
        try {
          const res = await ctx.fetch(`${hosts.oauth}/${c.tenantId}/oauth2/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "client_credentials",
              client_id: c.clientId,
              client_secret: c.clientSecret,
              resource: hosts.api + "/",
              scope: hosts.api + "/.default",
            }).toString(),
          });
          const data = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number | string; error?: string; error_description?: string };
          if (data.error) throw new DriverError("UNAUTHORIZED", data.error_description || data.error);
          if (!res.ok) throw errorFromStatus(res.status === 400 ? 401 : res.status, "token request failed");
          if (!data.access_token) throw new DriverError("UNAUTHORIZED", "empty token");
          await ctx.state.set("access_token", data.access_token, Math.max(60, Number(data.expires_in ?? 3600) - 120));
          return data.access_token;
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr;
    }
    async function token(force = false): Promise<string> {
      if (!force) {
        const cached = await ctx.state.get<string>("access_token");
        if (cached) return cached;
      }
      inflight ??= fetchToken().finally(() => (inflight = null));
      return inflight;
    }

    /** Authenticated Graph request; refreshes the token once on InvalidAuthenticationToken. */
    async function request<T = any>(url: string, init: { method?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {}): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const headers: Record<string, string> = { accept: "application/json", ...init.headers, authorization: `Bearer ${await token(attempt > 0)}` };
        let body = init.body;
        if (init.json !== undefined) {
          headers["content-type"] = "application/json";
          body = JSON.stringify(init.json);
        }
        const res = await ctx.fetch(url, { method: init.method ?? "GET", headers, body });
        const text = await res.text();
        if (res.ok) return (text ? JSON.parse(text) : undefined) as T;
        let err: { code?: string; message?: string } = {};
        try {
          err = JSON.parse(text).error ?? {};
        } catch {
          /* not JSON */
        }
        // Never retry a consumed request stream.
        const replayable = !(init.body instanceof ReadableStream);
        if (attempt === 0 && replayable && (err.code === "InvalidAuthenticationToken" || res.status === 401)) continue;
        if (err.code === "nameAlreadyExists") throw new DriverError("ALREADY_EXISTS", err.message || "already exists");
        throw errorFromStatus(res.status, err.message || text.slice(0, 300) || res.statusText);
      }
    }

    const toObj = (f: GraphFile, parentId?: string): Obj => ({
      id: f.id,
      name: f.name,
      size: f.size ?? 0,
      isDir: !f.file,
      modified: f.lastModifiedDateTime ? Date.parse(f.lastModifiedDateTime) : undefined,
      mime: f.file ? (f.file.mimeType ?? mimeFromName(f.name)) : undefined,
      thumb: f.thumbnails?.[0]?.medium?.url || undefined,
      extra: parentId ? { parentId } : undefined,
    });

    async function idOf(o: Obj): Promise<string> {
      if (o.id) return o.id;
      return (await request<{ id: string }>(metaUrl(o.path ?? "/") + "?$select=id")).id;
    }

    async function resolveSiteId() {
      const sid = siteId();
      if (sid.includes(",")) return;
      const r = await request<{ id?: string }>(`${hosts.api}/v1.0/sites/${sid}?$select=id`);
      if (!r?.id) throw new DriverError("INVALID_CONFIG", "failed to resolve sharepoint site");
      await ctx.saveConfig({ siteId: r.id });
    }

    async function createSession(path: string): Promise<string> {
      const r = await request<{ uploadUrl?: string }>(metaUrl(path) + "/createUploadSession", { method: "POST" });
      if (!r?.uploadUrl) throw new DriverError("UPSTREAM", "failed to get upload URL from response");
      return r.uploadUrl;
    }

    async function putFragment(uploadUrl: string, body: BodyInit, offset: number, length: number, total: number) {
      const res = await ctx.fetch(uploadUrl, {
        method: "PUT",
        headers: { "content-range": `bytes ${offset}-${offset + length - 1}/${total}`, "content-length": String(length) },
        body,
      });
      if (res.status !== 200 && res.status !== 201 && res.status !== 202) {
        throw errorFromStatus(res.status, `upload fragment failed: ${(await res.text()).slice(0, 300)}`);
      }
      await res.body?.cancel();
    }

    const SELECT = "$select=id,name,size,lastModifiedDateTime,file,parentReference";

    const driver: Driver = {
      async init() {
        await token();
        if (c.isSharepoint) await resolveSiteId();
      },

      async list(dir) {
        const parentId = dir.id;
        const out: Obj[] = [];
        let next: string | undefined =
          metaUrl(dir.path ?? "/") +
          "/children?$top=1000&$expand=thumbnails($select=medium)&$select=id,name,size,lastModifiedDateTime,content.downloadUrl,file,parentReference";
        while (next) {
          const r: { value: GraphFile[]; "@odata.nextLink"?: string } = await request(next);
          for (const f of r.value) out.push(toObj(f, parentId));
          next = r["@odata.nextLink"];
        }
        return out;
      },

      async get(path) {
        try {
          const o = toObj(await request<GraphFile>(`${metaUrl(path)}?${SELECT}`));
          if (normalizePath(path) === "/") o.name = "";
          return o;
        } catch (e) {
          if (e instanceof DriverError && e.code === "NOT_FOUND") return null;
          throw e;
        }
      },

      async link(file) {
        const f = await request<GraphFile>(metaUrl(file.path ?? "/"));
        if (!f.file) throw new DriverError("NOT_FOUND", "not a file");
        let url = f["@microsoft.graph.downloadUrl"];
        if (!url) throw new DriverError("UPSTREAM", "no download url returned");
        if (c.customHost) {
          const u = new URL(url);
          u.host = c.customHost;
          url = u.toString();
        }
        return { url, expiresAt: Date.now() + 50 * 60 * 1000 };
      },

      async mkdir(parent, name) {
        return toObj(
          await request<GraphFile>(metaUrl(parent.path ?? "/") + "/children", {
            method: "POST",
            json: { name, folder: {}, "@microsoft.graph.conflictBehavior": "rename" },
          }),
        );
      },

      async move(obj, dst) {
        const id = await idOf(dst);
        await request(metaUrl(obj.path ?? "/"), { method: "PATCH", json: { parentReference: { id }, name: obj.name } });
      },

      async rename(obj, newName) {
        await request(metaUrl(obj.path ?? "/"), { method: "PATCH", json: { name: newName } });
      },

      async copy(obj, dst) {
        // Graph copies asynchronously (202 Accepted + monitor URL); the copy appears once it finishes.
        const d = await request<GraphFile>(metaUrl(dst.path ?? "/"));
        await request(metaUrl(obj.path ?? "/") + "/copy", {
          method: "POST",
          json: { parentReference: { driveId: d.parentReference?.driveId, id: d.id }, name: obj.name },
        });
      },

      async remove(obj) {
        await request(metaUrl(obj.path ?? "/"), { method: "DELETE" });
      },

      async put(dir, file) {
        const path = childPath(dir, file.name);
        if (file.size >= 0 && file.size <= SIMPLE_UPLOAD_MAX) {
          // Small enough to buffer, so the request can be replayed after a token refresh.
          const data = new Uint8Array(await new Response(file.stream).arrayBuffer());
          await request(metaUrl(path) + "/content", { method: "PUT", body: data });
          return;
        }
        const { body, size: total } = await fileBody(file);
        const stream = body instanceof ReadableStream ? body : new Response(body).body!;
        const uploadUrl = await createSession(path);
        let offset = 0;
        for await (const chunk of chunkStream(stream, partSize)) {
          await putFragment(uploadUrl, chunk, offset, chunk.byteLength, total);
          offset += chunk.byteLength;
        }
      },

      // Parts are uploaded sequentially; offset = (partNumber - 1) * partSize.
      // uploadId = "<size>|<partSize>|<uploadUrl>"
      multipart: {
        async init(dir, name, size) {
          const url = await createSession(childPath(dir, name));
          return { uploadId: `${size}|${partSize}|${url}`, partSize };
        },
        async part(_dir, _name, uploadId, partNumber, body, size) {
          const [total, ps, url] = parseUploadId(uploadId);
          const sized = await sizedBody(body, size);
          await putFragment(url, sized.body, (partNumber - 1) * ps, size, total);
          return { etag: String(partNumber) };
        },
        async complete() {
          // The session finalises itself once the last byte range is received.
        },
        async abort(_dir, _name, uploadId) {
          await ctx.fetch(parseUploadId(uploadId)[2], { method: "DELETE" }).catch(() => {});
        },
      },
    };
    return driver;
  },
});
