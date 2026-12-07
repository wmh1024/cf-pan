/**
 * HTML/JS scraping helpers ported from OpenList drivers/lanzou/help.go.
 * Lanzou share pages carry their request parameters in inline (sometimes obfuscated) JS;
 * these regex helpers extract them without evaluating any code.
 */
import { fromHex, toHex } from "@cf-pan/sdk";

const DAY = 86_400_000;
const timeSplitReg = /([0-9.]*)\s*([一-龥]+)/;

/** Parse lanzou's date strings ("2024-01-02", "3 天前", "昨天"…) to epoch ms; falls back to now. */
export function mustParseTime(str: string): number {
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const t = Date.parse(`${str}T00:00:00+08:00`);
    if (!Number.isNaN(t)) return t;
  }
  const now = Date.now();
  const m = timeSplitReg.exec(str);
  if (!m) return now;
  const i = parseInt(m[1], 10) || 0;
  switch (m[2]) {
    case "秒前":
      return now - i * 1000;
    case "分钟前":
      return now - i * 60_000;
    case "小时前":
      return now - i * 3_600_000;
    case "天前":
      return now - i * DAY;
    case "昨天":
      return now - DAY;
    case "前天":
      return now - 2 * DAY;
  }
  return now;
}

const sizeSplitReg = /([0-9.]+)\s*([bkm]+)/i;

/** "1.5 M" → bytes; 0 when unparsable. */
export function sizeStrToNumber(size: string | undefined): number {
  const m = sizeSplitReg.exec(size ?? "");
  if (!m) return 0;
  const s = parseFloat(m[1]) || 0;
  switch (m[2][0].toUpperCase()) {
    case "B":
      return Math.trunc(s);
    case "K":
      return Math.trunc(s * 1024);
    case "M":
      return Math.trunc(s * 1024 * 1024);
  }
  return 0;
}

/** Remove HTML comments and JS comments (keeps `://` in URLs). */
export function removeNotes(html: string): string {
  return html.replace(/<!--.*?-->|[^:]\/\/.*|\/\*.*?\*\//g, (b) => (b.slice(1, 3) === "//" ? b.slice(0, 1) : "\n"));
}

/** Strip every JS comment (naive: also eats `//` inside strings, like upstream). */
export function removeJSComment(data: string): string {
  let out = "";
  let inComment = false;
  let inLine = false;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    if (inLine && (v === "\n" || v === "\r")) {
      inLine = false;
      out += v;
      continue;
    }
    if (inComment && v === "*" && data[i + 1] === "/") {
      inComment = false;
      i++;
      continue;
    }
    if (inComment || inLine) continue;
    if (v === "/" && i + 1 < data.length) {
      const n = data[i + 1];
      if (n === "*") {
        inComment = true;
        i++;
        continue;
      }
      if (n === "/") {
        inLine = true;
        i++;
        continue;
      }
    }
    out += v;
  }
  return out;
}

const ACW_BOX = [6, 28, 34, 31, 33, 18, 30, 23, 9, 8, 19, 38, 17, 24, 0, 5, 32, 21, 10, 22, 25, 14, 15, 3, 16, 27, 13, 35, 2, 29, 11, 26, 4, 36, 1, 39, 37, 7, 20, 12];
const ACW_MASK = "3000176000856006061501533003690027800375";

/** Compute the `acw_sc__v2` anti-bot cookie from a challenge page (`arg1='…'`). */
export function calcAcwScV2(html: string): string {
  const m = /arg1='([0-9A-Z]+)'/.exec(html);
  if (!m) throw new Error("acw_sc__v2: arg1 not found");
  const arg1 = m[1];
  const box: string[] = new Array(arg1.length).fill("\0");
  ACW_BOX.forEach((j, i) => {
    if (j < box.length && i < arg1.length) box[j] = arg1[i];
  });
  const a = fromHex(box.join(""));
  const b = fromHex(ACW_MASK);
  const n = Math.min(a.length, b.length);
  const r = new Uint8Array(n);
  for (let i = 0; i < n; i++) r[i] = a[i] ^ b[i];
  return toHex(r);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Value of `var key = '…';` (last non-empty assignment wins). */
export function findJSVar(key: string, data: string): string {
  const re = new RegExp(`var\\s+${escapeRe(key)}\\s*=\\s*['"]?([^'"]*)['"]?\\s*;`, "g");
  const all = [...data.matchAll(re)];
  if (!all.length) return "";
  for (let i = all.length - 1; i >= 0; i--) if (all[i][1]) return all[i][1];
  return all[all.length - 1][1];
}

/** [start, end) of every `function … { … }` block. */
function findJSFunctionIndex(data: string): [number, number][] {
  const out: [number, number][] = [];
  for (const m of data.matchAll(/function[^{]+/gi)) {
    const start = m.index!;
    const from = start + m[0].length;
    let count = 0;
    for (let i = from; i < data.length; i++) {
      const v = data[i];
      if (v === " " && count === 0) continue;
      if (v === "{") count++;
      if (v === "}") count--;
      if (count === 0) {
        out.push([start, i + 1]);
        break;
      }
    }
  }
  return out;
}

/** Source of the JS function named `name`. */
export function getJSFunctionByName(html: string, name: string): string {
  const re = new RegExp(`function\\s+${escapeRe(name)}[()\\s]+{`);
  for (const [s, e] of findJSFunctionIndex(html)) {
    const body = html.slice(s, e);
    if (re.test(body)) return body;
  }
  throw new Error(`function ${name} not found`);
}

const isDigits = (s: string) => /^\d*$/.test(s);

/** Parse the first `data : { 'k':v, … }` object in a page; bare identifiers are resolved via `var` lookups. */
export function htmlJsonToMap(html: string): Record<string, string> {
  const m = /data[:\s]+({[^}]+})/.exec(html);
  if (!m) throw new Error("data object not found");
  const param: Record<string, string> = {};
  for (const kv of m[1].matchAll(/'(.+?)':('?([^' },]*)'?)/g)) {
    const [, k, raw, v] = kv;
    param[k] = !v || raw.includes("'") || isDigits(raw) ? v : findJSVar(v, html);
  }
  return param;
}

/** `var domain1 = '…/ajaxm.php?file=N…'` + wp_sign + ajaxdata from the new (2026-10) /fn? page. */
export function parseFnPage(page: string): { url: string; form: Record<string, string> } | null {
  const m = /var\s+domain[12]\s*=\s*'([^']*(?:ajaxfile|ajaxm)\.php\?file=(\d+)[^']*)'/.exec(page);
  if (!m) return null;
  const sign = /var\s+wp_sign\s*=\s*'([^']*)'/.exec(page);
  const ajaxdata = /var\s+ajaxdata\s*=\s*'([^']*)'/.exec(page);
  if (!sign || !ajaxdata) return null;
  return {
    url: m[1],
    form: { action: "downprocess", websignkey: ajaxdata[1], signs: ajaxdata[1], sign: sign[1], websign: "2", kd: "1", ves: "1" },
  };
}

/** Expiry encoded as `e=<unix>` in lanzou direct links (epoch ms), if present. */
export function expirationFromUrl(url: string): number | undefined {
  const m = /e=(\d+)/.exec(url);
  return m ? Number(m[1]) * 1000 : undefined;
}
