// Outside clients: what the engine leaves behind when it serves a browser.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("only the app's entries leave Playwright's server list", { skip: process.platform !== "linux" }, async () => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), "camou-reg-"));
  const before = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cache;
  try {
    const dir = path.join(cache, "ms-playwright", "b");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "browser@ours"), JSON.stringify({ title: "camou-manager:1111", browser: { launchOptions: { env: { CAMOU_CONFIG: "secret" } } } }));
    fs.writeFileSync(path.join(dir, "browser@theirs"), JSON.stringify({ title: "someone else's", endpoint: "ws://x" }));
    fs.writeFileSync(path.join(dir, "browser@broken"), "{half");
    const { forgetServed } = await import("../launch.js");
    assert.equal(forgetServed(), 1);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["browser@broken", "browser@theirs"]);
    assert.equal(forgetServed(), 0);
  } finally {
    if (before === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = before;
    fs.rmSync(cache, { recursive: true, force: true });
  }
});

test("the Playwright version clients must match is known", async () => {
  const { PLAYWRIGHT_VERSION } = await import("../launch.js");
  assert.match(PLAYWRIGHT_VERSION, /^1\.\d+\.\d+/);
});
