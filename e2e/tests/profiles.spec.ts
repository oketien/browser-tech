import { expect, openApp, profileRow, test } from "../fixtures";

test.describe("an empty list", () => {
  test("creates a profile from the dialog", async ({ page, fake }) => {
    await openApp(page);
    await expect(page.getByText("Chưa có profile nào")).toBeVisible();
    await page.getByRole("button", { name: "Tạo profile" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("Để trống: tự đặt tên").fill("Shop chính");
    await dialog.getByText("Camoucat · Firefox").click();
    await dialog.getByRole("button", { name: "Tạo", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(profileRow(page, "Shop chính")).toBeVisible();
    await expect(profileRow(page, "Shop chính")).toContainText("Cat");
    const [call] = await fake.calls("profiles_create");
    const input = call.args.input as { settings: { name: string; engine: string }; count: number };
    expect(input.settings).toMatchObject({ name: "Shop chính", engine: "camoucat" });
    expect(input.count).toBe(1);
  });

  test("creates several numbered profiles at once", async ({ page, fake }) => {
    await openApp(page);
    await page.getByRole("button", { name: "Tạo profile" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByPlaceholder("Để trống: tự đặt tên").fill("Ads");
    await dialog.getByRole("spinbutton").first().fill("3");
    await dialog.getByPlaceholder("{name} {n}").fill("{name} #{0n}");
    await dialog.getByRole("spinbutton").nth(1).fill("9");
    await dialog.getByRole("button", { name: "Tạo 3 profile" }).click();
    await expect(dialog).toBeHidden();
    for (const name of ["Ads #09", "Ads #10", "Ads #11"]) await expect(profileRow(page, name)).toBeVisible();
    await expect(page.getByText("3 / 3 profile")).toBeVisible();
    const [call] = await fake.calls("profiles_create");
    expect(call.args.input).toMatchObject({ count: 3, namePattern: "{name} #{0n}", startNumber: 9 });
  });

  test("shows the error when creating fails", async ({ page, fake }) => {
    await openApp(page);
    await fake.failNext("profiles_create", "[no_browser] Camouwolf is not installed");
    await page.getByRole("button", { name: "Tạo profile" }).first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Tạo", exact: true }).click();
    await expect(page.getByText(/Camouwolf/).last()).toBeVisible();
    expect((await fake.state()).profiles).toHaveLength(0);
  });
});

test.describe("a list of profiles", () => {
  test.use({
    fakeOptions: {
      profiles: [
        { name: "Facebook 01", tags: ["fb"] },
        { name: "Facebook 02", tags: ["fb"] },
        { name: "Amazon seller", engine: "camoucat", os: "macos", tags: ["shop"] },
      ],
    },
  });

  test("searches by name and tag", async ({ page, fake }) => {
    await openApp(page);
    await expect(page.locator("[data-profile]")).toHaveCount(3);
    const search = page.getByPlaceholder(/Tìm theo tên/);
    await search.fill("amazon");
    await expect(page.locator("[data-profile]")).toHaveCount(1);
    await expect(profileRow(page, "Amazon seller")).toBeVisible();
    await search.fill("fb");
    await expect(page.locator("[data-profile]")).toHaveCount(2);
    await search.fill("");
    await expect(page.locator("[data-profile]")).toHaveCount(3);
    void fake;
  });

  test("edits a profile", async ({ page, fake }) => {
    await openApp(page);
    await profileRow(page, "Facebook 02").getByText("Facebook 02").dblclick();
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox").first();
    await expect(name).toHaveValue("Facebook 02");
    await name.fill("Facebook 02 (khóa)");
    await dialog.getByRole("button", { name: "Lưu", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(profileRow(page, "Facebook 02 (khóa)")).toBeVisible();
    const [call] = await fake.calls("profiles_update");
    expect(call.args.id).toBe("p2");
    expect(call.args.patch).toMatchObject({ name: "Facebook 02 (khóa)" });
  });

  test("moves profiles to the trash, restores and deletes them", async ({ page, fake }) => {
    await openApp(page);
    await profileRow(page, "Facebook 01").getByText("Facebook 01").click();
    await profileRow(page, "Facebook 02").getByText("Facebook 02").click({ modifiers: ["ControlOrMeta"] });
    const bar = page.getByText("Đã chọn 2").locator("..");
    await expect(bar).toBeVisible();
    await bar.getByRole("button", { name: "Bỏ vào thùng rác" }).click();
    await expect(page.getByText("Đã bỏ 2 profile vào thùng rác")).toBeVisible();
    await expect(page.locator("[data-profile]")).toHaveCount(1);
    expect((await fake.calls("profiles_trash"))[0].args.ids).toEqual(["p1", "p2"]);

    await page.getByRole("button", { name: /^Thùng rác/ }).click();
    await expect(page.locator("[data-profile]")).toHaveCount(2);
    await profileRow(page, "Facebook 01").getByText("Facebook 01").click();
    await page.getByText("Đã chọn 1").locator("..").getByRole("button", { name: "Khôi phục" }).click();
    await expect(page.getByText("Đã khôi phục 1 profile")).toBeVisible();
    await expect(page.locator("[data-profile]")).toHaveCount(1);

    await page.getByRole("button", { name: "Dọn sạch thùng rác" }).click();
    await page.getByRole("dialog").getByRole("button", { name: /Xóa|Dọn/ }).last().click();
    await expect(page.getByText("Thùng rác trống.")).toBeVisible();
    const state = await fake.state();
    expect(state.profiles.map((p) => p.name).sort()).toEqual(["Amazon seller", "Facebook 01"]);
  });

  test("opens and closes a browser", async ({ page, fake }) => {
    await openApp(page);
    const row = profileRow(page, "Amazon seller");
    await row.hover();
    await row.getByRole("button", { name: "Mở" }).click();
    await expect(row.getByRole("button", { name: "Đóng" })).toBeVisible();
    expect((await fake.calls("profile_launch"))[0].args.id).toBe("p3");
    await row.getByRole("button", { name: "Đóng" }).click();
    await expect(row.getByRole("button", { name: "Mở" })).toBeVisible();
    expect((await fake.calls("profile_close"))[0].args.id).toBe("p3");
  });

  test("puts a profile in a new group", async ({ page, fake }) => {
    await openApp(page);
    await page.getByRole("button", { name: "Nhóm mới" }).click();
    const dialog = page.getByRole("dialog", { name: "Tên nhóm mới" });
    await dialog.getByRole("textbox").fill("Khách hàng A");
    await dialog.getByRole("button", { name: "OK" }).click();
    // A new group opens at once, empty.
    await expect(page.getByRole("heading", { name: "Khách hàng A" })).toBeVisible();
    await page.getByRole("button", { name: /^Tất cả/ }).click();
    const group = (await fake.state()).library.groups[0];
    await profileRow(page, "Facebook 01").getByText("Facebook 01").dblclick();
    const edit = page.getByRole("dialog");
    await edit.getByRole("combobox").filter({ hasText: "Chưa có nhóm" }).selectOption(group.id);
    await edit.getByRole("button", { name: "Lưu", exact: true }).click();
    await page.getByRole("button", { name: /^Khách hàng A/ }).click();
    await expect(page.locator("[data-profile]")).toHaveCount(1);
    await expect(profileRow(page, "Facebook 01")).toBeVisible();
  });
});
