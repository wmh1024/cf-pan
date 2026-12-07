import { locale } from "@/lib/i18n";

export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "-";
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${i === 0 ? n : n.toFixed(n < 10 ? 2 : 1)} ${units[i]}`;
}

const dateFmts = new Map<string, Intl.DateTimeFormat>();

export function formatDate(ms?: number | null): string {
  if (!ms) return "-";
  const loc = locale();
  let fmt = dateFmts.get(loc);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(loc, { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
    dateFmts.set(loc, fmt);
  }
  return fmt.format(new Date(ms));
}

export function joinPath(dir: string, name: string): string {
  return (dir === "/" ? "" : dir) + "/" + name;
}

export function parentPath(p: string): string {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

/** "/a/b" → [{ name: "a", path: "/a" }, { name: "b", path: "/a/b" }] */
export function pathSegments(p: string): { name: string; path: string }[] {
  const segs = p.split("/").filter(Boolean);
  return segs.map((name, i) => ({ name, path: "/" + segs.slice(0, i + 1).join("/") }));
}

/** User path → URL path segment for the /files route (each segment encoded). */
export function encodePath(p: string): string {
  return p.split("/").map(encodeURIComponent).join("/");
}

export type FileKind = "folder" | "image" | "video" | "audio" | "text" | "pdf" | "archive" | "code" | "other";

const EXT_KIND: Record<string, FileKind> = {};
const register = (kind: FileKind, exts: string) => exts.split(" ").forEach((e) => (EXT_KIND[e] = kind));
register("image", "png jpg jpeg gif webp svg bmp ico avif");
register("video", "mp4 webm mkv mov m4v ogv");
register("audio", "mp3 flac wav ogg m4a aac opus");
register("text", "txt md markdown log csv ini conf toml yaml yml");
register("code", "js mjs ts tsx jsx json html htm css xml sh py go rs java c cpp h rb php sql");
register("pdf", "pdf");
register("archive", "zip gz tar 7z rar xz bz2 zst");

export function fileKind(item: { name: string; isDir: boolean; mime?: string }): FileKind {
  if (item.isDir) return "folder";
  const ext = item.name.slice(item.name.lastIndexOf(".") + 1).toLowerCase();
  const byExt = EXT_KIND[ext];
  if (byExt) return byExt;
  const m = item.mime ?? "";
  if (m.startsWith("image/")) return "image";
  if (m.startsWith("video/")) return "video";
  if (m.startsWith("audio/")) return "audio";
  if (m.startsWith("text/")) return "text";
  if (m === "application/pdf") return "pdf";
  return "other";
}

/** Kinds the preview dialog can render. */
export const PREVIEWABLE: ReadonlySet<FileKind> = new Set(["image", "video", "audio", "text", "code", "pdf"]);

/** Append a query flag to a (possibly already parameterised) URL. */
export function withQuery(url: string, key: string, value: string): string {
  return url + (url.includes("?") ? "&" : "?") + `${key}=${encodeURIComponent(value)}`;
}

export function absoluteUrl(url: string): string {
  return new URL(url, window.location.origin).toString();
}
