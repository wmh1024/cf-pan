/**
 * OneDrive / SharePoint share link (anonymous "anyone with the link" shares, optionally
 * password protected). Port of OpenList's `onedrive_sharelink` driver.
 *
 * Listing goes through SharePoint's `/_api/v2.1/graphql` renderListDataAsStream endpoint with
 * the share's guest cookie. Writes (mkdir/upload) use the drive access token embedded in the
 * share page's `_spPageContextInfo` and only work for shares that grant edit permission.
 */
import {
  DriverError,
  chunkStream,
  defineDriver,
  encodePath,
  errorFromStatus,
  fileBody,
  normalizePath,
  sizedBody,
  type Driver,
  type Obj,
} from "@cf-pan/sdk";

interface Config {
  url: string;
  password: string;
  rootPath: string;
}

const UA = "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const ACCEPT_LANGUAGE = "zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6";

const HEADER_TTL = 25 * 60 * 1000;
const DRIVE_TOKEN_TTL = 20 * 60 * 1000;
const DIRECT_LINK_TTL = 20 * 60 * 1000;
const SIMPLE_UPLOAD_LIMIT = 250 * 1024 * 1024;
const UPLOAD_CHUNK = 10 * 1024 * 1024;

type Headers_ = Record<string, string>;
interface Stamped<T> {
  v: T;
  at: number;
}
interface DriveCtx {
  driveUrl: string;
  token: string;
  rootPath: string;
}
interface Item {
  FSObjType?: string;
  FileLeafRef?: string;
  "Modified."?: string;
  File_x0020_Size?: string;
  UniqueId?: string;
  ".spItemUrl"?: string;
  "@content.downloadUrl"?: string;
}
interface ListData {
  NextHref?: string;
  Row?: Item[];
}

const GRAPHQL_QUERY =
  "query (\n        $listServerRelativeUrl: String!,$renderListDataAsStreamParameters: RenderListDataAsStreamParameters!,$renderListDataAsStreamQueryString: String!\n        )\n      {\n      \n      legacy {\n      \n      renderListDataAsStream(\n      listServerRelativeUrl: $listServerRelativeUrl,\n      parameters: $renderListDataAsStreamParameters,\n      queryString: $renderListDataAsStreamQueryString\n      )\n    }\n      \n      \n  perf {\n    executionTime\n    overheadTime\n    parsingTime\n    queryCount\n    validationTime\n    resolvers {\n      name\n      queryCount\n      resolveTime\n      waitTime\n    }\n  }\n    }";

/** Go's url.QueryEscape. */
function queryEscape(s: string): string {
  return encodeURIComponent(s)
    .replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, "+");
}
/** Go's url.QueryUnescape. */
function queryUnescape(s: string): string {
  return decodeURIComponent(s.replace(/\+/g, " "));
}
/** QueryEscape plus the `_`/`-` escaping SharePoint expects. */
const spEscape = (s: string) => queryEscape(s).replace(/_/g, "%5F").replace(/-/g, "%2D");

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** Attributes of every `<tag …>` in an HTML document (no DOM available in Workers). */
function findTags(html: string, tag: string): Record<string, string>[] {
  const out: Record<string, string>[] = [];
  const re = new RegExp(`<${tag}\\b((?:[^>"']|"[^"]*"|'[^']*')*)>`, "gi");
  for (let m; (m = re.exec(html)); ) {
    const attrs: Record<string, string> = {};
    const ar = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    for (let a; (a = ar.exec(m[1])); ) attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "");
    out.push(attrs);
  }
  return out;
}

/** `name=value` pairs of all Set-Cookie headers, joined as a Cookie header. */
function cookiesOf(res: Response, only?: string): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0].trim())
    .filter((c) => c && (!only || c.startsWith(only + "=")))
    .join("; ");
}

export default defineDriver<Config>({
  manifest: {
    name: "onedrive-sharelink",
    displayName: "OneDrive Sharelink",
    version: "1.0.0",
    sdk: 1,
    description: "Mount a OneDrive for Business / SharePoint folder share link (optionally password protected).",
    openlist: ["Onedrive Sharelink"],
    capabilities: { mkdir: true, upload: true, multipart: true, range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "url", label: "Share link URL", type: "url", required: true, help: "A OneDrive for Business / SharePoint folder share link (`https://xxx-my.sharepoint.com/:f:/g/personal/…`)." },
      { key: "password", label: "Share link password", type: "password", default: "" },
      { key: "rootPath", label: "Root folder path", type: "string", default: "/" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    if (!c.url) throw new DriverError("INVALID_CONFIG", "url is required");
    let shareUrl: URL;
    try {
      shareUrl = new URL(c.url);
    } catch {
      throw new DriverError("INVALID_CONFIG", "invalid share link URL");
    }
    // A "-my" host is a personal OneDrive; anything else is a SharePoint site.
    const isSharepoint = !c.url.includes("-my");
    const rootPath = normalizePath(c.rootPath || "/");
    const fullPath = (p: string) => normalizePath(rootPath + "/" + p);
    const baseHeaders = (): Headers_ => ({ "user-agent": UA, "accept-language": ACCEPT_LANGUAGE });

    // ---- guest cookie headers -----------------------------------------------------
    async function cookiesWithPassword(): Promise<string> {
      const page = await ctx.fetch(c.url, { headers: baseHeaders() });
      const html = await page.text();
      let viewstate = "";
      let eventvalidation = "";
      let postAction = "";
      for (const a of findTags(html, "input")) {
        if (a.id === "__VIEWSTATE") viewstate = a.value ?? "";
        else if (a.id === "__EVENTVALIDATION") eventvalidation = a.value ?? "";
      }
      for (const a of findTags(html, "form")) if (a.id === "inputForm") postAction = a.action ?? "";
      const res = await ctx.fetch(`${shareUrl.protocol}//${shareUrl.host}${postAction}`, {
        method: "POST",
        redirect: "manual",
        headers: { ...baseHeaders(), "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          txtPassword: c.password,
          __EVENTVALIDATION: eventvalidation,
          __VIEWSTATE: viewstate,
          __VIEWSTATEENCRYPTED: "",
        }).toString(),
      });
      await res.body?.cancel();
      const fedAuth = cookiesOf(res, "FedAuth");
      if (!fedAuth) throw new DriverError("UNAUTHORIZED", "wrong password");
      return fedAuth + ";";
    }

    async function fetchHeaders(): Promise<Headers_> {
      const h = baseHeaders();
      if (!c.password) {
        const res = await ctx.fetch(c.url, { headers: h, redirect: "manual" });
        await res.body?.cancel();
        const location = res.headers.get("location");
        if (!location) throw new DriverError("UNAUTHORIZED", "password protected link. Please provide password");
        h.cookie = cookiesOf(res);
        h.referer = location;
        h.authority = new URL(location, c.url).host;
      } else {
        h.cookie = await cookiesWithPassword();
        h.referer = c.url;
        h.authority = shareUrl.host;
      }
      await ctx.state.set("headers", { v: h, at: Date.now() } satisfies Stamped<Headers_>, 2 * 3600);
      return h;
    }

    let headersInflight: Promise<Headers_> | null = null;
    const refreshHeaders = () => (headersInflight ??= fetchHeaders().finally(() => (headersInflight = null)));

    async function validHeaders(): Promise<Headers_> {
      const cached = await ctx.state.get<Stamped<Headers_>>("headers");
      if (cached && Date.now() - cached.at < HEADER_TTL) return cached.v;
      try {
        return await refreshHeaders();
      } catch (e) {
        if (cached) return cached.v;
        throw e;
      }
    }

    // ---- share resolution -----------------------------------------------------------
    /** Follow the share link once: the redirect target, the download.aspx prefix and the shared folder's server path. */
    async function resolveShare(headers: Headers_) {
      const res = await ctx.fetch(c.url, { headers: c.password ? headers : baseHeaders(), redirect: "manual" });
      await res.body?.cancel();
      const redirectUrl = res.headers.get("location") ?? "";
      if (!redirectUrl) throw new DriverError("UPSTREAM", "share link did not return a redirect URL");
      let downloadLinkPrefix: string;
      if (isSharepoint) {
        const page = await ctx.fetch(redirectUrl, { headers, redirect: "manual" });
        const body = await page.text();
        const m = /templateUrl":"(.*?)"/.exec(body);
        if (!m) throw new DriverError("UPSTREAM", "templateUrl not found in share page");
        let template = m[1];
        try {
          template = JSON.parse(`"${template}"`);
        } catch {
          /* keep raw */
        }
        const q = template.indexOf("?id=");
        if (q < 0) throw new DriverError("UPSTREAM", "unexpected templateUrl in share page");
        template = template.slice(0, q);
        template = template.slice(0, template.lastIndexOf("/"));
        downloadLinkPrefix = template + "/download.aspx?UniqueId=";
      } else {
        downloadLinkPrefix = redirectUrl.slice(0, redirectUrl.lastIndexOf("/")) + "/download.aspx?UniqueId=";
      }
      const rootFolder = queryUnescape(new URLSearchParams(redirectUrl.slice(redirectUrl.indexOf("?") + 1)).get("id") ?? "");
      await ctx.state.set("dlPrefix", downloadLinkPrefix);
      return { redirectUrl, downloadLinkPrefix, rootFolder };
    }

    async function getFiles(path: string, retried = false): Promise<Item[]> {
      const headers = retried ? await refreshHeaders() : await validHeaders();
      try {
        return await getFilesWith(headers, path);
      } catch (e) {
        if (retried || (e instanceof DriverError && e.code !== "UNAUTHORIZED" && e.code !== "FORBIDDEN" && e.code !== "UPSTREAM")) throw e;
        return getFiles(path, true);
      }
    }

    async function getFilesWith(headers: Headers_, path: string): Promise<Item[]> {
      const { redirectUrl, rootFolder: root } = await resolveShare(headers);
      const relativePath = root.split("Documents")[0] + "Documents";
      const relativeUrl = spEscape(relativePath);
      const rootFolder = path !== "/" ? root + path : root;
      const rootFolderUrl = spEscape(rootFolder);
      const apiBase = redirectUrl.split("/").slice(0, -3).join("/");
      const postHeaders = { ...headers, "content-type": "application/json;odata=verbose" };

      const body = JSON.stringify({
        query: GRAPHQL_QUERY,
        variables: {
          listServerRelativeUrl: relativePath,
          renderListDataAsStreamParameters: {
            renderOptions: 5707527,
            allowMultipleValueFilterForTaxonomyFields: true,
            addRequiredFields: true,
            folderServerRelativeUrl: rootFolder,
          },
          renderListDataAsStreamQueryString: `@a1='${relativeUrl}'&RootFolder=${rootFolderUrl}&TryNewExperienceSingle=TRUE`,
        },
      });
      const res = await ctx.fetch(apiBase + "/_api/v2.1/graphql", { method: "POST", headers: postHeaders, body });
      const text = await res.text();
      if (!res.ok) throw errorFromStatus(res.status, text.slice(0, 300) || res.statusText);
      const data = JSON.parse(text) as {
        data?: { legacy?: { renderListDataAsStream?: { ListData?: ListData; ViewMetadata?: { ListViewXml?: string } } } };
      };
      const stream = data.data?.legacy?.renderListDataAsStream;
      const items = [...(stream?.ListData?.Row ?? [])];
      let nextHref = stream?.ListData?.NextHref ?? "";
      if (nextHref) {
        const pageBody = JSON.stringify({
          parameters: {
            __metadata: { type: "SP.RenderListDataParameters" },
            RenderOptions: 1216519,
            ViewXml: stream?.ViewMetadata?.ListViewXml ?? "",
            AllowMultipleValueFilterForTaxonomyFields: true,
            AddRequiredFields: true,
          },
        });
        while (nextHref) {
          const href = `${nextHref}&@a1=%27${relativeUrl}%27&TryNewExperienceSingle=TRUE`;
          const r = await ctx.fetch(`${apiBase}/_api/web/GetListUsingPath(DecodedUrl=@a1)/RenderListDataAsStream${href}`, {
            method: "POST",
            headers: postHeaders,
            body: pageBody,
          });
          const t = await r.text();
          if (!r.ok) throw errorFromStatus(r.status, t.slice(0, 300) || r.statusText);
          const page = JSON.parse(t) as { ListData?: ListData };
          items.push(...(page.ListData?.Row ?? []));
          nextHref = page.ListData?.NextHref ?? "";
        }
      }
      return items;
    }

    // ---- drive context (for writes and folder sizes) -------------------------------
    async function fetchDriveCtx(): Promise<DriveCtx> {
      const headers = await validHeaders();
      const res = await ctx.fetch(c.url, { headers, redirect: "manual" });
      await res.body?.cancel();
      const redirectUrl = res.headers.get("location");
      if (!redirectUrl) throw new DriverError("UPSTREAM", "share link did not return redirect URL");
      const page = await ctx.fetch(redirectUrl, { headers });
      const body = await page.text();
      if (!page.ok) throw errorFromStatus(page.status, "onedrive page request failed");
      const m = /var _spPageContextInfo=(\{[\s\S]*?\});_spPageContextInfo/.exec(body);
      if (!m) throw new DriverError("UPSTREAM", "failed to find _spPageContextInfo");
      const info = JSON.parse(m[1]) as { listUrl?: string; driveInfo?: { ".driveUrl"?: string; ".driveAccessToken"?: string } };
      const driveUrl = info.driveInfo?.[".driveUrl"];
      const token = info.driveInfo?.[".driveAccessToken"];
      if (!driveUrl) throw new DriverError("UPSTREAM", "failed to get drive URL from page context");
      if (!token) throw new DriverError("FORBIDDEN", "failed to get drive access token from page context");
      const d: DriveCtx = { driveUrl, token, rootPath: driveRootPath(redirectUrl, info.listUrl ?? "") };
      await ctx.state.set("drive", { v: d, at: Date.now() } satisfies Stamped<DriveCtx>, 2 * 3600);
      return d;
    }

    let driveInflight: Promise<DriveCtx> | null = null;
    async function driveCtx(force = false): Promise<DriveCtx> {
      const cached = await ctx.state.get<Stamped<DriveCtx>>("drive");
      if (!force && cached && Date.now() - cached.at < DRIVE_TOKEN_TTL) return cached.v;
      try {
        return await (driveInflight ??= fetchDriveCtx().finally(() => (driveInflight = null)));
      } catch (e) {
        if (cached && !force) return cached.v;
        throw e;
      }
    }

    const drivePathUrl = (d: DriveCtx, path: string) => {
      const p = normalizePath(d.rootPath + "/" + fullPath(path));
      return p === "/" ? `${d.driveUrl}/root` : `${d.driveUrl}/root:${encodePath(p)}:`;
    };
    const withToken = (raw: string, token: string) => {
      const u = new URL(raw);
      u.searchParams.set("access_token", token.replace(/^access_token=/, ""));
      return u.toString();
    };

    /** JSON request against the drive API (token in the query string), re-reading the page context once on 401. */
    async function driveJson<T = any>(method: string, build: (d: DriveCtx) => string, body?: unknown): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const d = await driveCtx(attempt > 0);
        const headers: Headers_ = { accept: "application/json;odata.metadata=minimal" };
        if (body !== undefined) headers["content-type"] = "application/json";
        const res = await ctx.fetch(withToken(build(d), d.token), {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        if (res.ok) return (text ? JSON.parse(text) : undefined) as T;
        if (attempt === 0 && res.status === 401) continue;
        throw errorFromStatus(res.status, text.slice(0, 300) || res.statusText);
      }
    }

    async function folderSizes(path: string): Promise<Map<string, number>> {
      const sizes = new Map<string, number>();
      const d = await driveCtx();
      let next = drivePathUrl(d, path) + "/children?$select=name,size,folder";
      while (next) {
        const url = next;
        const r = await driveJson<{ value: { name: string; size?: number; folder?: unknown }[]; "@odata.nextLink"?: string }>("GET", () => url);
        for (const i of r.value) if (i.folder != null) sizes.set(i.name, i.size ?? 0);
        next = r["@odata.nextLink"] ?? "";
      }
      return sizes;
    }

    async function createSession(path: string): Promise<string> {
      const r = await driveJson<{ uploadUrl?: string }>("POST", (d) => drivePathUrl(d, path) + "/createUploadSession", {
        item: { "@microsoft.graph.conflictBehavior": "rename" },
      });
      if (!r?.uploadUrl) throw new DriverError("UPSTREAM", "failed to get upload URL from response");
      return r.uploadUrl;
    }

    async function putFragment(uploadUrl: string, body: BodyInit, start: number, size: number, total: number) {
      const headers: Headers_ = { "content-length": String(size) };
      if (total > 0) headers["content-range"] = `bytes ${start}-${start + size - 1}/${total}`;
      const res = await ctx.fetch(uploadUrl, { method: "PUT", headers, body });
      if (res.status !== 200 && res.status !== 201 && res.status !== 202) {
        throw errorFromStatus(res.status, (await res.text()).slice(0, 300) || "upload chunk failed");
      }
      await res.body?.cancel();
    }

    /** Cookie-free temporary download URL for a file, or null. */
    async function directUrl(file: Obj, rawUrl: string, headers: Headers_): Promise<string | null> {
      const spItemUrl = file.extra?.spItemUrl as string | undefined;
      if (spItemUrl) {
        const res = await ctx.fetch(spItemUrl, { headers: { ...headers, accept: "application/json;odata.metadata=minimal" }, redirect: "manual" });
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as { "@content.downloadUrl"?: string };
          if (data["@content.downloadUrl"]) return data["@content.downloadUrl"];
        } else await res.body?.cancel();
      }
      const contentUrl = file.extra?.contentDownloadUrl as string | undefined;
      if (contentUrl) return contentUrl;
      const res = await ctx.fetch(rawUrl, { headers, redirect: "manual" });
      await res.body?.cancel();
      const location = res.headers.get("location");
      return location ? new URL(location, rawUrl).toString() : null;
    }

    const driver: Driver = {
      async init() {
        await refreshHeaders();
      },

      async list(dir) {
        const path = fullPath(dir.path ?? "/");
        const items = await getFiles(path);
        let sizes = new Map<string, number>();
        try {
          sizes = await folderSizes(dir.path ?? "/");
        } catch {
          // Folder sizes are cosmetic; read-only shares carry no drive token.
        }
        return items.map((i): Obj => {
          const name = i.FileLeafRef ?? "";
          const isDir = Number(i.FSObjType) === 1;
          return {
            id: i.UniqueId,
            name,
            size: (isDir ? sizes.get(name) : undefined) ?? (parseInt(i.File_x0020_Size ?? "", 10) || 0),
            isDir,
            modified: i["Modified."] ? Date.parse(i["Modified."]) || undefined : undefined,
            extra: { spItemUrl: i[".spItemUrl"], contentDownloadUrl: i["@content.downloadUrl"] },
          };
        });
      },

      async link(file) {
        const id = file.id ?? "";
        if (id.length < 2) throw new DriverError("NOT_FOUND", "file id missing");
        const headers = await validHeaders();
        const prefix = (await ctx.state.get<string>("dlPrefix")) ?? (await resolveShare(headers)).downloadLinkPrefix;
        const url = prefix + id.slice(1, -1);
        const direct = await directUrl(file, url, headers).catch(() => null);
        if (direct) return { url: direct, expiresAt: Date.now() + DIRECT_LINK_TTL };
        // Fall back to download.aspx with the guest cookie (always proxied).
        return { url, headers };
      },

      async mkdir(parent, name) {
        await driveJson("POST", (d) => drivePathUrl(d, parent.path ?? "/") + "/children", {
          name,
          folder: {},
          "@microsoft.graph.conflictBehavior": "fail",
        });
      },

      async put(dir, file) {
        const path = (dir.path ?? "/") + "/" + file.name;
        const { body, size } = await fileBody(file);
        if (size <= SIMPLE_UPLOAD_LIMIT) {
          const d = await driveCtx();
          const res = await ctx.fetch(withToken(drivePathUrl(d, path) + "/content", d.token), {
            method: "PUT",
            headers: { "content-length": String(size) },
            body,
          });
          if (res.status !== 200 && res.status !== 201) throw errorFromStatus(res.status, (await res.text()).slice(0, 300) || "failed to upload content");
          await res.body?.cancel();
          return;
        }
        const uploadUrl = await createSession(path);
        const stream = body instanceof ReadableStream ? body : new Response(body).body!;
        let offset = 0;
        for await (const chunk of chunkStream(stream, UPLOAD_CHUNK)) {
          await putFragment(uploadUrl, chunk, offset, chunk.byteLength, size);
          offset += chunk.byteLength;
        }
      },

      // Sequential upload session; uploadId = "<size>|<uploadUrl>".
      multipart: {
        async init(dir, name, size) {
          const url = await createSession((dir.path ?? "/") + "/" + name);
          return { uploadId: `${size}|${url}`, partSize: UPLOAD_CHUNK };
        },
        async part(_dir, _name, uploadId, partNumber, body, size) {
          const i = uploadId.indexOf("|");
          const total = Number(uploadId.slice(0, i));
          await putFragment(uploadId.slice(i + 1), (await sizedBody(body, size)).body, (partNumber - 1) * UPLOAD_CHUNK, size, total);
          return { etag: String(partNumber) };
        },
        async complete() {
          // The session finalises itself once the last byte range is received.
        },
        async abort(_dir, _name, uploadId) {
          await ctx.fetch(uploadId.slice(uploadId.indexOf("|") + 1), { method: "DELETE" }).catch(() => {});
        },
      },
    };
    return driver;
  },
});

/** Path of the shared folder inside its drive, derived from the redirect's `id` and the list URL. */
function driveRootPath(redirectUrl: string, listUrl: string): string {
  let id: string | null;
  try {
    id = new URL(redirectUrl).searchParams.get("id");
  } catch {
    return "/";
  }
  if (!id || !listUrl || id === listUrl) return "/";
  const base = listUrl.replace(/\/+$/, "");
  return id.startsWith(base + "/") ? normalizePath(id.slice(base.length)) : "/";
}
