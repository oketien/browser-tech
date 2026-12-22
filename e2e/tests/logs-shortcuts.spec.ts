import { expect, goTo, openApp, test } from "../fixtures";

const LOGS = [
  { ts: "2026-12-01T08:00:00Z", level: "info", target: "camou_manager", message: "engine ready in 0.5 s" },
  { ts: "2026-12-01T08:00:01Z", level: "warn", target: "camou_manager::profiles", message: "profile p1: proxy did not answer" },
  { ts: "2026-12-01T08:00:02Z", level: "error", target: "camou_manager::engine", message: "browser crashed" },
];

test.describe("the log", () => {
  test.use({ fakeOptions: { logs: LOGS } });

  test("lists, filters and follows the log", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Nhật ký");
    const main = page.getByRole("main");
    for (const l of LOGS) await expect(main.getByText(l.message)).toBeVisible();
    await main.getByPlaceholder("Lọc nội dung…").fill("proxy");
    await expect(main.getByText("profile p1: proxy did not answer")).toBeVisible();
    await expect(main.getByText("engine ready in 0.5 s")).toBeHidden();
    await main.getByPlaceholder("Lọc nội dung…").fill("");
    // A new line arrives while the page is open.
    await fake.emit("log://entry", { ts: "2026-12-01T08:00:03Z", level: "info", target: "camou_manager", message: "profile p1 opened" });
    await expect(main.getByText("profile p1 opened")).toBeVisible();
  });

  test("clears the log after asking", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Nhật ký");
    await page.getByRole("button", { name: "Xóa nhật ký" }).click();
    const dialog = page.getByRole("dialog", { name: "Xóa nhật ký" });
    await expect(dialog).toContainText("Xóa toàn bộ file nhật ký?");
    await dialog.getByRole("button", { name: "Xóa nhật ký" }).click();
    await expect(page.getByText("Chưa có dòng nhật ký nào.")).toBeVisible();
    expect(await fake.calls("clear_logs")).toHaveLength(1);
  });
});

test("goes to pages by shortcut, and takes a new one", async ({ page, fake }) => {
  await openApp(page);
  await page.keyboard.press("ControlOrMeta+7");
  await expect(page.getByRole("main").getByRole("heading", { level: 1, name: "Nhật ký" })).toBeVisible();
  await page.keyboard.press("ControlOrMeta+/");
  await expect(page.getByRole("main").getByRole("heading", { level: 1, name: "Phím tắt" })).toBeVisible();

  const row = page.getByRole("main").locator("div.flex.items-center.justify-between").filter({ hasText: "Đi tới Nhật ký" });
  await row.getByRole("button").last().click();
  await expect(row.getByText("Nhấn tổ hợp phím…")).toBeVisible();
  await page.keyboard.press("Alt+Shift+L");
  await expect(row.getByText("Nhấn tổ hợp phím…")).toBeHidden();
  expect((await fake.state()).settings.shortcuts).toEqual({ goLogs: "Alt+Shift+L" });

  await goTo(page, "Profile");
  await page.keyboard.press("ControlOrMeta+7");
  await expect(page.getByRole("main").getByRole("heading", { level: 1, name: "Tất cả" })).toBeVisible();
  await page.keyboard.press("Alt+Shift+L");
  await expect(page.getByRole("main").getByRole("heading", { level: 1, name: "Nhật ký" })).toBeVisible();
});
