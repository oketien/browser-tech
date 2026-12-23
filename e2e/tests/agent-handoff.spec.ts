import type { Page } from "@playwright/test";
import type { Chat, Handoff, Question } from "../../src/lib/agent";
import { expect, type FakeBackend, goTo, openApp, profileRow, test } from "../fixtures";

// The user in the AI agent's loop: the question box, the take-over bar, the
// marks on the profile list and the notice that calls the user to a chat.

const AT = "2026-12-01T08:00:00Z";
const LATER = new Date(Date.now() + 9 * 60_000).toISOString();

const chat: Chat = {
  id: "c1",
  title: "Đăng nhập Shop A",
  updatedAt: AT,
  createdAt: AT,
  state: "running",
  taskId: null,
  taskName: null,
  model: "claude-opus-5-5",
  provider: "anthropic",
  profiles: null,
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  error: null,
  result: "",
  outputTable: null,
  turns: 1,
  log: [
    { kind: "user", text: "Đăng nhập Shop A giúp tôi", at: AT },
    { kind: "tool", text: "Page: Login", at: AT, tool: "start_profile", input: { profile: "Shop A" }, ok: true, ms: 900 },
    { kind: "question", text: "Dùng tài khoản nào?", at: AT, callId: "call_2_0", input: { choices: ["Công việc", "Cá nhân"], questionId: "q1" } },
  ],
};

/** What the app says is open now: the fake keeps it, the window hears it. */
async function setHandoff(page: Page, fake: FakeBackend, h: Handoff) {
  await page.evaluate((x) => {
    window.__fake.state.handoff = x;
  }, h);
  await fake.emit("agent://handoff", h);
}

const question: Question = { id: "q1", chatId: "c1", callId: "call_2_0", chatTitle: chat.title, text: "Dùng tài khoản nào?", choices: ["Công việc", "Cá nhân"], askedAt: AT, expiresAt: LATER };

test.describe("an agent chat that waits for the user", () => {
  test.use({
    fakeOptions: {
      profiles: [{ id: "p1", name: "Shop A", run: { state: "running", startedAt: Date.now() }, running: true }],
      chats: [chat],
      handoff: { questions: [question], holds: [], driving: { c1: ["p1"] } },
    },
  });

  test("answers the agent's question with a choice", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Tự động hóa");
    await page.getByRole("button", { name: "Trợ lý AI", exact: true }).click();
    const box = page.getByRole("region", { name: "Trợ lý cần bạn trả lời" });
    await expect(box).toContainText("Dùng tài khoản nào?");
    await expect(box).toContainText(/còn (9|10) phút/);
    await expect(page.getByText("Trợ lý đang chờ bạn trả lời.")).toBeVisible();
    await box.getByRole("button", { name: "Cá nhân" }).click();
    await expect(box).toBeHidden();
    const calls = await fake.calls("agent_answer");
    expect(calls.map((c) => c.args)).toEqual([{ questionId: "q1", answer: "Cá nhân", dismiss: false }]);
    // The log keeps the question with the answer.
    await expect(page.getByText("Bạn trả lời:")).toBeVisible();
  });

  test("a typed answer, then skipping a question", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Tự động hóa");
    await page.getByRole("button", { name: "Trợ lý AI", exact: true }).click();
    const box = page.getByRole("region", { name: "Trợ lý cần bạn trả lời" });
    await box.getByRole("textbox", { name: "Câu trả lời của bạn…" }).fill("Tài khoản phụ");
    await box.getByRole("textbox").press("Enter");
    await expect(box).toBeHidden();
    expect((await fake.calls("agent_answer")).at(-1)?.args).toEqual({ questionId: "q1", answer: "Tài khoản phụ", dismiss: false });

    await setHandoff(page, fake, { questions: [{ ...question, id: "q2", callId: "call_3_0", text: "Gửi đơn luôn?" }], holds: [], driving: { c1: ["p1"] } });
    await expect(box).toContainText("Gửi đơn luôn?");
    await fake.failNext("agent_answer", "[question_gone] the question is no longer waiting for an answer");
    await box.getByRole("button", { name: "Bỏ qua" }).click();
    await expect(page.getByText("Câu hỏi này không còn chờ trả lời", { exact: false })).toBeVisible();
    await box.getByRole("button", { name: "Bỏ qua" }).click();
    await expect(box).toBeHidden();
    expect((await fake.calls("agent_answer")).at(-1)?.args).toEqual({ questionId: "q2", answer: null, dismiss: true });
  });

  test("takes control of the agent's profile and gives it back with a note", async ({ page, fake }) => {
    await openApp(page);
    await goTo(page, "Tự động hóa");
    await page.getByRole("button", { name: "Trợ lý AI", exact: true }).click();
    await page.getByRole("button", { name: "Giành quyền điều khiển “Shop A”" }).click();
    expect((await fake.calls("agent_take_over")).map((c) => c.args)).toEqual([{ profileId: "p1", chatId: "c1", reason: null }]);
    const bar = page.getByRole("region", { name: "Bạn đang điều khiển “Shop A”" });
    await expect(bar).toBeVisible();
    await expect(bar).toContainText("Trợ lý sẽ dừng trước thao tác tiếp theo trên profile này");
    await bar.getByRole("button", { name: "Hiện cửa sổ" }).click();
    expect((await fake.calls("agent_show_profile")).map((c) => c.args)).toEqual([{ profileId: "p1" }]);

    // The engine says the agent now waits for the profile.
    const hold = (await fake.state()).handoff.holds[0];
    await setHandoff(page, fake, { questions: [], holds: [{ ...hold, waiting: true }], driving: { c1: ["p1"] } });
    await expect(bar).toContainText("Trợ lý đang chờ bạn trả quyền điều khiển.");

    await bar.getByRole("textbox", { name: "Ghi chú cho trợ lý (không bắt buộc)" }).fill("Đã đăng nhập, đừng lưu thẻ");
    await bar.getByRole("button", { name: "Trả quyền điều khiển" }).click();
    expect((await fake.calls("agent_return_control")).map((c) => c.args)).toEqual([{ profileId: "p1", note: "Đã đăng nhập, đừng lưu thẻ" }]);
    await expect(bar).toBeHidden();
    await expect(page.getByRole("button", { name: "Giành quyền điều khiển “Shop A”" })).toBeVisible();
  });

  test("the profile list marks a profile the user has, and its panel gives it back", async ({ page, fake }) => {
    await openApp(page);
    await fake.emit("agent://handoff", {
      questions: [],
      holds: [{ id: "h9", profileId: "p1", profileName: "Shop A", by: "agent", source: "agent", reason: "Giải captcha rồi đăng nhập", since: AT, chatId: "c1", chats: ["c1"], waiting: true }],
      driving: { c1: ["p1"] },
    });
    const row = profileRow(page, "Shop A");
    await expect(row.locator("[data-handoff]")).toHaveText("AI đang chờ bạn");
    await row.click();
    const bar = page.getByRole("region", { name: "Bạn đang điều khiển “Shop A”" });
    await expect(bar).toContainText("Trợ lý nhờ bạn: Giải captcha rồi đăng nhập");
    await bar.getByRole("button", { name: "Trả quyền điều khiển" }).click();
    // The fake knows no such hold: the app's error shows, nothing breaks.
    await expect(page.getByText("Không ai đang giữ quyền điều khiển profile này.")).toBeVisible();
    await setHandoff(page, fake, { questions: [], holds: [], driving: {} });
    await expect(row.locator("[data-handoff]")).toHaveCount(0);
    // Taken from the panel, for every agent using it.
    await page.getByRole("button", { name: "Giành quyền điều khiển", exact: true }).click();
    expect((await fake.calls("agent_take_over")).map((c) => c.args)).toEqual([{ profileId: "p1", chatId: null, reason: null }]);
    await expect(row.locator("[data-handoff]")).toHaveText("Bạn điều khiển");
  });

  test("a question while the user is elsewhere calls them to the chat", async ({ page, fake }) => {
    await openApp(page);
    await fake.emit("agent://handoff", { questions: [], holds: [], driving: { c1: ["p1"] } });
    await expect(page.getByText("Trợ lý AI đang hỏi bạn")).toHaveCount(0);
    await fake.emit("agent://handoff", { questions: [question], holds: [], driving: { c1: ["p1"] } });
    const toast = page.getByText("Trợ lý AI đang hỏi bạn trong “Đăng nhập Shop A”.");
    await expect(toast).toBeVisible();
    await page.getByRole("button", { name: "Mở", exact: true }).click();
    await expect(page.getByRole("region", { name: "Trợ lý cần bạn trả lời" })).toContainText("Dùng tài khoản nào?");
  });
});
