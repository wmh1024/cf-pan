/**
 * Minimal i18n. The Chinese source string is the message key (gettext style):
 *
 *   t("文件")                          → "Files" in English
 *   t("已删除 {count} 项", { count })   → "Deleted 3 items"
 *
 * Chinese is the source language; a key without an English entry falls back to Chinese.
 * Run `pnpm check:i18n` to find untranslated keys. Switching language remounts the app
 * (see LangRoot), so `t()` may be called anywhere during render; never at module top level.
 */
import { useSyncExternalStore } from "react";
import { en } from "@/locales/en";

export type Lang = "zh" | "en";
export const LANGS: { value: Lang; label: string }[] = [
  { value: "zh", label: "简体中文" },
  { value: "en", label: "English" },
];

const KEY = "cf-pan-lang";

function detect(): Lang {
  const saved = localStorage.getItem(KEY);
  if (saved === "zh" || saved === "en") return saved;
  return (navigator.languages?.[0] ?? navigator.language ?? "").toLowerCase().startsWith("zh") ? "zh" : "en";
}

let current: Lang = detect();
const listeners = new Set<() => void>();

function applyDocumentLang() {
  document.documentElement.lang = current === "zh" ? "zh-CN" : "en";
}
applyDocumentLang();

export const getLang = () => current;
/** BCP 47 locale for Intl formatting. */
export const locale = () => (current === "zh" ? "zh-CN" : "en-US");

export function setLang(lang: Lang) {
  if (lang === current) return;
  current = lang;
  localStorage.setItem(KEY, lang);
  applyDocumentLang();
  listeners.forEach((f) => f());
}

export function useLang(): Lang {
  return useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    getLang,
  );
}

export function t(zh: string, vars?: Record<string, string | number>): string {
  let s = current === "en" ? (en[zh] ?? zh) : zh;
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
  return s;
}
