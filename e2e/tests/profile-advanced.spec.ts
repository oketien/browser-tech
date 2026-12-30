// M3: camoucore options the profile form now offers: extensions may open
// tabs, COOP, Camouwolf's click ripple, and the profile's own browser
// switches and prefs (what would bypass the proxy is flagged as left out).

import { expect, openApp, profileRow, test } from "../fixtures";

test.use({
  fakeOptions: {
    profiles: [
      { id: "p1", name: "Firefox một", engine: "camoucat" },
      { id: "p2", name: "Chrome một", engine: "camouwolf" },
      { id: "p3", name: "Firefox hai", engine: "camoucat", fingerprintOptions: { overrides: { fonts: ["Arial"] } } },
    ],
  },
});

async function privacyTab(page: import("@playwright/test").Page, name: string) {
  await profileRow(page, name).getByText(name).dblclick();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Riêng tư", exact: true }).or(dialog.getByRole("tab", { name: "Riêng tư" })).first().click();
  return dialog;
}

test("saves the new switches and the profile's own switches and prefs", async ({ page, fake }) => {
  await openApp(page);
  const dialog = await privacyTab(page, "Firefox một");
  const tabs = dialog.getByRole("switch", { name: "Cho extension mở tab" });
  await expect(tabs).toHaveAttribute("aria-checked", "true");
  await tabs.click();
  await dialog.getByRole("switch", { name: "Bỏ qua Cross-Origin-Opener-Policy" }).click();
  // Camouwolf only.
  await expect(dialog.getByRole("switch", { name: "Hiện vị trí click của tự động hóa" })).toHaveCount(0);

  const args = dialog.getByRole("textbox", { name: "Tham số dòng lệnh" });
  await args.fill("-purgecaches\n--proxy-server=1.2.3.4\n");
  await args.blur();
  const prefs = dialog.getByRole("textbox", { name: "Tùy chọn trình duyệt (prefs)" });
  await prefs.fill('{"ui.systemUsesDarkTheme": 1, "network.proxy.type": 0, "browser.download.dir": "/tmp", "x": {"y": 1}}');
  await prefs.blur();
  await expect(dialog.getByTestId("extras-ignored")).toHaveText(/--proxy-server=1\.2\.3\.4, network\.proxy\.type, browser\.download\.dir, x/);

  await dialog.getByRole("button", { name: "Lưu", exact: true }).click();
  await expect(dialog).toBeHidden();
  const [call] = await fake.calls("profiles_update");
  expect(call.args).toMatchObject({
    id: "p1",
    patch: {
      fingerprintOptions: {
        addonTabs: false,
        disableCoop: true,
        extraArgs: ["-purgecaches", "--proxy-server=1.2.3.4"],
        extraPrefs: { "ui.systemUsesDarkTheme": 1, "network.proxy.type": 0, "browser.download.dir": "/tmp", x: { y: 1 } },
      },
    },
  });
});

test("a prefs box that is not a JSON object says so and saves nothing from it", async ({ page, fake }) => {
  await openApp(page);
  const dialog = await privacyTab(page, "Chrome một");
  await dialog.getByRole("switch", { name: "Hiện vị trí click của tự động hóa" }).click();
  const prefs = dialog.getByRole("textbox", { name: "Tùy chọn trình duyệt (prefs)" });
  await prefs.fill("[1, 2]");
  await prefs.blur();
  await expect(dialog.getByText("Phải là một đối tượng JSON {…}")).toBeVisible();
  // Nested prefs are fine for Chromium: nothing flagged.
  await prefs.fill('{"browser": {"show_home_button": true}}');
  await prefs.blur();
  await expect(dialog.getByTestId("extras-ignored")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Lưu", exact: true }).click();
  const [call] = await fake.calls("profiles_update");
  expect(call.args).toMatchObject({ id: "p2", patch: { fingerprintOptions: { showCursor: true, extraPrefs: { browser: { show_home_button: true } } } } });
});

test.describe("the GPU list", () => {
  test.use({ fakeOptions: { profiles: [{ id: "p3", name: "Chrome Windows", engine: "camouwolf", os: "windows" }] } });

  test("lists the GPUs of the profile's OS and saves the one picked", async ({ page, fake }) => {
    await openApp(page);
    await profileRow(page, "Chrome Windows").getByText("Chrome Windows").dblclick();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Vân tay", exact: true }).or(dialog.getByRole("tab", { name: "Vân tay" })).first().click();
    await expect(dialog.getByText("GPU có sẵn: 2")).toBeVisible();
    const select = dialog.getByRole("combobox").filter({ hasText: "Ngẫu nhiên" }).first();
    await select.selectOption({ label: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11) (Google Inc. (NVIDIA))" });
    await dialog.getByRole("button", { name: "Lưu", exact: true }).click();
    const [call] = await fake.calls("profiles_update");
    expect(call.args).toMatchObject({
      id: "p3",
      patch: { fingerprintOptions: { gpu: { vendor: "Google Inc. (NVIDIA)", renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)" } } },
    });
  });

  test("a new profile left on any OS asks for one OS first", async ({ page }) => {
    await openApp(page);
    await page.getByRole("button", { name: "Tạo profile" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Vân tay", exact: true }).or(dialog.getByRole("tab", { name: "Vân tay" })).first().click();
    await expect(dialog.getByText("Chọn một hệ điều hành để chọn GPU.")).toBeVisible();
  });
});

async function fingerprintTab(page: import("@playwright/test").Page, name: string) {
  await profileRow(page, name).getByText(name).dblclick();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Vân tay", exact: true }).or(dialog.getByRole("tab", { name: "Vân tay" })).first().click();
  return dialog;
}

/** A minimal ICC profile: its size, then "acsp" at 36. */
function iccFile(size = 256): Buffer {
  const b = Buffer.alloc(size);
  b.writeUInt32BE(size, 0);
  b.write("acsp", 36, "latin1");
  return b;
}

test("saves added fonts and only-these-fonts (Camoucat)", async ({ page, fake }) => {
  await openApp(page);
  const dialog = await fingerprintTab(page, "Firefox một");
  const only = dialog.getByRole("checkbox", { name: "Chỉ dùng các font này" });
  await expect(only).toBeDisabled();
  const fonts = dialog.getByRole("textbox", { name: "Font thêm" });
  await fonts.fill(" Bahnschrift \nCambria\nBahnschrift\n");
  await fonts.blur();
  await only.check();
  await expect(dialog.getByTestId("fonts-only-warning")).toBeVisible();
  await dialog.getByRole("button", { name: "Lưu", exact: true }).click();
  const [call] = await fake.calls("profiles_update");
  expect(call.args).toMatchObject({ id: "p1", patch: { fingerprintOptions: { fonts: ["Bahnschrift", "Cambria"], customFontsOnly: true } } });
});

test("a Camoucat profile has one fonts field, and the replacing override only when it holds one", async ({ page }) => {
  await openApp(page);
  // The override's row shows its key, "fonts", under the label.
  let dialog = await fingerprintTab(page, "Firefox một");
  await expect(dialog.getByRole("textbox", { name: "Font thêm" })).toHaveCount(1);
  await expect(dialog.getByText("fonts", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  dialog = await fingerprintTab(page, "Firefox hai");
  await expect(dialog.getByText("fonts", { exact: true })).toHaveCount(1);
});

test("Camouwolf offers neither added fonts nor a display profile", async ({ page }) => {
  await openApp(page);
  const dialog = await fingerprintTab(page, "Chrome một");
  await expect(dialog.getByRole("textbox", { name: "Font thêm" })).toHaveCount(0);
  await expect(dialog.getByText("Profile màu màn hình (ICC)")).toHaveCount(0);
});

test("an emptied font list and prefs box are sent as cleared", async ({ page, fake }) => {
  await openApp(page);
  const dialog = await fingerprintTab(page, "Firefox một");
  const fonts = dialog.getByRole("textbox", { name: "Font thêm" });
  await fonts.fill("Roboto");
  await fonts.blur();
  await fonts.fill("");
  await fonts.blur();
  await dialog.getByRole("button", { name: "Riêng tư", exact: true }).or(dialog.getByRole("tab", { name: "Riêng tư" })).first().click();
  const args = dialog.getByRole("textbox", { name: "Tham số dòng lệnh" });
  await args.fill("--x");
  await args.blur();
  await args.fill("");
  await args.blur();
  await dialog.getByRole("button", { name: "Lưu", exact: true }).click();
  const [call] = await fake.calls("profiles_update");
  const fo = (call.args as { patch: { fingerprintOptions: Record<string, unknown> } }).patch.fingerprintOptions;
  // null, not left out: the app merges a patch, and only null clears.
  expect(fo).toMatchObject({ fonts: null, customFontsOnly: false, extraArgs: null });
});

test("picks a Camoucat display profile, refuses a file that is not one, and removes it", async ({ page, fake }) => {
  await openApp(page);
  const dialog = await fingerprintTab(page, "Firefox một");
  const input = dialog.getByLabel("Profile màu màn hình (ICC)");
  await input.setInputFiles({ name: "notes.icc", mimeType: "application/octet-stream", buffer: Buffer.from("not a colour profile") });
  await expect(dialog.getByText("File này không phải profile màu ICC.")).toBeVisible();
  await input.setInputFiles({ name: "Dell U2720Q.icc", mimeType: "application/vnd.iccprofile", buffer: iccFile() });
  await expect(dialog.getByTestId("display-profile-name")).toHaveText("Dell U2720Q.icc · 1 KB");
  await expect(dialog.getByText("File này không phải profile màu ICC.")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Lưu", exact: true }).click();
  const [call] = await fake.calls("profiles_update");
  expect(call.args).toMatchObject({
    id: "p1",
    patch: { fingerprintOptions: { displayProfile: { name: "Dell U2720Q.icc", data: iccFile().toString("base64") } } },
  });

  await profileRow(page, "Firefox một").getByText("Firefox một").dblclick();
  await page.getByRole("dialog").getByRole("button", { name: "Vân tay", exact: true }).or(page.getByRole("dialog").getByRole("tab", { name: "Vân tay" })).first().click();
  await expect(page.getByRole("dialog").getByTestId("display-profile-name")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Bỏ", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("Của máy này", { exact: true })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Lưu", exact: true }).click();
  const calls = await fake.calls("profiles_update");
  expect(calls[1].args).toMatchObject({ id: "p1", patch: { fingerprintOptions: { displayProfile: null } } });
});
