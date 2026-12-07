/**
 * i18n check for apps/web:
 *  1. every literal t("…") key has an English translation in src/locales/en;
 *  2. no Chinese text is left outside t() calls (comments are ignored).
 * Exits non-zero on problems. Run: pnpm check:i18n
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { en } from "../apps/web/src/locales/en.ts";

const root = join(import.meta.dirname, "../apps/web/src");
const CJK = /[㐀-鿿＀-￯　-〿]/;

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "locales" && name !== "ui") yield* files(p);
    } else if (/\.(tsx?|mts)$/.test(name)) yield p;
  }
}

const unescape = (s: string) => s.replace(/\\(["'`\\])/g, "$1").replace(/\\n/g, "\n");
let problems = 0;
const used = new Set<string>();

for (const file of files(root)) {
  const rel = relative(root, file);
  if (rel === "lib/i18n.ts") continue;
  const src = readFileSync(file, "utf8");
  // 1. keys
  for (const m of src.matchAll(/\bt\(\s*(["'`])((?:\\.|(?!\1).)*)\1/gs)) {
    const key = unescape(m[2]);
    if (m[1] === "`" && key.includes("${")) {
      console.log(`${rel}: t() key must be a plain string, use {placeholders}: ${key}`);
      problems++;
      continue;
    }
    used.add(key);
    if (!(key in en)) {
      console.log(`${rel}: missing English for ${JSON.stringify(key)}`);
      problems++;
    }
  }
  // 2. stray Chinese: strip comments and t("…") calls, then look for CJK
  const stripped = src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1")
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, "")
    .replace(/\bt\(\s*(["'`])(?:\\.|(?!\1).)*\1/gs, "t(");
  stripped.split("\n").forEach((line, i) => {
    if (CJK.test(line)) {
      console.log(`${rel}:${i + 1}: untranslated text: ${line.trim().slice(0, 100)}`);
      problems++;
    }
  });
}

const unused = Object.keys(en).filter((k) => !used.has(k));
if (unused.length) console.log(`note: ${unused.length} English entries are not used by any literal t() call:\n  ${unused.join("\n  ")}`);
console.log(problems ? `${problems} problem(s)` : `i18n OK: ${used.size} keys`);
process.exit(problems ? 1 : 0);
