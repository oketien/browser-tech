import { expect, goTo, openApp, test } from "../fixtures";

test("saves a switch at once", async ({ page, fake }) => {
  await openApp(page);
  await goTo(page, "Cài đặt");
  const tray = page.getByRole("switch", { name: "Đóng cửa sổ thì thu xuống khay" });
  await expect(tray).toHaveAttribute("aria-checked", "true");
  await tray.click();
  await expect(tray).toHaveAttribute("aria-checked", "false");
  expect((await fake.calls("update_settings")).map((c) => c.args.patch)).toContainEqual({ closeToTray: false });
  expect((await fake.state()).settings.closeToTray).toBe(false);
});

test("shows the system information", async ({ page, fake }) => {
  await openApp(page);
  await goTo(page, "Cài đặt");
  const main = page.getByRole("main");
  await expect(main.getByText("Fake CPU", { exact: false })).toBeVisible();
  await expect(main.getByText("/home/test/.local/share/dev.camoumanager.desktop").first()).toBeVisible();
  void fake;
});

test.describe("with an update on the feed", () => {
  test.use({ fakeOptions: { update: { version: "0.2.0", notes: "Sửa lỗi" } } });

  test("finds, downloads and offers to restart", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Cài đặt");
    await page.getByRole("button", { name: "Kiểm tra ngay" }).click();
    await expect(page.getByText("Có bản mới 0.2.0.").first()).toBeVisible();
    await page.getByRole("button", { name: "Tải và cài đặt" }).click();
    await expect(page.getByText("Đã cài xong. Khởi động lại để dùng bản mới.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Khởi động lại" })).toBeVisible();
    expect(await fake.calls("install_update")).toHaveLength(1);
  });
});

test.describe("without an update feed", () => {
  test.use({ fakeOptions: { update: null } });

  test("says updates are not set up", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Cài đặt");
    await page.getByRole("button", { name: "Kiểm tra ngay" }).click();
    await expect(page.getByText("Chưa cấu hình máy chủ cập nhật.").first()).toBeVisible();
    void fake;
  });
});

test("says when the app is up to date", async ({ page, fake }) => {
  await openApp(page);
  await goTo(page, "Cài đặt");
  await page.getByRole("button", { name: "Kiểm tra ngay" }).click();
  await expect(page.getByText("Bạn đang dùng bản mới nhất (0.1.0).").first()).toBeVisible();
  void fake;
});

test.describe("a bug report", () => {
  test.use({ fakeOptions: { dialogPath: "/home/test/camou-report.zip" } });

  test("is saved where the user picks, with the note", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Cài đặt");
    await page.getByRole("main").getByRole("button", { name: "Xuất báo cáo lỗi" }).click();
    const dialog = page.getByRole("dialog", { name: "Xuất báo cáo lỗi" });
    await dialog.getByPlaceholder("Mô tả lỗi (không bắt buộc)").fill("Profile không mở được");
    await dialog.getByRole("button", { name: "Lưu" }).click();
    await expect(page.getByText("Đã lưu báo cáo lỗi.")).toBeVisible();
    expect((await fake.calls("export_bug_report"))[0].args).toEqual({ path: "/home/test/camou-report.zip", note: "Profile không mở được" });
  });
});

test.describe("changed settings", () => {
  test.use({ fakeOptions: { settings: { theme: "dark", closeToTray: false } } });

  test("go back to the defaults after asking", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Cài đặt");
    await page.getByRole("main").getByRole("button", { name: "Đặt lại", exact: true }).last().click();
    const dialog = page.getByRole("dialog", { name: "Khôi phục cài đặt mặc định" });
    await expect(dialog).toContainText("Profile và dữ liệu không bị ảnh hưởng.");
    await dialog.getByRole("button", { name: "Đặt lại" }).click();
    await expect(page.locator("html")).not.toHaveClass(/dark/);
    await expect(page.getByRole("switch", { name: "Đóng cửa sổ thì thu xuống khay" })).toHaveAttribute("aria-checked", "true");
    expect(await fake.calls("reset_settings")).toHaveLength(1);
  });
});

test.describe("on Linux", () => {
  // The app tells the OS from the user agent; the tests' device is Windows.
  test.use({ userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15" });

  test("hidden profiles use a virtual display unless turned off", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Cài đặt");
    const xvfb = page.getByRole("switch", { name: "Chạy ẩn trên màn hình ảo" });
    await expect(xvfb).toHaveAttribute("aria-checked", "true");
    await xvfb.click();
    await expect(xvfb).toHaveAttribute("aria-checked", "false");
    expect((await fake.calls("update_settings")).map((c) => c.args.patch)).toContainEqual({ hiddenVirtualDisplay: false });
  });
});

test("the virtual display switch is not offered off Linux", async ({ page }) => {
  await openApp(page);
  await goTo(page, "Cài đặt");
  await expect(page.getByRole("switch", { name: "Đóng cửa sổ thì thu xuống khay" })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Chạy ẩn trên màn hình ảo" })).toHaveCount(0);
});
