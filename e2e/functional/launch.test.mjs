// Open a real Camoucat and a real Camouwolf profile and check, inside the
// browser, that the fingerprint the profile keeps is the one the page sees.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { startApp, webServer } from "./harness.mjs";

let app;
let web;

before(async () => {
  app = await startApp({ name: "launch" });
  web = await webServer();
});

after(async () => {
  await web?.close();
  await app?.stop();
});

for (const engine of ["camoucat", "camouwolf"]) {
  describe(`a ${engine} profile`, { timeout: 300_000 }, () => {
    it("opens, shows its fingerprint to pages, and closes", async () => {
      const p = await app.createProfile({ name: `Launch ${engine}`, engine });
      const { browser, page } = await app.launch(p.id);
      try {
        // A path of its own: both profiles load from one server, and the
        // request to check is this profile's, not the first one it served.
        const route = `/hello-${engine}`;
        await page.goto(`${web.url}${route}`);
        assert.equal(await page.title(), "Test page");
        const seen = await page.evaluate(() => ({ ua: navigator.userAgent, w: screen.width, h: screen.height }));
        assert.equal(seen.ua, p.fingerprint.userAgent, "navigator.userAgent in the page");
        const hit = web.requests.find((r) => r.url === route);
        assert.equal(hit?.headers["user-agent"], p.fingerprint.userAgent, "the User-Agent header the page was requested with");
        assert.equal((await app.profile(p.id)).running, true);
      } catch (e) {
        await app.screenshot(`${engine}-open`);
        throw new Error(`${e.message}\n${app.logs()}`);
      } finally {
        await browser.close().catch(() => {});
      }
      await app.stopProfile(p.id);
    });
  });
}
