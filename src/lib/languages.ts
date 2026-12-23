// The interface languages: each one's own name (what the pickers show, so a
// user lost in a language they cannot read still finds theirs) and the
// locale dates, numbers and sorting follow. Plain data, without i18next:
// pickers and formatters use it as they are. Rust has the same list in
// src-tauri/src/i18n.rs.

import type { Language } from "./ipc";

export interface LanguageInfo {
  code: Language;
  /** The language's name in itself. */
  name: string;
  /** Its English name, for searching (the command palette). */
  english: string;
  /** BCP 47 locale for Intl: the variety the translation is written in. */
  locale: string;
}

/** Vietnamese first (the primary language), then English, then by code. */
export const LANGUAGES: readonly LanguageInfo[] = [
  { code: "vi", english: "Vietnamese", name: "Tiếng Việt", locale: "vi-VN" },
  // en-GB: day-month-year and a 24-hour clock, as the app has always shown.
  { code: "en", english: "English", name: "English", locale: "en-GB" },
  { code: "de", english: "German", name: "Deutsch", locale: "de-DE" },
  { code: "es", english: "Spanish", name: "Español", locale: "es-ES" },
  { code: "fr", english: "French", name: "Français", locale: "fr-FR" },
  { code: "ja", english: "Japanese", name: "日本語", locale: "ja-JP" },
  { code: "ko", english: "Korean", name: "한국어", locale: "ko-KR" },
  { code: "pt", english: "Portuguese", name: "Português (Brasil)", locale: "pt-BR" },
  { code: "ru", english: "Russian", name: "Русский", locale: "ru-RU" },
  { code: "tr", english: "Turkish", name: "Türkçe", locale: "tr-TR" },
  { code: "zh", english: "Chinese", name: "简体中文", locale: "zh-CN" },
];

export const DEFAULT_LANGUAGE: Language = "vi";

export function isLanguage(v: unknown): v is Language {
  return typeof v === "string" && LANGUAGES.some((l) => l.code === v);
}

/** The Intl locale for a language code ("de" -> "de-DE"); unknown codes pass through. */
export function localeOf(lang: string): string {
  return LANGUAGES.find((l) => l.code === lang)?.locale ?? (lang || "vi-VN");
}
