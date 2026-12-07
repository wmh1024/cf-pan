/**
 * Read-only driver for web servers with directory listing enabled
 * (nginx `autoindex on`, Apache `Options +Indexes`, `python -m http.server`, …).
 * The same file works as a bundled plugin: import it in apps/server/src/plugins.ts.
 */
import { DriverError, defineDriver, encodePath, errorFromStatus, type Obj } from "@cf-pan/sdk";

interface Config {
  url: string;
}

const SKIP = new Set(["../", "./", "/", "?C=N;O=D", "?C=M;O=A", "?C=S;O=A", "?C=D;O=A"]);

export default defineDriver<Config>({
  manifest: {
    name: "http-index",
    displayName: "HTTP Directory Index",
    version: "1.0.0",
    sdk: 1,
    description: "Browse a web server's auto-generated directory listing (read-only).",
    capabilities: { range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "url", label: "Index URL", type: "url", required: true, placeholder: "https://mirror.example.com/pub/" },
    ],
  },

  create(ctx) {
    let base: URL;
    try {
      base = new URL(ctx.config.url.endsWith("/") ? ctx.config.url : ctx.config.url + "/");
    } catch {
      throw new DriverError("INVALID_CONFIG", "Index URL is not a valid URL");
    }
    const urlOf = (path: string, dir: boolean) => new URL("." + encodePath(path) + (dir && path !== "/" ? "/" : ""), base).toString();

    return {
      async list(dir) {
        const res = await ctx.fetch(urlOf(dir.path!, true));
        if (!res.ok) throw errorFromStatus(res.status, `listing ${dir.path} failed`);
        const html = await res.text();
        const out = new Map<string, Obj>();
        for (const m of html.matchAll(/<a\s[^>]*href="([^"?#]+)"[^>]*>/gi)) {
          const href = m[1];
          if (SKIP.has(href) || href.startsWith("/") || /^[a-z]+:/i.test(href)) continue;
          const isDir = href.endsWith("/");
          let name: string;
          try {
            name = decodeURIComponent(isDir ? href.slice(0, -1) : href);
          } catch {
            continue;
          }
          if (!name || name.includes("/")) continue;
          out.set(name, { name, isDir, size: 0 });
        }
        return [...out.values()];
      },

      async link(file) {
        return { url: urlOf(file.path!, false) };
      },
    };
  },
});
