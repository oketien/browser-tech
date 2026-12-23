import { expect, openApp, test } from "../fixtures";

test.describe("the first start", () => {
  test.use({ fakeOptions: { settings: { onboardingDone: false, lastSeenVersion: "" } } });

  test("walks through the welcome and remembers it", async ({ page, fake }) => {
    await openApp(page);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Chào mừng đến Camou Manager" })).toBeVisible();
    // The language and theme chosen on the first step apply at once.
    await dialog.getByRole("combobox", { name: "Chọn ngôn ngữ" }).selectOption({ label: "English" });
    await expect(dialog.getByRole("heading", { name: "Welcome to Camou Manager" })).toBeVisible();
    await dialog.getByRole("button", { name: "Next" }).click();
    await dialog.getByRole("button", { name: "Next" }).click();
    await expect(dialog).toContainText(/Ctrl\+K|⌘K/);
    await dialog.getByRole("button", { name: "Next" }).click();
    await dialog.getByRole("button", { name: "Get started" }).click();
    await expect(dialog).toBeHidden();
    const settings = (await fake.state()).settings;
    expect(settings).toMatchObject({ onboardingDone: true, language: "en", lastSeenVersion: "0.1.0" });
  });

  test("can be skipped", async ({ page, fake }) => {
    await openApp(page);
    await page.getByRole("dialog").getByRole("button", { name: "Bỏ qua" }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    expect((await fake.state()).settings.onboardingDone).toBe(true);
  });
});

test.describe("after an update", () => {
  test.use({ fakeOptions: { settings: { lastSeenVersion: "0.0.9" } } });

  test("shows what is new once", async ({ page, fake }) => {
    await openApp(page);
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Có gì mới trong bản 0.1.0" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    expect((await fake.state()).settings.lastSeenVersion).toBe("0.1.0");
  });
});
