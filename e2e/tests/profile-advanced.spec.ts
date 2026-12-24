// M3: camoucore options the profile form now offers: extensions may open
// tabs, COOP, Camouwolf's click ripple, and the profile's own browser
// switches and prefs (what would bypass the proxy is flagged as left out).

import { expect, openApp, profileRow, test } from "../fixtures";

test.use({
  fakeOptions: {
    profiles: [
      { id: "p1", name: "Firefox một", engine: "camoucat" },
      { id: "p2", name: "Chrome một", engine: "camouwolf" },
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
  await prefs.fill('{"ui.systemUsesDarkTheme": 1, "network.proxy.type": 0, "x": {"y": 1}}');
  await prefs.blur();
  await expect(dialog.getByTestId("extras-ignored")).toHaveText(/--proxy-server=1\.2\.3\.4, network\.proxy\.type, x/);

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
        extraPrefs: { "ui.systemUsesDarkTheme": 1, "network.proxy.type": 0, x: { y: 1 } },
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
  test.use({ fakeOptions: { profiles: [{ id: "p3", name: "Chrome Windows", engine: "camouwolf", os: "windows" }, { id: "p4", name: "Tự chọn OS", engine: "camouwolf", os: "auto" }] } });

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

  test("asks for one OS first", async ({ page }) => {
    await openApp(page);
    await profileRow(page, "Tự chọn OS").getByText("Tự chọn OS").dblclick();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Vân tay", exact: true }).or(dialog.getByRole("tab", { name: "Vân tay" })).first().click();
    await expect(dialog.getByText("Chọn một hệ điều hành để chọn GPU.")).toBeVisible();
  });
});
