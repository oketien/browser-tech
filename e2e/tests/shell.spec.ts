import { expect, goTo, openApp, test } from "../fixtures";

// Every page, with a heading or text it shows once loaded.
const PAGES: [string, RegExp | string][] = [
  ["Proxy", "Proxy"],
  ["Extension", "Extension"],
  ["Cookie", "Cookie"],
  ["Tự động hóa", "Tự động hóa"],
  ["Trình duyệt", "Trình duyệt"],
  // Signed out of sync, Teams asks to sign in.
  ["Team", "Đăng nhập đồng bộ để dùng team"],
  ["Nhật ký", "Nhật ký"],
  ["Phím tắt", "Phím tắt"],
  ["Cài đặt", "Cài đặt"],
  ["Profile", "Tất cả"],
];

test.use({ fakeOptions: { profiles: [{ name: "Alpha" }], proxies: [{ name: "Proxy A" }] } });

test("opens every page without an error", async ({ page, fake }) => {
  await openApp(page);
  for (const [nav, heading] of PAGES) {
    await goTo(page, nav);
    await expect(page.getByRole("main").getByRole("heading", { name: heading }).first()).toBeVisible();
  }
  // The fixture then checks the page logged no error and asked for nothing unknown.
  void fake;
});

test("the command palette goes to a page", async ({ page, fake }) => {
  await openApp(page);
  await page.keyboard.press("ControlOrMeta+k");
  const palette = page.getByPlaceholder("Gõ lệnh hoặc tên trang…");
  await expect(palette).toBeVisible();
  await palette.fill("nhật ký");
  await page.keyboard.press("Enter");
  await expect(palette).toBeHidden();
  await expect(page.getByRole("main").getByRole("heading", { level: 1, name: "Nhật ký" })).toBeVisible();
  void fake;
});

test("switches the language to English and back", async ({ page, fake }) => {
  await openApp(page);
  await goTo(page, "Cài đặt");
  await page.getByRole("combobox", { name: "Ngôn ngữ", exact: true }).selectOption("en");
  await expect(page.getByRole("navigation").getByRole("button", { name: "Settings", exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
  expect((await fake.state()).settings.language).toBe("en");
  await page.getByRole("combobox", { name: "Language", exact: true }).selectOption({ label: "Tiếng Việt" });
  await expect(page.getByRole("navigation").getByRole("button", { name: "Cài đặt", exact: true })).toBeVisible();
  const patches = (await fake.calls("update_settings")).map((c) => c.args.patch);
  expect(patches).toEqual([{ language: "en" }, { language: "vi" }]);
});

test("switches to the dark theme", async ({ page, fake }) => {
  await openApp(page);
  await goTo(page, "Cài đặt");
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  await page.getByRole("button", { name: "Tối", exact: true }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await page.getByRole("button", { name: "Sáng", exact: true }).click();
  await expect(page.locator("html")).not.toHaveClass(/dark/);
  expect((await fake.state()).settings.theme).toBe("light");
});

test.describe("settings from the start", () => {
  test.use({ fakeOptions: { settings: { language: "en", theme: "dark", sidebarCollapsed: true } } });

  test("follows the saved settings", async ({ page, fake }) => {
    await openApp(page);
    await expect(page.locator("html")).toHaveClass(/dark/);
    await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible();
    await page.getByRole("button", { name: "Expand sidebar" }).click();
    await expect(page.getByRole("navigation").getByText("Profiles", { exact: true })).toBeVisible();
    expect((await fake.state()).settings.sidebarCollapsed).toBe(false);
  });
});

test("reflects settings changed elsewhere (the tray, another window)", async ({ page, fake }) => {
  await openApp(page);
  const state = await fake.state();
  await fake.emit("settings://changed", { ...state.settings, language: "en" });
  await expect(page.getByRole("navigation").getByRole("button", { name: "Settings", exact: true })).toBeVisible();
});
