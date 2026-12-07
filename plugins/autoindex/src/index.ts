/**
 * AutoIndex driver: browse any HTML directory listing (nginx autoindex, Apache, Caddy, custom
 * pages…) using user-supplied XPath expressions, like OpenList's AutoIndex.
 *
 * Workers has no DOMParser, so the page is parsed by a small HTML5-ish tree builder (`html.ts`)
 * and queried with an XPath 1.0 engine (`xpath.ts`) that follows antchfx/xpath semantics.
 * Read-only. A file's URL is the directory URL plus the raw name XPath result, as upstream.
 */
import { DriverError, defineDriver, errorFromStatus, mimeFromName, type Driver, type Obj } from "@cf-pan/sdk";
import { parseHTML, stringValue } from "./html";
import { compile, evaluate, type XValue } from "./xpath";
import { parseGoTime } from "./gotime";

interface Config {
  url: string;
  itemXPath: string;
  nameXPath: string;
  modifiedXPath: string;
  sizeXPath: string;
  ignoreFileNames: string;
  modifiedTimeFormat: string;
}

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Apple macOS 26_1_0) AppleWebKit/537.36 (KHTML, like Gecko) Safari/537.36 Chrome/142.0.0.0 OpenList/425.6.30";

const UNITS: Record<string, number> = {
  "": 1, b: 1, byte: 1, bytes: 1,
  k: 2 ** 10, kb: 2 ** 10, kib: 2 ** 10,
  m: 2 ** 20, mb: 2 ** 20, mib: 2 ** 20,
  g: 2 ** 30, gb: 2 ** 30, gib: 2 ** 30,
  t: 2 ** 40, tb: 2 ** 40, tib: 2 ** 40,
  p: 2 ** 50, pb: 2 ** 50, pib: 2 ** 50,
};

class EmptyResult extends Error {}

/** `parseString` from OpenList: string results, or the first node's value. */
function parseString(v: XValue): string {
  if (typeof v === "string") {
    if (!v) throw new EmptyResult("empty result");
    return v;
  }
  if (!Array.isArray(v)) throw new Error("unsupported evaluating result");
  if (!v.length) throw new Error("no matched nodes");
  const s = stringValue(v[0]);
  if (!s) throw new EmptyResult("empty result");
  return s;
}

/** `parseSize` from OpenList. Returns `[size, exact]`. */
function parseSize(v: XValue): [number, boolean] {
  if (typeof v === "number") return [Math.trunc(v), false];
  let s: string;
  try {
    s = parseString(v);
  } catch (e) {
    if (e instanceof EmptyResult) return [0, false];
    throw e;
  }
  s = s.trim();
  if (s === "-") return [0, false];
  let i = s.length - 1;
  while (i >= 0 && !(s[i] >= "0" && s[i] <= "9")) i--;
  const nbs = i >= 0 ? s.slice(0, i + 1).trim() : "";
  const unit = (i >= 0 ? s.slice(i + 1) : s).trim().toLowerCase();
  let mul = UNITS[unit];
  let exact = mul === 1;
  if (mul === undefined) mul = 1;
  if (/^[+-]?\d+$/.test(nbs)) return [Number(nbs) * mul, exact];
  const f = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(nbs) ? Number(nbs) : NaN;
  if (Number.isNaN(f)) throw new Error(`failed to convert ${nbs} to number`);
  exact = false;
  return [Math.trunc(f * mul), exact];
}

export default defineDriver<Config>({
  manifest: {
    name: "autoindex",
    displayName: "AutoIndex",
    version: "1.0.0",
    sdk: 1,
    description: "Any HTML directory listing, parsed with configurable XPath expressions (read-only).",
    openlist: ["AutoIndex"],
    capabilities: { range: true },
    defaultDownloadMode: "redirect",
    config: [
      { key: "url", label: "URL", type: "string", required: true, placeholder: "https://mirror.example.com/pub/" },
      { key: "itemXPath", label: "Item XPath", type: "string", required: true, placeholder: "//pre/a", help: "Selects one node per directory entry." },
      { key: "nameXPath", label: "Name XPath", type: "string", required: true, placeholder: "@href", help: "Evaluated on each item. A trailing `/` marks a directory; the raw value is appended to the directory URL." },
      { key: "modifiedXPath", label: "Modified XPath", type: "string", help: "Evaluated on each item, e.g. `normalize-space(substring-before(following-sibling::text()[1], '  '))`." },
      { key: "sizeXPath", label: "Size XPath", type: "string", help: "Evaluated on each item. Units like `1.5M`, `20 KiB` are understood." },
      { key: "ignoreFileNames", label: "Ignore file names", type: "text", default: ".\n..\nParent Directory\nUp", help: "One name per line." },
      { key: "modifiedTimeFormat", label: "Modified time format", type: "string", default: "02-Jan-2006 15:04", help: "Must be based on the time point Mon Jan 2 15:04:05 -0700 MST 2006" },
    ],
  },

  create(ctx) {
    const c = ctx.config;
    const comp = (expr: string, what: string) => {
      try {
        return compile(expr);
      } catch (e) {
        throw new DriverError("INVALID_CONFIG", `failed to compile ${what} XPath: ${(e as Error).message}`);
      }
    };
    if (!c.url) throw new DriverError("INVALID_CONFIG", "url is required");
    const itemX = comp(c.itemXPath ?? "", "Item");
    const nameX = comp(c.nameXPath ?? "", "Name");
    const modX = c.modifiedXPath ? comp(c.modifiedXPath, "Modified") : undefined;
    const sizeX = c.sizeXPath ? comp(c.sizeXPath, "Size") : undefined;
    const ignores = new Set((c.ignoreFileNames ?? "").split("\n").map((s) => s.trim()).filter(Boolean));
    const format = c.modifiedTimeFormat || "02-Jan-2006 15:04";

    const normalizedUrl = () => {
      let u = c.url.trim();
      if (!u.endsWith("/")) u += "/";
      if (!u.includes("://")) u = "https://" + u;
      return u;
    };
    /** Directory/file URL: base URL + the raw names of the path segments. */
    const urlOf = (path: string, isDir: boolean) => {
      const rel = path.replace(/^\/+/, "");
      return normalizedUrl() + rel + (isDir && rel ? "/" : "");
    };

    const driver: Driver = {
      async init() {
        const u = normalizedUrl();
        if (u !== c.url) await ctx.saveConfig({ url: u });
      },

      async list(dir) {
        const url = urlOf(dir.path ?? "/", true);
        const res = await ctx.fetch(url, { headers: { "user-agent": USER_AGENT } });
        if (!res.ok) {
          await res.body?.cancel();
          throw errorFromStatus(res.status, `failed to get url [${url}]`);
        }
        const doc = parseHTML(await res.text());
        const items = evaluate(itemX, doc);
        if (!Array.isArray(items)) throw new DriverError("INVALID_CONFIG", "Item XPath must select nodes");
        const out: Obj[] = [];
        const seen = new Set<string>();
        for (const item of items) {
          let nameFull: string;
          try {
            nameFull = parseString(evaluate(nameX, item)).trim();
          } catch {
            continue; // skip invalid name evaluating result
          }
          const isDir = nameFull.endsWith("/");
          const name = isDir ? nameFull.slice(0, -1) : nameFull;
          if (ignores.has(name)) continue;
          // Names must be single path segments to be addressable in cf-pan.
          if (!name || name.includes("/") || name === "." || name === ".." || seen.has(name)) continue;
          seen.add(name);
          let size = 0;
          let modified: number | undefined;
          if (sizeX) {
            try {
              size = parseSize(evaluate(sizeX, item))[0];
            } catch {
              size = 0;
            }
          }
          if (modX) {
            try {
              modified = parseGoTime(parseString(evaluate(modX, item)).trim(), format);
            } catch {
              modified = undefined;
            }
          }
          out.push({ name, isDir, size: isDir ? 0 : size, modified, mime: isDir ? undefined : mimeFromName(name) });
        }
        return out;
      },

      async link(file) {
        return { url: urlOf(file.path ?? "/", false) };
      },
    };
    return driver;
  },
});
