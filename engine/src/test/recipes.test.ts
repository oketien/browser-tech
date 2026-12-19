// Recipes: turning the recorder's actions into steps, and filling templates.
import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSteps, fromRecorder, render, totpNow } from "../recipes.js";

test("recorder actions become steps", () => {
  assert.deepEqual(fromRecorder({ name: "navigate", url: "https://a.vn/" }), { action: "navigate", url: "https://a.vn/" });
  assert.equal(fromRecorder({ name: "navigate", url: "about:blank" }), null);
  assert.deepEqual(fromRecorder({ name: "click", selector: "internal:role=button", button: "left", modifiers: 0, clickCount: 1 }), { action: "click", selector: "internal:role=button" });
  assert.deepEqual(fromRecorder({ name: "click", selector: "x", button: "right", modifiers: 2 | 8, clickCount: 2 }), {
    action: "click",
    selector: "x",
    button: "right",
    clickCount: 2,
    modifiers: ["ControlOrMeta", "Shift"],
  });
  assert.deepEqual(fromRecorder({ name: "fill", selector: "x", text: "hi" }), { action: "fill", selector: "x", value: "hi" });
  assert.deepEqual(fromRecorder({ name: "press", selector: "x", key: "Enter", modifiers: 1 }), { action: "press", selector: "x", key: "Alt+Enter" });
  assert.deepEqual(fromRecorder({ name: "select", selector: "s", options: ["en"] }), { action: "select", selector: "s", values: ["en"] });
  assert.deepEqual(fromRecorder({ name: "assertText", selector: "h1", text: "Hi", substring: true }), { action: "assertText", selector: "h1", text: "Hi", exact: false });
  assert.deepEqual(fromRecorder({ name: "openPage", url: "chrome://newtab/" }), { action: "newTab" });
  assert.equal(fromRecorder({ name: "assertSnapshot", selector: "x" }), null);
});

test("steps are checked before a run", () => {
  assert.equal(checkSteps([{ action: "click", selector: "x" }]).length, 1);
  assert.throws(() => checkSteps([{ action: "format-disk" }]), /unknown action/);
  assert.throws(() => checkSteps("x"), /no steps/);
});

test("templates fill variables and built-ins, and refuse unknown names", async () => {
  const now = () => Date.UTC(2026, 11, 19, 3, 4, 5);
  const ctx = { vars: { email: "a@b.vn", "profile.name": "Tài khoản A" }, totp: [], now };
  assert.equal(await render("{{ email }} / {{profile.name}}", ctx), "a@b.vn / Tài khoản A");
  assert.equal(await render("{{timestamp}}", ctx), String(now() / 1000));
  assert.equal(await render("{{now}}", ctx), "2026-12-19T03:04:05.000Z");
  assert.match(await render("{{random:3-3}}{{uuid}}", ctx), /^3[0-9a-f-]{36}$/);
  assert.equal(await render("no braces", ctx), "no braces");
  await assert.rejects(render("{{emial}}", ctx), /unknown variable \{\{emial\}\}/);
});

test("the 2FA code is the one valid now", () => {
  const w = [
    { label: "Google", code: "111111", from: 100, to: 130 },
    { label: "Google", code: "222222", from: 130, to: 160 },
    { label: "FB", code: "333333", from: 100, to: 160 },
  ];
  assert.equal(totpNow(w, "", 129), "111111");
  assert.equal(totpNow(w, "google", 131), "222222");
  assert.equal(totpNow(w, "FB", 150), "333333");
  assert.throws(() => totpNow(w, "", 500), /run out/);
  assert.throws(() => totpNow(w, "Zalo", 120), /no 2FA code named/);
});
