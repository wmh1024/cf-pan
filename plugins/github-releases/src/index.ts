/**
 * GitHub Releases driver (read-only).
 *
 * `repoStructure` maps virtual paths to repositories, one per line: `[path:]owner/repo`.
 * In "latest" mode a mount point lists the assets of the latest release; in "all versions"
 * mode it lists one directory per tag, each containing that release's assets.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, normalizePath, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  rootPath: string;
  repoStructure: string;
  showReadme: boolean;
  token: string;
  showSourceCode: boolean;
  showAllVersion: boolean;
  perPage: number;
  maxPage: number;
  ghProxy: string;
}

interface Asset {
  name: string;
  size: number;
  created_at: string;
  updated_at: string;
  browser_download_url: string;
}

interface Release {
  html_url: string;
  tag_name: string;
  created_at: string;
  published_at: string;
  assets: Asset[] | null;
  tarball_url: string;
  zipball_url: string;
}

interface FileInfo {
  name: string;
  size: number;
  download_url: string;
  type: string;
}

interface MountPoint {
  point: string;
  repo: string;
}

interface File {
  name: string;
  size: number;
  isDir: boolean;
  createAt: string;
  url: string;
}

function parseRepos(text: string): MountPoint[] {
  const points: MountPoint[] = [];
  for (let line of text.split("\n")) {
    line = line.trim();
    if (!line) continue;
    const parts = line.split(":");
    if (parts.length === 1) points.push({ point: "/", repo: parts[0] });
    else if (parts.length === 2) points.push({ point: "/" + parts[0].replace(/^\/+|\/+$/g, ""), repo: parts[1] });
    else throw new DriverError("INVALID_CONFIG", `invalid format: ${line}`);
  }
  return points;
}

/** First path segment of `whole` below `base`, or "" if `whole` is not under `base`. */
function nextDir(whole: string, base: string): string {
  const b = base.replace(/\/+$/, "") + "/";
  if (!whole.startsWith(b)) return "";
  const rest = whole.slice(b.length).replace(/^\/+/, "");
  return rest ? rest.split("/")[0] : "";
}

const releaseSize = (r: Release) => (r.assets ?? []).reduce((n, a) => n + a.size, 0);

const assetFiles = (r: Release): File[] =>
  (r.assets ?? []).map((a) => ({ name: a.name, size: a.size, isDir: false, createAt: a.created_at, url: a.browser_download_url }));

const sourceCodeFiles = (r: Release): File[] => [
  { name: "Source code (zip)", size: 1, isDir: false, createAt: r.created_at, url: r.zipball_url },
  { name: "Source code (tar.gz)", size: 1, isDir: false, createAt: r.created_at, url: r.tarball_url },
];

const otherFiles = (infos: FileInfo[]): File[] =>
  infos
    .filter((f) => f.type !== "dir" && (f.name.toLowerCase() === "readme.md" || f.name.startsWith("LICENSE")))
    .map((f) => ({ name: f.name, size: f.size, isDir: false, createAt: "1970-01-01T00:00:00Z", url: f.download_url }));

export default defineDriver<Config>({
  manifest: {
    name: "github-releases",
    displayName: "GitHub Releases",
    version: "1.0.0",
    sdk: 1,
    description: "Browse release assets of one or more GitHub repositories.",
    openlist: ["GitHub Releases"],
    capabilities: { range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "rootPath", label: "Root path", type: "string", default: "/" },
      {
        key: "repoStructure",
        label: "Repo structure",
        type: "text",
        required: true,
        default: "OpenListTeam/OpenList",
        help: "One per line: `[path:]org/repo`, e.g. `/openlist:OpenListTeam/OpenList`.",
      },
      { key: "showReadme", label: "Show README / LICENSE", type: "boolean", default: true },
      { key: "token", label: "GitHub token", type: "password", help: "Optional. For private repositories or a higher rate limit." },
      { key: "showSourceCode", label: "Show source code (zip/tar.gz)", type: "boolean", default: false },
      { key: "showAllVersion", label: "Show all versions", type: "boolean", default: false },
      { key: "perPage", label: "Releases per page", type: "number", default: 30, help: "Max 100; only used when showing all versions." },
      { key: "maxPage", label: "Max pages", type: "number", default: 0, help: "0 = unlimited; only used when showing all versions." },
      {
        key: "ghProxy",
        label: "GitHub proxy",
        type: "string",
        default: "",
        help: "e.g. `https://ghproxy.net/https://github.com` or `https://gh-proxy.com/https://github.com`.",
      },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const points = parseRepos(c.repoStructure ?? "");
    const rootPath = normalizePath(c.rootPath || "/");

    async function get<T>(url: string): Promise<T> {
      const headers: Record<string, string> = {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "cf-pan",
      };
      if (c.token) headers.authorization = `Bearer ${c.token}`;
      const res = await ctx.fetch(url, { headers });
      if (res.status !== 200) throw errorFromStatus(res.status, `github api error: status ${res.status}`);
      return (await res.json()) as T;
    }

    const latestRelease = (repo: string) => get<Release>(`https://api.github.com/repos/${repo}/releases/latest`);
    const repoFiles = (repo: string) => get<FileInfo[]>(`https://api.github.com/repos/${repo}/contents`);

    async function allReleases(repo: string): Promise<Release[]> {
      let perPage = Number(c.perPage) || 30;
      if (perPage < 1) perPage = 30;
      else if (perPage > 100) perPage = 100;
      const maxPage = Math.max(0, Number(c.maxPage) || 0);
      const out: Release[] = [];
      for (let page = 1; ; page++) {
        const releases = await get<Release[]>(`https://api.github.com/repos/${repo}/releases?per_page=${perPage}&page=${page}`);
        if (!releases.length) break;
        out.push(...releases);
        if (maxPage > 0 && page >= maxPage) break;
        if (releases.length < perPage) break;
      }
      return out;
    }

    async function readme(point: MountPoint): Promise<File[]> {
      try {
        return otherFiles(await repoFiles(point.repo));
      } catch (e) {
        ctx.log.warn(`failed to get other files for ${point.repo}: ${(e as Error).message}`);
        return [];
      }
    }

    /** Add (or grow) an aggregated parent directory entry. */
    function addDir(files: File[], name: string, size: number, createAt: string) {
      const same = files.find((f) => f.name === name);
      if (same) same.size += size;
      else files.push({ name, size, isDir: true, createAt, url: "" });
    }

    const toObj = (f: File): Obj => {
      const t = Date.parse(f.createAt) || undefined;
      return {
        name: f.name,
        size: f.size,
        isDir: f.isDir,
        modified: t,
        created: t,
        mime: f.isDir ? undefined : mimeFromName(f.name),
        extra: f.url ? { url: f.url } : undefined,
      };
    };

    const driver: Driver = {
      async list(dir) {
        const path = "/" + normalizePath(rootPath + "/" + (dir.path ?? "/")).replace(/^\/+|\/+$/g, "");
        const files: File[] = [];
        for (const point of points) {
          if (!c.showAllVersion) {
            let release: Release;
            try {
              release = await latestRelease(point.repo);
            } catch (e) {
              ctx.log.warn(`failed to request release for ${point.repo}: ${(e as Error).message}`);
              continue;
            }
            if (point.point === path) {
              files.push(...assetFiles(release));
              if (c.showReadme) files.push(...(await readme(point)));
              if (c.showSourceCode) files.push(...sourceCodeFiles(release));
            } else if (point.point.startsWith(path)) {
              const next = nextDir(point.point, path);
              if (next) addDir(files, next, releaseSize(release), release.created_at);
            }
          } else {
            let releases: Release[];
            try {
              releases = await allReleases(point.repo);
            } catch (e) {
              ctx.log.warn(`failed to request releases for ${point.repo}: ${(e as Error).message}`);
              continue;
            }
            if (!releases.length) {
              if (point.point === path && c.showReadme) files.push(...(await readme(point)));
              continue;
            }
            if (point.point === path) {
              for (const r of releases) files.push({ name: r.tag_name, size: releaseSize(r), isDir: true, createAt: r.created_at, url: "" });
              if (c.showReadme) files.push(...(await readme(point)));
            } else if (point.point.startsWith(path)) {
              const next = nextDir(point.point, path);
              if (next) addDir(files, next, releases.reduce((n, r) => n + releaseSize(r), 0), releases[0].created_at);
            } else if (path.startsWith(point.point)) {
              const tag = nextDir(path, point.point);
              if (!tag) continue;
              const r = releases.find((x) => x.tag_name === tag);
              if (r) {
                files.push(...assetFiles(r));
                if (c.showSourceCode) files.push(...sourceCodeFiles(r));
              }
            }
          }
        }
        return files.map(toObj);
      },

      async link(file) {
        let url = file.extra?.url as string | undefined;
        if (!url) throw new DriverError("NOT_FOUND", "no download url for this item");
        const proxy = (c.ghProxy ?? "").trim();
        if (proxy) url = url.replace("https://github.com", proxy);
        return { url };
      },
    };
    return driver;
  },
});
