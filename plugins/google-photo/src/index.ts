/**
 * Google Photos (Photos Library API) driver. Id-based, read-only.
 *
 * The root lists three virtual folders: `all` (every media item), `albums` and `share_albums`;
 * albums list their media items. Downloads use `baseUrl=d` (images) / `baseUrl=dv` (videos).
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, oauthTokenManager, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootFolderId: string;
  refreshToken: string;
  clientId: string;
  clientSecret: string;
  showArchive: boolean;
}

const API = "https://photoslibrary.googleapis.com/v1";
const FETCH_ALL = "all";
const FETCH_ALBUMS = "albums";
const FETCH_ROOT = "root";
const FETCH_SHARE_ALBUMS = "share_albums";

interface MediaItem {
  id: string;
  title?: string;
  baseUrl?: string;
  coverPhotoBaseUrl?: string;
  mimeType?: string;
  filename?: string;
  mediaMetadata?: { creationTime?: string; width?: string; height?: string };
}

interface Items {
  nextPageToken?: string;
  mediaItems?: MediaItem[];
  albums?: MediaItem[];
  sharedAlbums?: MediaItem[];
}

export default defineDriver<Config>({
  manifest: {
    name: "google-photo",
    displayName: "Google Photos",
    version: "1.0.0",
    sdk: 1,
    description: "Google Photos library (all media, albums and shared albums) through the Photos Library API.",
    openlist: ["GooglePhoto"],
    capabilities: { range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "root", help: "`root`, `all`, `albums`, `share_albums` or an album id." },
      { key: "refreshToken", label: "Refresh token", type: "password", required: true },
      { key: "clientId", label: "Client ID", type: "string", required: true, default: "202264815644.apps.googleusercontent.com" },
      { key: "clientSecret", label: "Client secret", type: "password", required: true, default: "X4Z3ca8xfWDb1Voo-F9a7ZxJ" },
      { key: "showArchive", label: "Show archive", type: "boolean", default: false, help: "Kept for OpenList compatibility; currently has no effect (as in OpenList)." },
    ],
  },

  create(ctx) {
    const tokens = oauthTokenManager(ctx, { tokenUrl: "https://www.googleapis.com/oauth2/v4/token" });

    async function request<T>(url: string, init: { method?: string; query?: Record<string, string> } = {}): Promise<T> {
      const u = new URL(url);
      for (const [k, v] of Object.entries(init.query ?? {})) u.searchParams.set(k, v);
      for (let attempt = 0; ; attempt++) {
        const res = await ctx.fetch(u.toString(), {
          method: init.method ?? "GET",
          headers: { authorization: `Bearer ${await tokens.token(attempt > 0)}`, "accept-encoding": "gzip" },
        });
        const text = await res.text();
        if (res.ok) return (text ? JSON.parse(text) : {}) as T;
        let code = res.status;
        let message = text.slice(0, 300);
        try {
          const e = JSON.parse(text) as { error?: { code?: number; message?: string } };
          if (e.error?.code) code = e.error.code;
          if (e.error?.message) message = e.error.message;
        } catch {}
        if (code === 401 && attempt === 0) continue;
        throw errorFromStatus(code, message);
      }
    }

    async function fetchItems(url: string, query: Record<string, string>, method: string): Promise<MediaItem[]> {
      const out: MediaItem[] = [];
      let pageToken = "";
      do {
        const q = { ...query };
        if (pageToken) q.pageToken = pageToken;
        const r = await request<Items>(url, { method, query: q });
        out.push(...(r.mediaItems ?? []), ...(r.albums ?? []), ...(r.sharedAlbums ?? []));
        pageToken = r.nextPageToken ?? "";
      } while (pageToken);
      return out;
    }

    function getFiles(id: string): Promise<MediaItem[]> {
      switch (id) {
        case FETCH_ALL:
          return fetchItems(`${API}/mediaItems`, { fields: "mediaItems(id,baseUrl,mimeType,mediaMetadata,filename),nextPageToken", pageSize: "100" }, "GET");
        case FETCH_ALBUMS:
          return fetchItems(`${API}/albums`, { fields: "albums(id,title,coverPhotoBaseUrl),nextPageToken", pageSize: "50" }, "GET");
        case FETCH_SHARE_ALBUMS:
          return fetchItems(`${API}/sharedAlbums`, { fields: "sharedAlbums(id,title,coverPhotoBaseUrl),nextPageToken", pageSize: "50" }, "GET");
        case FETCH_ROOT:
          return Promise.resolve([FETCH_ALL, FETCH_ALBUMS, FETCH_SHARE_ALBUMS].map((v) => ({ id: v, title: v })));
        default:
          return fetchItems(
            `${API}/mediaItems:search`,
            { fields: "mediaItems(id,baseUrl,mimeType,mediaMetadata,filename),nextPageToken", pageSize: "100", albumId: id },
            "POST",
          );
      }
    }

    const toObj = (f: MediaItem): Obj => {
      if (f.mediaMetadata) {
        const name = f.filename ?? "";
        return {
          id: f.id,
          name,
          size: 0,
          isDir: false,
          modified: f.mediaMetadata.creationTime ? Date.parse(f.mediaMetadata.creationTime) : undefined,
          mime: f.mimeType || mimeFromName(name),
          thumb: f.baseUrl ? f.baseUrl + "=w100-h100-c" : undefined,
        };
      }
      return { id: f.id, name: f.title ?? "", size: 0, isDir: true };
    };

    const driver: Driver = {
      async init() {
        await tokens.token(true);
      },

      async root() {
        return { id: ctx.config.rootFolderId || FETCH_ROOT, name: "", size: 0, isDir: true };
      },

      async list(dir) {
        return (await getFiles(dir.id ?? FETCH_ROOT)).map(toObj);
      },

      async link(file) {
        if (!file.id) throw new DriverError("INTERNAL", "object has no id");
        const f = await request<MediaItem>(`${API}/mediaItems/${encodeURIComponent(file.id)}`, {
          query: { fields: "mediaMetadata,baseUrl,mimeType" },
        });
        // baseUrls are valid for 60 minutes.
        const expiresAt = Date.now() + 55 * 60_000;
        if (f.mimeType?.includes("image/")) return { url: f.baseUrl + "=d", expiresAt };
        if (f.mimeType?.includes("video/")) return { url: f.baseUrl + "=dv", expiresAt };
        throw new DriverError("NOT_SUPPORTED", `unsupported media type ${f.mimeType ?? "unknown"}`);
      },
    };
    return driver;
  },
});
