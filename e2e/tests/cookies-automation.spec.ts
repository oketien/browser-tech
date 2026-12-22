import { expect, goTo, openApp, test } from "../fixtures";

const future = Math.floor(Date.UTC(2027, 5, 1) / 1000);

test.describe("a profile with cookies", () => {
  test.use({
    fakeOptions: {
      profiles: [{ name: "Alpha" }],
      cookies: {
        p1: [
          { name: "sid", value: "abc", domain: ".example.com", path: "/", expires: future, httpOnly: true, secure: true, sameSite: "Lax" },
          { name: "lang", value: "vi", domain: "shop.test", path: "/", expires: -1, httpOnly: false, secure: false, sameSite: "Lax" },
        ],
      },
    },
  });

  test("lists and adds cookies", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Cookie");
    const main = page.getByRole("main");
    await expect(main.getByText("sid", { exact: true })).toBeVisible();
    await expect(main.getByText("lang", { exact: true })).toBeVisible();

    await main.getByText("Thêm", { exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Thêm cookie" });
    await dialog.getByRole("textbox", { name: /Trang|Tên miền|Domain/ }).first().fill(".example.com");
    await dialog.getByRole("textbox", { name: /^Tên/ }).first().fill("token");
    await dialog.getByRole("textbox", { name: /Giá trị/ }).first().fill("xyz");
    await dialog.getByRole("button", { name: "Lưu" }).click();
    await expect(dialog).toBeHidden();
    await expect(main.getByText("token", { exact: true })).toBeVisible();
    const written = (await fake.calls("cookies_write")).map((c) => c.args.change as { set?: { name: string; value: string; domain: string }[] });
    expect(written[0].set?.[0]).toMatchObject({ name: "token", value: "xyz", domain: ".example.com" });
    expect((await fake.state()).cookies.p1.map((c) => c.name).sort()).toEqual(["lang", "sid", "token"]);
  });
});

test("creates a recipe", async ({ page, fake }) => {
  await openApp(page);
  await goTo(page, "Tự động hóa");
  await page.getByRole("button", { name: "Kịch bản mới" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Tên kịch bản mới" });
  await dialog.getByPlaceholder("Ví dụ: Đăng nhập Facebook").fill("Đăng nhập shop");
  await dialog.getByRole("button", { name: /OK|Tạo/ }).last().click();
  await expect(page.getByRole("main").getByText("Đăng nhập shop").first()).toBeVisible();
  expect((await fake.state()).recipes.map((r) => r.name)).toEqual(["Đăng nhập shop"]);
});
