import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { markCleanExit } from "../launch.js";

describe("launch", () => {
  it("starts a Chromium profile as if it had closed cleanly, keeping its other prefs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-launch-"));
    try {
      markCleanExit(dir); // no Preferences yet: nothing to do, no error
      fs.mkdirSync(path.join(dir, "Default"));
      const file = path.join(dir, "Default", "Preferences");
      fs.writeFileSync(file, JSON.stringify({ profile: { exit_type: "Crashed", exited_cleanly: false, name: "Người 1" }, intl: { accept_languages: "vi" } }));
      markCleanExit(dir);
      const prefs = JSON.parse(fs.readFileSync(file, "utf8"));
      assert.deepEqual(prefs.profile, { exit_type: "Normal", exited_cleanly: true, name: "Người 1" });
      assert.deepEqual(prefs.intl, { accept_languages: "vi" });
      fs.writeFileSync(file, "{broken");
      markCleanExit(dir); // unreadable: left alone
      assert.equal(fs.readFileSync(file, "utf8"), "{broken");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
