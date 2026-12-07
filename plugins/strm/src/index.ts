/**
 * Strm: expose media files of other cf-pan paths as `.strm` files whose content is the
 * file's download URL (port of OpenList's Strm driver), for media servers such as
 * Emby/Jellyfin/Kodi. Subtitle-like files ("download types") are passed through as-is.
 */
import { DriverError, basename, defineDriver, dirname, encodePath, joinPath, normalizePath, type Driver, type Obj } from "@cf-pan/sdk";

interface Config {
  paths: string;
  siteUrl: string;
  pathPrefix: string;
  downloadFileTypes: string;
  filterFileTypes: string;
  minFileSize: number;
  encodePath: boolean;
  withoutUrl: boolean;
}

const DEFAULT_MEDIA = "mp4,mkv,flv,avi,wmv,ts,rmvb,webm,mp3,flac,aac,wav,ogg,m4a,wma,alac";
const DEFAULT_DOWNLOAD = "ass,srt,vtt,sub,strm";

const parseTypes = (s: string, fallback: string) =>
  new Set((s || fallback).split(",").map((x) => x.trim().toLowerCase()).filter(Boolean));

/** Go's path.Ext without the dot. */
function sourceExt(name: string): string {
  const i = name.lastIndexOf(".");
  return i >= 0 ? name.slice(i + 1) : "";
}

/** OpenList's `getPair`: `name:path` unless the part before ":" contains "/". */
function getPair(line: string): [string, string] {
  const i = line.indexOf(":");
  if (i >= 0 && !line.slice(0, i).includes("/")) return [line.slice(0, i), line.slice(i + 1)];
  return [basename(line), line];
}

const enc = new TextEncoder();

export default defineDriver<Config>({
  manifest: {
    name: "strm",
    displayName: "Strm",
    version: "1.0.0",
    sdk: 1,
    description: "Virtual .strm files pointing at media on other cf-pan paths, for Emby/Jellyfin/Kodi.",
    openlist: ["Strm"],
    capabilities: { range: true },
    defaultDownloadMode: "proxy",
    config: [
      {
        key: "paths",
        label: "Paths",
        type: "text",
        required: true,
        placeholder: "/onedrive/movies\ntv:/r2/tv",
        help: "One absolute cf-pan path per line, optionally as `name:path`. With a single name its folders become the mount root.",
      },
      {
        key: "siteUrl",
        label: "Site URL",
        type: "url",
        required: true,
        placeholder: "https://pan.example.com",
        help:
          "The prefix URL of the strm file: cf-pan's public base URL. Each .strm contains `<Site URL><Path prefix>/<encoded path>` **without a signature**: " +
          "a plugin cannot create cf-pan's signed `?sign=` links (the signing key is private to the host), so players can only open these URLs if guest access is enabled " +
          "and the guest base path covers the paths above. That makes those files downloadable by anyone who knows a URL; the alternative is per-file signed links " +
          "copied from cf-pan's UI, which this driver cannot generate.",
      },
      { key: "pathPrefix", label: "Path prefix", type: "string", default: "/d", help: "Path prefix" },
      { key: "downloadFileTypes", label: "Download file types", type: "string", default: DEFAULT_DOWNLOAD, help: "Files need to download with strm (usally subtitles)" },
      { key: "filterFileTypes", label: "Filter file types", type: "string", default: DEFAULT_MEDIA, help: "Supports suffix name of strm file" },
      { key: "minFileSize", label: "Min file size", type: "number", default: 0, help: "Filter out files smaller than this size (unit: MB, 0 to disable)" },
      { key: "encodePath", label: "Encode path", type: "boolean", default: true, help: "encode the path in the strm file" },
      { key: "withoutUrl", label: "Without URL", type: "boolean", default: false, help: "strm file content without URL prefix" },
    ],
  },

  create(ctx) {
    const fs = ctx.fs;
    if (!fs) throw new DriverError("INVALID_CONFIG", "strm needs access to other mounts and cannot run as a remote plugin");
    const cfg = ctx.config;
    const own = normalizePath(ctx.mount.path);

    const pathMap = new Map<string, string[]>();
    for (const raw of (cfg.paths ?? "").split("\n")) {
      const line = raw.trim();
      if (!line) continue;
      const [k, v] = getPair(line);
      const p = normalizePath(v.trim());
      if (own === "/" || p === own || p.startsWith(own + "/")) throw new DriverError("INVALID_CONFIG", `path ${p} is inside this mount`);
      pathMap.set(k, [...(pathMap.get(k) ?? []), p]);
    }
    if (!pathMap.size) throw new DriverError("INVALID_CONFIG", "paths is required");
    if (!cfg.withoutUrl && !/^https?:\/\//i.test(cfg.siteUrl ?? "")) throw new DriverError("INVALID_CONFIG", "site URL must start with http:// or https://");
    const autoFlatten = pathMap.size === 1;
    const oneKey = [...pathMap.keys()][0];
    const media = parseTypes(cfg.filterFileTypes, DEFAULT_MEDIA);
    const downloads = parseTypes(cfg.downloadFileTypes, DEFAULT_DOWNLOAD);
    const minSize = (Number(cfg.minFileSize) || 0) * 1024 * 1024;
    const siteUrl = (cfg.siteUrl ?? "").replace(/\/+$/, "");

    function rootAndSub(path: string): [string, string] {
      const p = normalizePath(path);
      if (autoFlatten) return [oneKey, p];
      const rest = p.slice(1);
      const i = rest.indexOf("/");
      return i < 0 ? [rest, "/"] : [rest.slice(0, i), rest.slice(i)];
    }

    /** The .strm content for a source file (absolute cf-pan path). */
    function strmContent(path: string): string {
      let final = cfg.encodePath ? encodePath(path) : path;
      if (cfg.pathPrefix) final = joinPath(cfg.pathPrefix, final);
      if (!final.startsWith("/")) final = "/" + final;
      return cfg.withoutUrl ? final : siteUrl + final;
    }

    /** OpenList's convert2strmObjs for one entry; null = hidden. */
    function convert(reqDir: string, o: Obj): Obj | null {
      if (o.isDir) return { name: o.name, size: 0, isDir: true, modified: o.modified, thumb: o.thumb };
      const src = joinPath(reqDir, o.name);
      const ext = sourceExt(o.name);
      const lower = ext.toLowerCase();
      if (downloads.has(lower)) {
        return { name: o.name, size: o.size, isDir: false, modified: o.modified, thumb: o.thumb, extra: { src } };
      }
      if (!media.has(lower) || (minSize > 0 && o.size < minSize)) return null;
      return {
        name: o.name.slice(0, o.name.length - ext.length) + "strm",
        size: enc.encode(strmContent(src)).length,
        isDir: false,
        modified: o.modified,
        thumb: o.thumb,
        extra: { src, strm: true },
      };
    }

    async function listDir(path: string): Promise<Obj[]> {
      const [root, sub] = rootAndSub(path);
      const dsts = pathMap.get(root);
      if (!dsts) throw new DriverError("NOT_FOUND", `${path} not found`);
      const seen = new Map<string, Obj>();
      let firstErr: unknown;
      let ok = false;
      for (const dst of dsts) {
        const reqDir = joinPath(dst, sub);
        let items: Obj[];
        try {
          items = await fs!.list(reqDir);
        } catch (e) {
          firstErr ??= e;
          continue;
        }
        ok = true;
        for (const o of items) {
          const c = convert(reqDir, o);
          if (c && !seen.has(c.name)) seen.set(c.name, c);
        }
      }
      if (!ok) throw firstErr;
      return [...seen.values()];
    }

    const driver: Driver = {
      async get(path) {
        const p = normalizePath(path);
        if (!autoFlatten && p.split("/").filter(Boolean).length === 1) {
          return pathMap.has(p.slice(1)) ? { name: p.slice(1), size: 0, isDir: true } : null;
        }
        const [root, sub] = rootAndSub(p);
        const dsts = pathMap.get(root);
        if (!dsts) return null;
        const name = basename(p);
        // Folders and pass-through files exist under the same name on a backend.
        for (const dst of dsts) {
          try {
            const o = await fs.stat(joinPath(dst, sub));
            const c = convert(joinPath(dst, dirname(sub)), { ...o, name });
            if (c && c.name === name) return c;
          } catch (e) {
            if (DriverError.from(e).code !== "NOT_FOUND") throw e;
          }
        }
        // A .strm generated from a media file: look it up in the parent listing.
        if (name.toLowerCase().endsWith(".strm")) {
          try {
            return (await listDir(dirname(p))).find((o) => o.name === name) ?? null;
          } catch (e) {
            if (DriverError.from(e).code === "NOT_FOUND") return null;
            throw e;
          }
        }
        return null;
      },

      async list(dir) {
        const path = normalizePath(dir.path ?? "/");
        if (path === "/" && !autoFlatten) return [...pathMap.keys()].map((name) => ({ name, size: 0, isDir: true }));
        return listDir(path);
      },

      async link(file, args) {
        let obj: Obj | null = file;
        if (typeof obj.extra?.src !== "string") obj = await driver.get!(file.path ?? "/");
        if (!obj || typeof obj.extra?.src !== "string") throw new DriverError("NOT_FOUND", `${file.path} not found`);
        const src = obj.extra.src;
        if (!obj.extra.strm) return fs.link(src, args);
        const bytes = enc.encode(strmContent(src));
        const total = bytes.length;
        const offset = Math.min(args.range?.offset ?? 0, total);
        const length = Math.min(args.range?.length ?? total - offset, total - offset);
        return {
          body: new Response(bytes.slice(offset, offset + length)).body!,
          size: total,
          contentType: "text/plain; charset=utf-8",
          range: args.range ? { offset, length, total } : undefined,
        };
      },
    };
    return driver;
  },
});
