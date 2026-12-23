import { expect, openApp, test } from "../fixtures";

// Import from a browser on this computer with its saved passwords (PLAN M2):
// the checkbox, what the app is asked for, and the result line with the
// reasons some passwords were skipped.

test.use({ fakeOptions: { profiles: [{ name: "Existing" }] } });

async function openImport(page: import("@playwright/test").Page) {
  await openApp(page);
  await page.getByRole("button", { name: "Thêm", exact: true }).first().click();
  await page.getByRole("menuitem", { name: "Nhập từ trình duyệt hoặc công cụ khác…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Person 1")).toBeVisible();
  return dialog;
}

test("imports saved passwords and shows what came across and what was skipped", async ({ page, fake }) => {
  const dialog = await openImport(page);
  await expect(dialog.getByText("cookie · bookmark · mật khẩu")).toBeVisible();
  const passwords = dialog.getByRole("checkbox", { name: "Mật khẩu đã lưu" });
  await expect(passwords).not.toBeChecked();
  await passwords.check();
  await expect(dialog.getByText(/ghi thẳng vào profile mới/)).toBeVisible();
  await dialog.getByText("Person 1").click();
  await dialog.getByRole("button", { name: /Nhập 1/ }).click();

  await expect(dialog.getByText("Kết quả nhập")).toBeVisible();
  const line = dialog.getByTestId("import-result-logins");
  await expect(line).toContainText("Mật khẩu: đã nhập 5, bỏ qua 2");
  await expect(line).toContainText("1 bị Chrome khóa theo ứng dụng (v20)");
  await expect(line).toContainText("1 vì keyring đang khóa");
  const [call] = await fake.calls("profiles_import_browsers");
  expect(call.args.input).toMatchObject({ keys: ["chrome|/home/test/.config/google-chrome|Default"], cookies: true, bookmarks: true, logins: true });
  await dialog.getByRole("button", { name: "Đóng" }).click();
  await expect(dialog).toBeHidden();
});

test("without saved passwords the dialog closes as before", async ({ page, fake }) => {
  const dialog = await openImport(page);
  await dialog.getByText("Person 1").click();
  await dialog.getByRole("button", { name: /Nhập 1/ }).click();
  await expect(dialog).toBeHidden();
  const [call] = await fake.calls("profiles_import_browsers");
  expect(call.args.input).toMatchObject({ logins: false });
});
