import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import en from "@/locales/en.json";
import vi from "@/locales/vi.json";
import { api, type Language } from "./ipc";
import { DEFAULT_LANGUAGE, isLanguage, LANGUAGES, localeOf } from "./languages";

type Texts = Record<string, unknown>;

// Vietnamese (the default) and English (every language's fallback) ship in
// the main bundle. The others are chunks of their own, fetched the first time
// they are chosen. A glob rather than nine imports: a build without one of
// the files still builds, and that language reads as English.
const lazy = import.meta.glob<Texts>(["../locales/*.json", "!../locales/vi.json", "!../locales/en.json"], { import: "default" });

// The page's language: screen readers, hyphenation, and which glyphs CJK
// text gets (Japanese and Chinese share code points but not shapes).
// Before init, which announces the first one.
i18n.on("languageChanged", (lng) => {
  document.documentElement.lang = localeOf(lng);
});

void i18n.use(initReactI18next).init({
  resources: { vi: { translation: vi }, en: { translation: en } },
  lng: DEFAULT_LANGUAGE,
  supportedLngs: LANGUAGES.map((l) => l.code),
  // A key a translation lacks: English, then Vietnamese (which has them all).
  fallbackLng: ["en", "vi"],
  interpolation: { escapeValue: false },
  returnNull: false,
});

const loading = new Map<Language, Promise<boolean>>();

/** Fetch a language's texts once; false when this build has none for it. */
function load(lang: Language): Promise<boolean> {
  if (i18n.hasResourceBundle(lang, "translation")) return Promise.resolve(true);
  let pending = loading.get(lang);
  if (!pending) {
    const importer = lazy[`../locales/${lang}.json`];
    pending = importer
      ? importer().then(
          (texts) => {
            i18n.addResourceBundle(lang, "translation", texts, true, true);
            return true;
          },
          (e: unknown) => {
            // Try again next time (a chunk can fail to load once).
            loading.delete(lang);
            void api.log("warn", `could not load the ${lang} texts: ${String(e)}`);
            return false;
          },
        )
      : Promise.resolve(false);
    loading.set(lang, pending);
  }
  return pending;
}

let wanted: Language = DEFAULT_LANGUAGE;

/**
 * Switch the interface language. Its texts are fetched first, so the window
 * never shows a half-translated state; when the user picks again before a
 * slow fetch ends, the later choice wins. An unknown code means Vietnamese.
 */
export async function setLanguage(lang: string): Promise<void> {
  const code = isLanguage(lang) ? lang : DEFAULT_LANGUAGE;
  wanted = code;
  await load(code);
  if (wanted !== code || i18n.language === code) return;
  await i18n.changeLanguage(code);
}

/** The Intl locale of the interface language, for dates, numbers and sorting. */
export function locale(): string {
  return localeOf(i18n.language);
}

export default i18n;
