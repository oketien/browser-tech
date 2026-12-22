// A hung browser (PLAN 43: "theo dõi trạng thái đang chạy, khôi phục khi trình
// duyệt bị treo"): the browser is frozen with SIGSTOP; the app must show it as
// not responding (state, notice, history), see it come back after SIGCONT,
// and still close it.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { startApp, waitUntil } from "./harness.mjs";
import { browserPids, events, listen, mainBrowserPid, startAppRetry, waitClosed } from "./fingerprint-helpers.mjs";

let app;

before(async () => {
  app = await startAppRetry(startApp, { name: "fingerprint-hang" });
  await listen(app, ["profiles://notice"]);
});

after(async () => {
  await app?.stop();
});

describe("fingerprint-hang", () => {
  it("camoucat: a frozen browser shows as not responding, then running again, and closes", { timeout: 400_000 }, async () => {
    const p = await app.createProfile({ engine: "camoucat", os: "linux" });
    await app.api("POST", `/api/v1/profiles/${p.id}/start`, {});
    const pid = mainBrowserPid(app, p.id);
    assert.ok(pid, "the browser's main process");
    const t = Date.now();
    process.kill(pid, "SIGSTOP");
    let state;
    try {
      await waitUntil(async () => {
        state = (await app.profile(p.id)).run?.state;
        return state === "unresponsive";
      }, "the profile to show as not responding", 120_000, 1000);
      const seenAfter = Date.now() - t;
      const notices = (await events(app, "profiles://notice")).filter((e) => e.payload?.id === p.id).map((e) => e.payload.kind);
      assert.ok(notices.includes("unresponsive"), `an unresponsive notice: ${JSON.stringify(notices)}`);
      const h = await app.invoke("profiles_history", { id: p.id, limit: 5 });
      assert.equal(h[0]?.kind, "unresponsive", JSON.stringify(h.slice(0, 2)));
      console.log(`# not responding seen after ${seenAfter} ms`);
    } finally {
      process.kill(pid, "SIGCONT");
    }
    await waitUntil(async () => (await app.profile(p.id)).run?.state === "running", "the profile to run again", 90_000, 1000);
    await app.stopProfile(p.id);
    await waitClosed(app, p.id, 30_000);
    assert.equal(browserPids(app, p.id).length, 0, "no browser left");
  });
});
