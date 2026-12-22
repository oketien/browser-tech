import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-fp-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const fp = await import("../fingerprint.js");
const launch = await import("../launch.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const chromeWin = () => ({
  os: "Windows",
  navigator: { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/158.0.0.0", platform: "Win32", hardwareConcurrency: 8, deviceMemory: 8, languages: ["en-US"] },
  screen: { width: 1920, height: 1080 },
  window: { outerWidth: 1900, outerHeight: 1000 },
  webgl: { renderer: "ANGLE (NVIDIA)" },
  allFonts: ["Arial"],
  voices: ["a"],
});

describe("carryOver", () => {
  it("keeps the chosen parts when the OS matches", () => {
    const old = chromeWin();
    const fresh = { ...chromeWin(), navigator: { ...chromeWin().navigator, hardwareConcurrency: 4, deviceMemory: 4 }, screen: { width: 1366, height: 768 }, allFonts: ["Tahoma"] };
    const kept = fp.carryOver(fresh, old, ["screen", "hardware", "nonsense"]);
    assert.deepEqual(kept, ["screen", "hardware"]);
    assert.equal(fresh.screen.width, 1920);
    assert.equal(fresh.navigator.hardwareConcurrency, 8);
    assert.equal(fresh.navigator.deviceMemory, 8);
    assert.deepEqual(fresh.allFonts, ["Tahoma"], "fonts were not asked for");
  });
  it("keeps nothing across operating systems or presets", () => {
    const linux = { ...chromeWin(), os: "Linux", navigator: { ...chromeWin().navigator, platform: "Linux x86_64" } };
    assert.deepEqual(fp.carryOver(linux, chromeWin(), ["screen"]), []);
    assert.deepEqual(fp.carryOver({ $preset: {} }, chromeWin(), ["screen"]), []);
  });
});

describe("presets", () => {
  it("lists Camoucat's real devices by OS", () => {
    const all = fp.presets({});
    const win = fp.presets({ os: "windows" });
    assert.ok(win.length > 50);
    assert.ok(all.length > win.length);
    assert.ok(win.every((p) => p.os === "windows" && p.userAgent.includes("Firefox")));
  });
  it("summarizes a preset record", () => {
    const one = fp.presets({ os: "linux" })[0];
    const s = fp.summarize("camoucat", { $preset: { navigator: { userAgent: one.userAgent, platform: "Linux x86_64", hardwareConcurrency: 4 }, screen: { width: 1920, height: 1080 } } }, 10);
    assert.equal(s.os, "linux");
    assert.equal(s.preset, true);
    assert.equal(s.screen.width, 1920);
  });
});

describe("check", () => {
  const dir = path.join(dataDir, "profiles", "x");
  fs.mkdirSync(dir, { recursive: true });
  it("reports a missing fingerprint", async () => {
    const r = await fp.check({ engine: "camouwolf", dir: path.join(dataDir, "profiles", "none") });
    assert.equal(r.issues[0].code, "no_fingerprint");
  });
  it("catches a Chrome fingerprint on Camoucat and a bad zone", async () => {
    fs.writeFileSync(path.join(dir, "fingerprint.json"), JSON.stringify(chromeWin()));
    const r = await fp.check({ engine: "camoucat", dir, os: "linux", timezone: "Mars/Olympus" });
    const codes = r.issues.map((i) => i.code);
    assert.ok(codes.includes("engine_mismatch"));
    assert.ok(codes.includes("os_mismatch"));
    assert.ok(codes.includes("bad_timezone"));
  });
  // Camouwolf can claim Windows on Windows and Linux hosts, not on a Mac.
  const windowsAllowed = fp.osTargets().camouwolf.includes("windows");
  it("passes a consistent profile", { skip: !windowsAllowed && "Camouwolf cannot claim Windows on this host" }, async () => {
    const r = await fp.check({ engine: "camouwolf", dir, os: "windows", timezone: "Asia/Ho_Chi_Minh", locale: "en-US" });
    assert.deepEqual(r.issues.filter((i) => i.level === "error"), []);
  });
  it("refuses a Windows identity where Camouwolf cannot claim one", { skip: windowsAllowed && "Camouwolf can claim Windows on this host" }, async () => {
    const r = await fp.check({ engine: "camouwolf", dir, os: "windows", timezone: "Asia/Ho_Chi_Minh", locale: "en-US" });
    assert.deepEqual(r.issues.filter((i) => i.level === "error").map((i) => i.code), ["os_not_allowed"]);
  });
  it("refuses folders outside the data dir", async () => {
    await assert.rejects(fp.check({ engine: "camouwolf", dir: os.tmpdir() }), /outside/);
  });
});

describe("properties", () => {
  it("falls back to the packaged Camouwolf list", () => {
    const list = fp.properties({ engine: "camouwolf" });
    assert.ok(list.some((p) => p.property === "navigator.hardwareConcurrency" && p.type === "uint"));
  });
});

describe("safeUrl", () => {
  it("adds https to a bare host and refuses scripts", () => {
    assert.equal(launch.safeUrl("example.com/a"), "https://example.com/a");
    assert.equal(launch.safeUrl(" https://x.org "), "https://x.org");
    assert.throws(() => launch.safeUrl("javascript:alert(1)"));
    assert.throws(() => launch.safeUrl("data:text/html,hi"));
    assert.throws(() => launch.safeUrl("not a url"));
  });
});
