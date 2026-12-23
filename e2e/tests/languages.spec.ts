import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, goTo, openApp, profileRow, test } from "../fixtures";

// The interface in each language: the pickers name every language in itself,
// choosing one fetches its texts (outside the main bundle), plural forms
// follow that language's rules, and dates its locale.

const LOCALES = fileURLToPath(new URL("../../src/locales/", import.meta.url));

type Texts = Record<string, unknown>;

function texts(lang: string): Texts | null {
  const file = `${LOCALES}${lang}.json`;
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Texts) : null;
}

/** A text by its dotted key. */
function at(t: Texts, key: string): string {
  const v = key.split(".").reduce<unknown>((o, k) => (o as Texts | undefined)?.[k], t);
  if (typeof v !== "string") throw new Error(`no ${key}`);
  return v;
}

/** A plural text the way i18next picks it (Intl's rule for the language). */
function plural(t: Texts, lang: string, key: string, count: number): string {
  const form = new Intl.PluralRules(lang).select(count);
  let s: string;
  try {
    s = at(t, `${key}_${form}`);
  } catch {
    s = at(t, `${key}_other`);
  }
  return s.replaceAll("{{count}}", String(count));
}

const NAMES = ["Tiếng Việt", "English", "Deutsch", "Español", "Français", "日本語", "한국어", "Português (Brasil)", "Русский", "Türkçe", "简体中文"];

// Both profiles have no proxy: the launch-guard hint counts 2 of them (a
// "few" form in Russian, not "one" or "many"). The first was last opened
// long enough ago to show a date.
const OPENED = "2026-01-15T12:00:00.000Z";
test.use({ fakeOptions: { profiles: [{ name: "Alpha", lastOpenedAt: OPENED }, { name: "Beta" }] } });

test("the pickers name every language in itself", async ({ page, fake }) => {
  await openApp(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "vi-VN");
  await goTo(page, "Cài đặt");
  const picker = page.getByRole("combobox", { name: "Ngôn ngữ", exact: true });
  await expect(picker.locator("option")).toHaveText(NAMES);
  await expect(picker).toHaveValue("vi");
  void fake;
});

for (const [lang, locale] of [
  ["de", "de-DE"],
  ["ja", "ja-JP"],
  ["ru", "ru-RU"],
] as const) {
  test(`switches the whole interface to ${lang}`, async ({ page, fake }) => {
    const t = texts(lang);
    test.skip(!t, `src/locales/${lang}.json is not there yet`);
    if (!t) return;
    await openApp(page);
    await goTo(page, "Cài đặt");
    await page.getByRole("combobox", { name: "Ngôn ngữ", exact: true }).selectOption(lang);

    const nav = page.getByRole("navigation");
    await expect(nav.getByRole("button", { name: at(t, "nav.settings"), exact: true })).toBeVisible();
    await expect(page.getByRole("main").getByRole("heading", { level: 1, name: at(t, "settings.title") })).toBeVisible();
    await expect(page.getByRole("combobox", { name: at(t, "settings.language"), exact: true })).toHaveValue(lang);
    await expect(page.locator("html")).toHaveAttribute("lang", locale);
    expect((await fake.state()).settings.language).toBe(lang);

    // A plural in this language's own forms.
    await expect(page.getByText(plural(t, lang, "settings.requireProxyWouldBlock", 2))).toBeVisible();

    // A date in its locale (the profile list's "last opened" column).
    await goTo(page, at(t, "nav.profiles"));
    const date = new Date(OPENED).toLocaleDateString(locale, { timeZone: "UTC" });
    await expect(profileRow(page, "Alpha")).toContainText(date);
  });
}

test.describe("a language saved before", () => {
  test.use({ fakeOptions: { settings: { language: "ja" } } });

  test("is loaded before the window shows", async ({ page, fake }) => {
    const t = texts("ja");
    test.skip(!t, "src/locales/ja.json is not there yet");
    if (!t) return;
    await openApp(page);
    // Japanese from the first frame: no Vietnamese navigation on the way.
    await expect(page.getByRole("navigation").getByRole("button", { name: at(t, "nav.settings"), exact: true })).toBeVisible();
    await expect(page.getByRole("navigation").getByRole("button", { name: "Cài đặt", exact: true })).toHaveCount(0);
    await expect(page.locator("html")).toHaveAttribute("lang", "ja-JP");
    void fake;
  });
});

test("the command palette finds a language by its own or its English name", async ({ page, fake }) => {
  const de = texts("de");
  test.skip(!de, "src/locales/de.json is not there yet");
  if (!de) return;
  await openApp(page);
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByPlaceholder("Gõ lệnh hoặc tên trang…");
  // Nothing typed: no language rows among the commands.
  await expect(page.getByRole("option", { name: "Deutsch" })).toHaveCount(0);
  await palette.fill("german");
  await expect(page.getByRole("option", { name: "Deutsch" })).toBeVisible();
  await palette.fill("Deutsch");
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
  await expect(page.getByRole("navigation").getByRole("button", { name: at(de, "nav.settings"), exact: true })).toBeVisible();
  expect((await fake.calls("update_settings")).map((c) => c.args.patch)).toEqual([{ language: "de" }]);

  // Back again, the palette now in German: "English" by name.
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByPlaceholder(at(de, "palette.placeholder")).fill("English");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("navigation").getByRole("button", { name: "Settings", exact: true })).toBeVisible();
});

test("going back while a language is still loading keeps the later choice", async ({ page, fake }) => {
  test.skip(!texts("ru"), "src/locales/ru.json is not there yet");
  // Hold the Russian texts back until Vietnamese has been chosen again.
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  let asked = 0;
  // The dev server serves the file itself, a build a chunk named after it.
  await page.route(/\/(src\/locales\/ru\.json|assets\/ru-[^/]*\.js)/, async (route) => {
    asked++;
    await held;
    await route.continue();
  });
  await openApp(page);
  await goTo(page, "Cài đặt");
  const picker = page.getByRole("combobox", { name: "Ngôn ngữ", exact: true });
  await picker.selectOption("ru");
  await expect.poll(() => asked).toBe(1);
  await picker.selectOption("vi");
  release();
  // Give the late chunk time to arrive: the interface stays Vietnamese.
  await page.waitForTimeout(500);
  await expect(page.getByRole("navigation").getByRole("button", { name: "Cài đặt", exact: true })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("lang", "vi-VN");
  expect((await fake.state()).settings.language).toBe("vi");
});
