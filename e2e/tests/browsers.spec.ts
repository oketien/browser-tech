import { expect, goTo, openApp, test } from "../fixtures";

const card = (page: import("@playwright/test").Page, name: string) =>
  page.getByRole("main").locator("section, div").filter({ has: page.getByText(name, { exact: true }) }).filter({ has: page.getByRole("button", { name: /Tải về/ }) }).last();

test.describe("Camoucat not installed", () => {
  test.use({ fakeOptions: { installed: { camoucat: false }, installDelayMs: 600 } });

  test("downloads a build, with progress", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Trình duyệt");
    await expect(page.getByText("Chưa cài Camoucat.")).toBeVisible();
    await card(page, "Camoucat").getByRole("button", { name: "Tải về" }).click();
    const picker = page.getByRole("dialog");
    await picker.getByRole("button", { name: "Tải về" }).first().click();
    // Half way: 55 of 110 MB.
    await expect(page.getByText(/50%|52[.,]5 MB|55[.,]0 MB/).first()).toBeVisible();
    await expect(page.getByText("Đã cài Camoucat 150.0.1-1.")).toBeVisible();
    await expect(page.getByText("Chưa cài Camoucat.")).toBeHidden();
    expect(await fake.engineCalls("browsers.install")).toEqual([{ engine: "camoucat", id: "150.0.1-1", replace: false }]);
  });
});

test.describe("a failing download", () => {
  test.use({ fakeOptions: { installed: { camoucat: false }, failInstall: "checksum mismatch" } });

  test("says why", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Trình duyệt");
    await card(page, "Camoucat").getByRole("button", { name: "Tải về" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Tải về" }).first().click();
    await expect(page.getByText("Cài Camoucat 150.0.1-1 thất bại: checksum mismatch")).toBeVisible();
    await expect(page.getByText("Chưa cài Camoucat.")).toBeVisible();
    void fake;
  });
});

test("removes an installed build", async ({ page, fake }) => {
  await openApp(page);
  await goTo(page, "Trình duyệt");
  await page.getByRole("button", { name: "Gỡ" }).last().click();
  const dialog = page.getByRole("dialog", { name: "Gỡ phiên bản 150.0.1-1?" });
  await dialog.getByRole("button", { name: "Gỡ" }).click();
  await expect(page.getByText("Đã gỡ 150.0.1-1.")).toBeVisible();
  await expect(page.getByText("Chưa cài Camoucat.")).toBeVisible();
  expect(await fake.engineCalls("browsers.remove")).toEqual([{ engine: "camoucat", id: "150.0.1-1" }]);
});
