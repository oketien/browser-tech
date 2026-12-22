import { expect, goTo, openApp, test } from "../fixtures";

const rows = (page: import("@playwright/test").Page) => page.getByRole("main").getByRole("row").filter({ hasNot: page.getByRole("columnheader") });

test.describe("an empty library", () => {
  test("imports a list, skipping duplicates and bad lines, then checks it", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Proxy");
    await expect(page.getByText("Chưa có proxy nào được lưu")).toBeVisible();
    await page.getByRole("button", { name: "Nhập" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Nhập proxy" });
    await dialog.getByRole("textbox").first().fill(
      ["203.0.113.5:3128", "socks5://u:p@dead.example:1080", "203.0.113.5:3128", "không phải proxy"].join("\n"),
    );
    await dialog.getByRole("button", { name: /^Nhập 4 dòng/ }).click();
    await expect(page.getByText("Đã thêm 2, 1 đã có sẵn, 1 dòng không đọc được.")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(rows(page)).toHaveCount(2);
    const saved = (await fake.state()).proxies;
    expect(saved.map((p) => `${p.kind} ${p.host}:${p.port} ${p.username}`)).toEqual(["http 203.0.113.5:3128 ", "socks5 dead.example:1080 u"]);

    await page.getByRole("button", { name: "Kiểm tra tất cả" }).click();
    await expect(rows(page).filter({ hasText: "203.0.113.5" })).toContainText("198.51.100.7");
    await expect(rows(page).filter({ hasText: "dead.example" })).toContainText("connection refused");
  });

  test("adds a proxy by hand", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Proxy");
    await page.getByRole("button", { name: "Thêm proxy" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Thêm proxy" });
    await dialog.getByPlaceholder("socks5://user:pass@1.2.3.4:1080").fill("socks5://alice:secret@198.51.100.20:1080");
    await dialog.getByRole("button", { name: "Điền" }).click();
    await expect(dialog.getByRole("textbox", { name: "Máy chủ" })).toHaveValue("198.51.100.20");
    await expect(dialog.getByRole("textbox", { name: "Cổng" })).toHaveValue("1080");
    await dialog.getByRole("textbox", { name: "Tên", exact: true }).fill("Mỹ 1");
    await dialog.getByRole("button", { name: "Lưu", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(rows(page)).toHaveCount(1);
    expect((await fake.state()).proxies[0]).toMatchObject({ name: "Mỹ 1", kind: "socks5", host: "198.51.100.20", port: 1080, username: "alice", password: "secret" });
  });
});

test.describe("a saved list", () => {
  test.use({ fakeOptions: { proxies: [{ name: "Nhà A", host: "203.0.113.1" }, { name: "Nhà B", host: "203.0.113.2" }] } });

  test("deletes a proxy", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Proxy");
    await expect(rows(page)).toHaveCount(2);
    await rows(page).filter({ hasText: "Nhà B" }).getByRole("checkbox").check();
    await page.getByRole("button", { name: /Xóa|Xoá/ }).last().click();
    await page.getByRole("dialog").getByRole("button", { name: /Xóa|Xoá/ }).last().click();
    await expect(rows(page)).toHaveCount(1);
    expect((await fake.state()).proxies.map((p) => p.name)).toEqual(["Nhà A"]);
  });
});
