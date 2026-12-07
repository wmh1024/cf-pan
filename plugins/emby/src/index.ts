/**
 * Emby driver (read-only). Id-based: browses the Emby library tree of a user and streams media.
 *
 * Auth: either an API key + user id, or username/password (`/Users/AuthenticateByName`);
 * the resulting access token and user id are saved back into the config, as OpenList does.
 * Display names embed the item id (`Name (ID123).mkv`) so that duplicates stay unique.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  url: string;
  rootFolderId: string;
  apiKey: string;
  userId: string;
  username: string;
  password: string;
  linkMethod: "stream" | "download";
}

interface EmbyItem {
  Name?: string;
  Id?: string;
  Path?: string;
  SeriesName?: string;
  IndexNumber?: number;
  ParentIndexNumber?: number;
  IsFolder?: boolean;
  Size?: number;
  DateCreated?: string;
}

interface MediaSource {
  Id?: string;
  Container?: string;
  SupportsDirectStream?: boolean;
}

const UA =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";
const AUTH_HEADER = 'MediaBrowser Client="OpenList", Device="OpenList", DeviceId="openlist-emby", Version="1.0.0"';
const EPISODE_RE = /\bS\d{1,2}E\d{1,2}\b/i;
const EPISODE_RE_G = /\bS\d{1,2}E\d{1,2}\b/gi;

export default defineDriver<Config>({
  manifest: {
    name: "emby",
    displayName: "Emby",
    version: "1.0.0",
    sdk: 1,
    description: "Browse and stream an Emby media server library (read-only).",
    openlist: ["Emby"],
    capabilities: { range: true },
    defaultDownloadMode: "proxy",
    config: [
      { key: "url", label: "URL", type: "url", required: true, placeholder: "https://emby.example.com" },
      { key: "rootFolderId", label: "Root folder id", type: "string", default: "1" },
      {
        key: "apiKey",
        label: "API key",
        type: "password",
        help: "API key or access token. Requires User ID. Leave empty to log in with username/password (the token is then saved here).",
      },
      { key: "userId", label: "User ID", type: "string" },
      { key: "username", label: "Username", type: "string" },
      { key: "password", label: "Password", type: "password" },
      {
        key: "linkMethod",
        label: "Link method",
        type: "select",
        default: "stream",
        options: [
          { label: "stream", value: "stream" },
          { label: "download", value: "download" },
        ],
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const base = (c.url ?? "").trim().replace(/\/+$/, "");
    if (!base) throw new DriverError("INVALID_CONFIG", "url is required");
    const rootId = (c.rootFolderId ?? "").trim() || "1";

    const auth = () => ({ token: (c.apiKey ?? "").trim(), userId: (c.userId ?? "").trim() });

    async function login(): Promise<void> {
      const res = await ctx.fetch(`${base}/Users/AuthenticateByName`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-emby-authorization": AUTH_HEADER },
        body: JSON.stringify({ Username: c.username, Pw: c.password ?? "" }),
      });
      const text = await res.text();
      if (!res.ok) throw errorFromStatus(res.status === 400 ? 401 : res.status, `emby auth failed: ${text.trim().slice(0, 200)}`);
      let data: { AccessToken?: string; User?: { Id?: string } };
      try {
        data = JSON.parse(text);
      } catch {
        throw new DriverError("UPSTREAM", "emby auth: invalid response");
      }
      const token = (data.AccessToken ?? "").trim();
      const userId = (data.User?.Id ?? "").trim();
      if (!token || !userId) throw new DriverError("UPSTREAM", "emby auth response missing access token or user id");
      await ctx.saveConfig({ apiKey: token, userId });
    }

    const canLogin = () => !!(c.username ?? "").trim();

    /** GET a JSON endpoint with `api_key`; re-login once on 401 when credentials are configured. */
    async function get<T>(path: string, query: Record<string, string>): Promise<T> {
      for (let attempt = 0; ; attempt++) {
        const qs = new URLSearchParams({ ...query, api_key: auth().token });
        const res = await ctx.fetch(`${base}${path}?${qs}`, { headers: { accept: "application/json" } });
        const text = await res.text();
        if (res.status === 401 && attempt === 0 && canLogin()) {
          await login();
          continue;
        }
        if (!res.ok) throw errorFromStatus(res.status, `emby request failed: ${text.trim().slice(0, 200)}`);
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new DriverError("UPSTREAM", "emby: invalid JSON response");
        }
      }
    }

    const userPath = () => `/Users/${encodeURIComponent(auth().userId)}`;

    const driver: Driver = {
      async init() {
        const { token, userId } = auth();
        if (token) {
          if (!userId) throw new DriverError("INVALID_CONFIG", "user id is required when api key is set");
          return;
        }
        if (!canLogin()) throw new DriverError("INVALID_CONFIG", "please provide api key + user id or username (+ password)");
        await login();
      },

      async root() {
        return { id: rootId, name: "", size: 0, isDir: true };
      },

      async list(dir) {
        const parentId = (dir.id ?? "").trim() || rootId;
        const data = await get<{ Items?: EmbyItem[] }>(`${userPath()}/Items`, {
          ParentId: parentId,
          Recursive: "false",
          Fields: "Path,Size,DateCreated,SeriesName,IndexNumber,ParentIndexNumber",
        });
        return (data.Items ?? []).map(toObj);
      },

      async link(file) {
        if (file.isDir) throw new DriverError("NOT_FOUND", "not a file");
        const fileId = (file.id ?? "").trim();
        if (!fileId) throw new DriverError("NOT_FOUND", "invalid file id");
        const useDownload = c.linkMethod === "download";
        let sourceId = "";
        let container = "";
        if (!useDownload) {
          // Best effort, as in OpenList: fall back to a plain stream URL on any failure.
          const detail = await get<{ MediaSources?: MediaSource[] }>(`${userPath()}/Items/${encodeURIComponent(fileId)}`, {
            Fields: "MediaSources",
          }).catch(() => null);
          const sources = (detail?.MediaSources ?? []).filter((s) => (s.Id ?? "").trim());
          const pick = sources.find((s) => s.SupportsDirectStream) ?? sources[0];
          if (pick) {
            sourceId = pick.Id!.trim();
            container = (pick.Container ?? "").trim();
          }
        }
        const id = encodeURIComponent(fileId);
        const path = useDownload ? `/Items/${id}/Download` : `/Videos/${id}/${container ? "stream." + encodeURIComponent(container) : "stream"}`;
        const qs = new URLSearchParams({ api_key: auth().token });
        if (sourceId) qs.set("MediaSourceId", sourceId);
        if (!useDownload) qs.set("Static", "true");
        // The api_key is in the URL; returning headers keeps it server-side (always proxied).
        return { url: `${base}${path}?${qs}`, headers: { "user-agent": UA } };
      },
    };
    return driver;
  },
});

/** Go path.Ext: suffix from the final "." in the final "/"-separated element. */
function ext(p: string): string {
  for (let i = p.length - 1; i >= 0 && p[i] !== "/"; i--) if (p[i] === ".") return p.slice(i);
  return "";
}

/** Go strings.Trim(s, cutset). */
function trimSet(s: string, set: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && set.includes(s[a])) a++;
  while (b > a && set.includes(s[b - 1])) b--;
  return s.slice(a, b);
}

const pad2 = (n: number) => String(n).padStart(2, "0");

function displayName(it: EmbyItem, name: string, id: string): string {
  if (!name || !id) return name;
  if (it.IsFolder) return `${name} (ID${id})`;
  let e = ext((it.Path ?? "").trim());
  if (!e) e = ext(name);
  const baseName = (e && name.endsWith(e) ? name.slice(0, -e.length) : name).trim();
  let episode = "";
  const m = EPISODE_RE.exec(baseName);
  if (m) episode = m[0].toUpperCase();
  else if ((it.ParentIndexNumber ?? 0) > 0 && (it.IndexNumber ?? 0) > 0) episode = `S${pad2(it.ParentIndexNumber!)}E${pad2(it.IndexNumber!)}`;

  let title = baseName.trim();
  if (episode) {
    title = title.replace(EPISODE_RE_G, "").trim();
    title = trimSet(title, "-_:[]() ").trim();
  }
  let series = (it.SeriesName ?? "").trim();
  if (!series && episode) {
    const idx = title.indexOf(" - ");
    if (idx > 0) {
      series = title.slice(0, idx).trim();
      title = title.slice(idx + 3).trim();
    }
  }
  let core = title;
  if (series) core = !title || series.toLowerCase() === title.toLowerCase() ? series : `${series} ${title}`;
  if (!core) core = baseName;
  if (episode) core = `${core} - [${episode}]`;
  return e ? `${core} (ID${id})${e}` : `${core} (ID${id})`;
}

function toObj(it: EmbyItem): Obj {
  const name = (it.Name ?? "").trim();
  const id = (it.Id ?? "").trim();
  // cf-pan names cannot contain "/" (e.g. "AC/DC").
  const dn = displayName(it, name, id).replace(/\//g, "_");
  const isDir = !!it.IsFolder;
  const t = it.DateCreated ? Date.parse(it.DateCreated) : NaN;
  return {
    id,
    name: dn,
    size: isDir ? 0 : Number(it.Size) || 0,
    isDir,
    modified: Number.isNaN(t) ? Date.now() : t,
    mime: isDir ? undefined : mimeFromName(dn),
  };
}
