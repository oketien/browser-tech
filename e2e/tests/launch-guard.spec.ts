// The launch guard (M2): with "Chặn mở profile khi không có proxy" on, a
// profile without a proxy does not open; the toast takes the user to the
// profile's Proxy tab, where "Cho phép kết nối trực tiếp" lets it open.

import { expect, goTo, openApp, profileRow, test } from "../fixtures";
import { profileSettingsDefaults } from "../fake/state";

const socks = { ...profileSettingsDefaults().proxy, kind: "socks5" as const, host: "203.0.113.5", port: 1080 };

const guarded = {
  settings: { requireProxy: true },
  library: {
    groups: [{ id: "g1", name: "Máy nhà", color: "#10b981", order: 0, bookmarks: [], extensions: [], createdAt: "2026-12-01T08:00:00Z" }],
  },
  profiles: [
    { id: "p1", name: "Không proxy" },
    { id: "p2", name: "Có proxy", proxy: socks },
    { id: "p3", name: "Trong nhóm nhà", groupId: "g1" },
  ],
};

test.describe("with the guard on", () => {
  test.use({ fakeOptions: guarded });

  test("refuses a profile without a proxy and leads to its Proxy tab", async ({ page, fake }) => {
    await openApp(page);
    const row = profileRow(page, "Không proxy");
    await row.hover();
    await row.getByRole("button", { name: "Mở" }).click();
    await expect(page.getByText(/Đã chặn mở: profile không có proxy hoặc VPN/)).toBeVisible();
    // Still closed.
    await expect(row.getByRole("button", { name: "Mở" })).toBeVisible();
    expect((await fake.state()).profiles.find((p) => p.id === "p1")?.running).toBe(false);

    // The toast's button opens the profile's settings on the Proxy tab.
    await page.getByRole("button", { name: "Mở cài đặt proxy" }).click();
    const dialog = page.getByRole("dialog");
    const allow = dialog.getByRole("switch", { name: "Cho phép kết nối trực tiếp" });
    await expect(allow).toBeVisible();
    await expect(allow).toHaveAttribute("aria-checked", "false");
    await allow.click();
    await dialog.getByRole("button", { name: "Lưu", exact: true }).click();
    await expect(dialog).toBeHidden();
    const [call] = await fake.calls("profiles_update");
    expect(call.args).toMatchObject({ id: "p1", patch: { allowDirect: true } });

    // Allowed now: it opens.
    await row.hover();
    await row.getByRole("button", { name: "Mở" }).click();
    await expect(row.getByRole("button", { name: "Đóng" })).toBeVisible();
  });

  test("opens a profile with a proxy as before", async ({ page, fake }) => {
    await openApp(page);
    const row = profileRow(page, "Có proxy");
    await row.hover();
    await row.getByRole("button", { name: "Mở" }).click();
    await expect(row.getByRole("button", { name: "Đóng" })).toBeVisible();
    void fake;
  });

  test("a group allowed to run direct opens its profiles", async ({ page, fake }) => {
    await openApp(page);
    await page.getByRole("button", { name: /^Máy nhà/ }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Cho phép mở không cần proxy" }).click();
    expect((await fake.calls("groups_save"))[0].args.input).toMatchObject({ id: "g1", allowDirect: true });
    // The menu says it is on now.
    await page.getByRole("button", { name: /^Máy nhà/ }).click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: /Cho phép mở không cần proxy.*Bật/ })).toBeVisible();
    await page.keyboard.press("Escape");

    await page.getByRole("button", { name: /^Tất cả/ }).click();
    const row = profileRow(page, "Trong nhóm nhà");
    await row.hover();
    await row.getByRole("button", { name: "Mở" }).click();
    await expect(row.getByRole("button", { name: "Đóng" })).toBeVisible();
  });

  test("a bulk open names each refused profile, with the way to fix it", async ({ page, fake }) => {
    await openApp(page);
    await profileRow(page, "Không proxy").getByText("Không proxy").click();
    await profileRow(page, "Có proxy").getByText("Có proxy").click({ modifiers: ["ControlOrMeta"] });
    const bar = page.getByText("Đã chọn 2").locator("..");
    await bar.getByRole("button", { name: "Mở", exact: true }).click();
    await expect(page.getByText(/^Không proxy: Đã chặn mở/)).toBeVisible();
    await expect(page.getByText("Đã mở 1 profile")).toBeVisible();
    await expect(page.getByRole("button", { name: "Mở cài đặt proxy" })).toBeVisible();
    const state = await fake.state();
    expect(state.profiles.find((p) => p.id === "p2")?.running).toBe(true);
    expect(state.profiles.find((p) => p.id === "p1")?.running).toBe(false);
  });

  test("the details say which profiles the guard stops", async ({ page, fake }) => {
    await openApp(page);
    await profileRow(page, "Không proxy").getByText("Không proxy").click();
    await expect(page.getByText("Sẽ bị chặn: chưa có proxy")).toBeVisible();
    void fake;
  });
});

test.describe("the setting", () => {
  test.use({ fakeOptions: { profiles: [{ id: "p1", name: "Không proxy" }, { id: "p2", name: "Có proxy", proxy: socks }] } });

  test("is off by default, saves at once and says how many profiles it would stop", async ({ page, fake }) => {
    await openApp(page);
    // Off: a profile without a proxy opens.
    const row = profileRow(page, "Không proxy");
    await row.hover();
    await row.getByRole("button", { name: "Mở" }).click();
    await expect(row.getByRole("button", { name: "Đóng" })).toBeVisible();

    await goTo(page, "Cài đặt");
    const sw = page.getByRole("switch", { name: "Chặn mở profile khi không có proxy" });
    await expect(sw).toHaveAttribute("aria-checked", "false");
    await expect(page.getByText("Nếu bật: 1 profile chưa có proxy sẽ bị chặn mở.")).toBeVisible();
    await sw.click();
    await expect(sw).toHaveAttribute("aria-checked", "true");
    expect((await fake.calls("update_settings")).map((c) => c.args.patch)).toContainEqual({ requireProxy: true });
    await expect(page.getByText("1 profile chưa có proxy đang bị chặn mở.")).toBeVisible();

    // A reset turns it off again.
    await page.getByRole("button", { name: "Đặt lại" }).last().click();
    await page.getByRole("dialog").getByRole("button", { name: "Đặt lại" }).click();
    await expect(sw).toHaveAttribute("aria-checked", "false");
    expect((await fake.state()).settings.requireProxy).toBe(false);
  });
});
