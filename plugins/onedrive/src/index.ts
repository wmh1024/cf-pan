/**
 * OneDrive / SharePoint driver (Microsoft Graph).
 *
 * Addressing: items are addressed by id when the host hands us an Obj that came from
 * `list()`, otherwise by path (`/me/drive/root:/a/b:`). `rootPath` is prepended to every path.
 */
import {
  chunkStream,
  fileBody,
  sizedBody,
  DriverError,
  defineDriver,
  encodePath,
  fetchJson,
  mimeFromName,
  normalizePath,
  oauthTokenManager,
  type Driver,
  type FetchJsonInit,
  type Obj,
} from "@cf-pan/sdk";

interface Config {
  region: "global" | "cn" | "us" | "de";
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  refreshToken: string;
  isSharepoint: boolean;
  siteId: string;
  rootPath: string;
}

const HOSTS: Record<Config["region"], { oauth: string; api: string }> = {
  global: { oauth: "https://login.microsoftonline.com", api: "https://graph.microsoft.com" },
  cn: { oauth: "https://login.chinacloudapi.cn", api: "https://microsoftgraph.chinacloudapi.cn" },
  us: { oauth: "https://login.microsoftonline.us", api: "https://graph.microsoft.us" },
  de: { oauth: "https://login.microsoftonline.de", api: "https://graph.microsoft.de" },
};

/** Upload-session fragment size: must be a multiple of 320 KiB. 32 × 320 KiB = 10 MiB. */
const CHUNK = 320 * 1024 * 32;
const SIMPLE_UPLOAD_MAX = 4 * 1024 * 1024;

interface GraphItem {
  id: string;
  name: string;
  size?: number;
  folder?: unknown;
  file?: { mimeType?: string; hashes?: { sha1Hash?: string; sha256Hash?: string; quickXorHash?: string } };
  lastModifiedDateTime?: string;
  createdDateTime?: string;
  parentReference?: { driveId?: string; id?: string };
  "@microsoft.graph.downloadUrl"?: string;
}

export default defineDriver<Config>({
  manifest: {
    name: "onedrive",
    displayName: "OneDrive / SharePoint",
    version: "1.0.0",
    sdk: 1,
    description: "Microsoft OneDrive (personal / business / 世纪互联) and SharePoint document libraries via Microsoft Graph.",
    openlist: ["OneDrive"],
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
          { label: "Global", value: "global" },
          { label: "China (世纪互联)", value: "cn" },
          { label: "US Government", value: "us" },
          { label: "Germany", value: "de" },
        ],
      },
      { key: "clientId", label: "Client ID", type: "string", required: true },
      { key: "clientSecret", label: "Client secret", type: "password", required: true },
      { key: "redirectUri", label: "Redirect URI", type: "url", required: true, default: "https://api.oplist.org/onedrive/callback", help: "Must match the redirect URI used when the refresh token was obtained." },
      { key: "refreshToken", label: "Refresh token", type: "password", required: true },
      { key: "isSharepoint", label: "SharePoint", type: "boolean", default: false },
      { key: "siteId", label: "SharePoint site id", type: "string", help: "Required when SharePoint is enabled." },
      { key: "rootPath", label: "Root path", type: "string", default: "/", help: "Folder inside the drive used as the mount root." },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const hosts = HOSTS[c.region] ?? HOSTS.global;
    if (c.isSharepoint && !c.siteId) throw new DriverError("INVALID_CONFIG", "siteId is required for SharePoint");
    const driveBase = `${hosts.api}/v1.0${c.isSharepoint ? `/sites/${c.siteId}/drive` : "/me/drive"}`;
    const rootPath = normalizePath(c.rootPath || "/");

    const tokens = oauthTokenManager(ctx, {
      tokenUrl: `${hosts.oauth}/common/oauth2/v2.0/token`,
      body: (rt) => ({
        grant_type: "refresh_token",
        refresh_token: rt,
        client_id: c.clientId,
        client_secret: c.clientSecret,
        redirect_uri: c.redirectUri,
      }),
    });

    async function api<T = any>(url: string, init: FetchJsonInit = {}): Promise<T> {
      const full = url.startsWith("http") ? url : driveBase + url;
      for (let attempt = 0; ; attempt++) {
        const headers = new Headers(init.headers);
        headers.set("authorization", `Bearer ${await tokens.token(attempt > 0)}`);
        try {
          return await fetchJson<T>(ctx.fetch, full, { ...init, headers });
        } catch (e) {
          if (attempt === 0 && e instanceof DriverError && e.code === "UNAUTHORIZED") continue;
          throw e;
        }
      }
    }

    /** Graph URL segment for a drive-relative absolute path. */
    const pathRef = (p: string) => {
      const full = normalizePath(rootPath + "/" + p);
      return full === "/" ? "/root" : `/root:${encodePath(full)}:`;
    };
    const ref = (o: Obj) => (o.id ? `/items/${o.id}` : pathRef(o.path ?? "/"));
    /** Address of a (possibly not yet existing) child of `dir`, usable with `/content` or `/createUploadSession`. */
    const childRef = (dir: Obj, name: string) =>
      dir.id ? `/items/${dir.id}:/${encodeURIComponent(name)}:` : pathRef(`${dir.path ?? "/"}/${name}`);

    async function idOf(o: Obj): Promise<string> {
      if (o.id) return o.id;
      return (await api<GraphItem>(ref(o) + "?$select=id")).id;
    }

    let driveId: string | undefined;
    async function getDriveId() {
      driveId ??= (await api<{ id: string }>("?$select=id")).id;
      return driveId;
    }

    const toObj = (i: GraphItem): Obj => ({
      id: i.id,
      name: i.name,
      size: i.size ?? 0,
      isDir: !!i.folder,
      modified: i.lastModifiedDateTime ? Date.parse(i.lastModifiedDateTime) : undefined,
      created: i.createdDateTime ? Date.parse(i.createdDateTime) : undefined,
      mime: i.folder ? undefined : (i.file?.mimeType ?? mimeFromName(i.name)),
      hash: i.file?.hashes
        ? Object.fromEntries(
            Object.entries({ sha1: i.file.hashes.sha1Hash, sha256: i.file.hashes.sha256Hash, quickxor: i.file.hashes.quickXorHash }).filter(
              (e): e is [string, string] => !!e[1],
            ),
          )
        : undefined,
    });

    const SELECT = "$select=id,name,size,folder,file,lastModifiedDateTime,createdDateTime";

    async function uploadSession(dir: Obj, name: string): Promise<string> {
      const r = await api<{ uploadUrl: string }>(childRef(dir, name) + "/createUploadSession", {
        method: "POST",
        json: { item: { "@microsoft.graph.conflictBehavior": "replace" } },
      });
      return r.uploadUrl;
    }

    /** Upload one fragment to an upload session (no auth header: the URL is pre-signed). */
    async function putFragment(uploadUrl: string, data: Uint8Array | ReadableStream<Uint8Array>, offset: number, length: number, total: number) {
      let body: BodyInit = data as BodyInit;
      if (data instanceof ReadableStream) {
        const fl = await sizedBody(data, length);
        body = fl.body;
      }
      const res = await ctx.fetch(uploadUrl, {
        method: "PUT",
        headers: { "content-range": `bytes ${offset}-${offset + length - 1}/${total}`, "content-length": String(length) },
        body,
      });
      if (!res.ok) throw new DriverError("UPSTREAM", `upload fragment failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      return res;
    }

    const driver: Driver = {
      async init() {
        await tokens.token();
      },

      async list(dir) {
        const out: Obj[] = [];
        let url: string | undefined = `${ref(dir)}/children?${SELECT}&$top=1000`;
        while (url) {
          const r: { value: GraphItem[]; "@odata.nextLink"?: string } = await api(url);
          for (const i of r.value) out.push(toObj(i));
          url = r["@odata.nextLink"];
        }
        return out;
      },

      async get(path) {
        try {
          const i = await api<GraphItem>(`${pathRef(path)}?${SELECT}`);
          const o = toObj(i);
          if (normalizePath(path) === "/") o.name = "";
          return o;
        } catch (e) {
          if (e instanceof DriverError && e.code === "NOT_FOUND") return null;
          throw e;
        }
      },

      async link(file) {
        const i = await api<GraphItem>(ref(file) + "?$select=id,@microsoft.graph.downloadUrl");
        const url = i["@microsoft.graph.downloadUrl"];
        if (!url) throw new DriverError("UPSTREAM", "no download url returned");
        return { url, expiresAt: Date.now() + 50 * 60 * 1000 };
      },

      async mkdir(parent, name) {
        const i = await api<GraphItem>(`${ref(parent)}/children`, {
          method: "POST",
          json: { name, folder: {}, "@microsoft.graph.conflictBehavior": "fail" },
        });
        return toObj(i);
      },

      async rename(obj, newName) {
        return toObj(await api<GraphItem>(ref(obj), { method: "PATCH", json: { name: newName } }));
      },

      async move(obj, dst) {
        const id = await idOf(dst);
        return toObj(await api<GraphItem>(ref(obj), { method: "PATCH", json: { parentReference: { id } } }));
      },

      async copy(obj, dst) {
        // Graph copies asynchronously (202 + monitor URL). We fire and return; the copy
        // shows up once Microsoft finishes it.
        const [id, did] = await Promise.all([idOf(dst), getDriveId()]);
        const res = await ctx.fetch(driveBase + ref(obj) + "/copy", {
          method: "POST",
          headers: { authorization: `Bearer ${await tokens.token()}`, "content-type": "application/json" },
          body: JSON.stringify({ parentReference: { driveId: did, id } }),
        });
        if (res.status !== 202 && !res.ok) throw new DriverError("UPSTREAM", `copy failed: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      },

      async remove(obj) {
        const res = await ctx.fetch(driveBase + ref(obj), {
          method: "DELETE",
          headers: { authorization: `Bearer ${await tokens.token()}` },
        });
        if (!res.ok && res.status !== 404) throw new DriverError("UPSTREAM", `delete failed: HTTP ${res.status}`);
      },

      async put(dir, file) {
        if (file.size >= 0 && file.size <= SIMPLE_UPLOAD_MAX) {
          const data = new Uint8Array(await new Response(file.stream).arrayBuffer());
          return toObj(
            await api<GraphItem>(childRef(dir, file.name) + "/content", {
              method: "PUT",
              headers: { "content-type": file.mime || mimeFromName(file.name) },
              body: data,
            }),
          );
        }
        const { body: sized, size: total } = await fileBody(file);
        const stream = new Response(sized).body!;
        const uploadUrl = await uploadSession(dir, file.name);
        let offset = 0;
        let last: Response | undefined;
        for await (const chunk of chunkStream(stream, CHUNK)) {
          last = await putFragment(uploadUrl, chunk, offset, chunk.byteLength, total);
          offset += chunk.byteLength;
        }
        if (last && (last.status === 200 || last.status === 201)) return toObj(await last.json());
      },

      // Parts must be uploaded sequentially (Graph requires in-order fragments).
      // uploadId = "<size>|<uploadUrl>"
      multipart: {
        async init(dir, name, size) {
          const url = await uploadSession(dir, name);
          return { uploadId: `${size}|${url}`, partSize: CHUNK };
        },
        async part(_dir, _name, uploadId, partNumber, body, size) {
          const i = uploadId.indexOf("|");
          const total = Number(uploadId.slice(0, i));
          await putFragment(uploadId.slice(i + 1), body, (partNumber - 1) * CHUNK, size, total);
          return { etag: String(partNumber) };
        },
        async complete() {
          // The session finalises itself when the last byte range is received.
        },
        async abort(_dir, _name, uploadId) {
          await ctx.fetch(uploadId.slice(uploadId.indexOf("|") + 1), { method: "DELETE" }).catch(() => {});
        },
      },
    };
    return driver;
  },
});
