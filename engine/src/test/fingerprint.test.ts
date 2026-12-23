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

const hostOs = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
/** A record (Chrome) for an OS other than this computer's, and one for its own. */
const chromeOn = (target: "windows" | "linux") =>
  target === "windows" ? chromeWin() : { ...chromeWin(), os: "Linux", navigator: { ...chromeWin().navigator, userAgent: "Mozilla/5.0 (X11; Linux x86_64) Chrome/158.0.0.0", platform: "Linux x86_64" } };
const identity = {
  config: { "navigator.hardwareConcurrency": 6, "navigator.deviceMemory": 8, "screen.width": 1280, "screen.height": 800, "window.outerWidth": 1280 },
  canvasToken: "0123456789abcdef0123456789abcdef",
};

describe("the kept identity ($identity in fingerprint.json)", () => {
  it("is split off: camoucore never sees it (the record seeds what it draws)", () => {
    const raw = { ...chromeWin(), $identity: identity };
    const { record, identity: kept } = fp.splitRecord(raw);
    assert.equal("$identity" in record, false);
    assert.deepEqual(kept, identity);
    const opts = fp.identityOptions("camouwolf", raw, {});
    assert.equal("$identity" in (opts.fingerprint as object), false);
    assert.deepEqual(fp.splitRecord(chromeWin()).identity, null);
  });
  it("goes to camoucore as the caller's config, with the cores pinned", () => {
    const opts = fp.identityOptions("camouwolf", { ...chromeOn("linux"), $identity: identity }, { canvasNoise: false });
    assert.equal(opts.pin_cpu_cores, true);
    assert.equal(opts.canvas_noise, false);
    const config = opts.config as Record<string, unknown>;
    assert.equal(config["navigator.hardwareConcurrency"], 6);
    assert.equal(config["navigator.deviceMemory"], 8);
    assert.equal(config["screen.width"], 1280);
    assert.equal("canvas:farblingToken" in config, false, "no noise: no token");
  });
  it("gives Camouwolf the profile's canvas token whenever it farbles", () => {
    const other = hostOs === "windows" ? "linux" : "windows";
    const token = (rec: Record<string, unknown>, canvasNoise: unknown) =>
      (fp.identityOptions("camouwolf", { ...rec, $identity: identity }, { canvasNoise }).config as Record<string, unknown>)["canvas:farblingToken"];
    assert.equal(token(chromeOn(other), null), identity.canvasToken, "auto, another OS");
    assert.equal(token(chromeOn(other), true), identity.canvasToken, "on");
    assert.equal(token(chromeOn(other), false), undefined, "off");
    if (hostOs !== "macos") assert.equal(token(chromeOn(hostOs as "linux" | "windows"), null), undefined, "auto, this computer's OS");
    assert.equal((fp.identityOptions("camoucat", { ...chromeWin(), $identity: identity }, { canvasNoise: true }).config as object)["canvas:farblingToken" as never], undefined);
  });
  it("names a language for Camouwolf, which would otherwise speak this computer's", () => {
    assert.equal(fp.identityOptions("camouwolf", chromeWin(), {}).locale, "en-US");
    assert.equal(fp.identityOptions("camouwolf", chromeWin(), { geoip: true }).locale, undefined, "the IP decides");
    assert.deepEqual(fp.identityOptions("camouwolf", chromeWin(), { locale: "vi-VN, vi, en-US" }).locale, ["vi-VN", "vi", "en-US"]);
    assert.equal(fp.identityOptions("camoucat", chromeWin(), {}).locale, undefined, "Firefox speaks en-US by itself");
    assert.equal(fp.identityOptions("camoucat", chromeWin(), { locale: "fr-FR" }).locale, "fr-FR");
  });
  it("a regenerate keeps only the kept groups' values", () => {
    const old = {
      ...chromeWin(),
      $identity: { config: { ...identity.config, "webGl:vendor": "Intel", "webGl:renderer": "Intel HD", "cpu:manufacturer": "intel" }, canvasToken: "x" },
    };
    assert.deepEqual(fp.keptIdentity(old, ["gpu"]), { config: { "webGl:vendor": "Intel", "webGl:renderer": "Intel HD" } });
    assert.deepEqual(Object.keys(fp.keptIdentity(old, ["screen"])!.config).sort(), ["screen.height", "screen.width", "window.outerWidth"]);
    assert.deepEqual(Object.keys(fp.keptIdentity(old, ["hardware"])!.config).sort(), ["cpu:manufacturer", "navigator.deviceMemory", "navigator.hardwareConcurrency"]);
    assert.equal(fp.keptIdentity(old, ["fonts"]), null);
    assert.equal(fp.keptIdentity(chromeWin(), ["gpu"]), null);
    // Camoucat's drawn lists: camoucore draws them from a seed of the whole
    // record, so a new record would get others.
    const drawn = { ...old, $identity: { config: { ...old.$identity.config, fonts: ["Arial"], voices: [{ name: "Microsoft David" }], "voices:speechd": "grid" } } };
    assert.deepEqual(fp.keptIdentity(drawn, ["fonts"]), { config: { fonts: ["Arial"] } });
    assert.deepEqual(Object.keys(fp.keptIdentity(drawn, ["voices"])!.config).sort(), ["voices", "voices:speechd"]);
    const fresh: Record<string, unknown> = chromeWin();
    fp.carryOver(fresh, old, ["screen", "gpu"]);
    assert.equal("$identity" in fresh, false, "the old identity is not copied into the new record");
  });
  it("summarize reads the record, not the kept identity", () => {
    const s = fp.summarize("camouwolf", { ...chromeWin(), $identity: identity }, 10);
    assert.equal(s.cores, 8);
    assert.equal(s.screen.width, 1920);
  });
});

describe("summarizeLaunch: what a launch presents, from its options", () => {
  const catBuilt = (config: Record<string, unknown>, prefs: Record<string, unknown> = {}) => ({
    executablePath: "/x/camoucat",
    env: { CAMOU_CONFIG_1: JSON.stringify(config) },
    firefoxUserPrefs: prefs,
  });
  const base = {
    "navigator.userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:159.0) Gecko/20100101 Firefox/159.0",
    "navigator.platform": "Win32",
    "navigator.hardwareConcurrency": 4,
    "screen.width": 1280,
    "screen.height": 800,
    "window.outerWidth": 1280,
    "window.outerHeight": 760,
    "webGl:vendor": "Google Inc. (Intel)",
    "webGl:renderer": "ANGLE (Intel, Intel(R) HD Graphics Direct3D11 vs_5_0 ps_5_0), or similar",
  };
  it("reads the config the browser gets", () => {
    const s = fp.summarizeLaunch("camoucat", catBuilt(base), 5);
    assert.equal(s.userAgent, base["navigator.userAgent"]);
    assert.equal(s.os, "windows");
    assert.equal(s.cores, 4);
    assert.equal(s.memory, null, "Firefox has no navigator.deviceMemory");
    assert.deepEqual(s.screen, { width: 1280, height: 800 });
    assert.deepEqual(s.window, { width: 1280, height: 760 });
    assert.equal(s.gpu.renderer, base["webGl:renderer"]);
  });
  it("gives Firefox's languages: the list set, the locale and its language, or en-US", () => {
    assert.deepEqual(fp.summarizeLaunch("camoucat", catBuilt(base), 0).languages, ["en-US", "en"]);
    assert.deepEqual(fp.summarizeLaunch("camoucat", catBuilt({ ...base, "locale:language": "fr", "locale:region": "FR" }), 0).languages, ["fr-FR", "fr"]);
    assert.deepEqual(fp.summarizeLaunch("camoucat", catBuilt({ ...base, "locale:all": "vi-VN, vi, en-US" }), 0).languages, ["vi-VN", "vi", "en-US"]);
  });
  it("gives the pixel ratio Firefox reports: 60 app units over a whole number per device pixel", () => {
    // Seen in a page: a screen fitted at 1.75 reads 1.7647058823529411.
    assert.equal(fp.summarizeLaunch("camoucat", catBuilt({ ...base, "window.devicePixelRatio": 1.75 }), 0).devicePixelRatio, 60 / 34);
    for (const exact of [1, 1.25, 1.5, 2, 3]) assert.equal(fp.firefoxPixelRatio(exact), exact);
    assert.equal(fp.summarizeLaunch("camoucat", catBuilt(base), 0).devicePixelRatio, null);
    // Chromium reports the ratio as set.
    const wolf = { executablePath: "/x/chrome", env: { CAMOU_CONFIG_1: JSON.stringify({ ...base, "window.devicePixelRatio": 1.75 }) }, args: [] };
    assert.equal(fp.summarizeLaunch("camouwolf", wolf, 0).devicePixelRatio, 1.75);
  });
  it("shows no GPU when WebGL is blocked", () => {
    assert.deepEqual(fp.summarizeLaunch("camoucat", catBuilt(base, { "webgl.disabled": true }), 0).gpu, { vendor: "", renderer: "" });
  });
  it("reads Camouwolf's languages from --accept-lang", () => {
    const built = { executablePath: "/x/chrome", env: { CAMOU_CONFIG_1: JSON.stringify({ ...base, "navigator.deviceMemory": 8 }) }, args: ["--accept-lang=en-US,en"] };
    const s = fp.summarizeLaunch("camouwolf", built, 0);
    assert.deepEqual(s.languages, ["en-US", "en"]);
    assert.equal(s.memory, 8);
  });
});

describe("withinBounds", () => {
  it("checks a drawn screen against the limits", () => {
    const b = { minWidth: 1024, maxWidth: 1280, minHeight: 720, maxHeight: 800 };
    assert.equal(fp.withinBounds({ screen: { width: 1280, height: 800 } }, b), true);
    assert.equal(fp.withinBounds({ screen: { width: 1366, height: 768 } }, b), false);
    assert.equal(fp.withinBounds({ screen: { width: 1280, height: 1024 } }, b), false);
    assert.equal(fp.withinBounds({ screen: { width: 3840, height: 2160 } }, null), true);
  });
});

describe("launch prefs", () => {
  it("Camoucat denies location instead of removing navigator.geolocation", () => {
    const prefs = launch.prefsFor("camoucat", { geolocation: "block" }, null);
    assert.equal(prefs["permissions.default.geo"], 2);
    assert.equal("geo.enabled" in prefs, false);
  });
  it("Camoucat with location blocked gets no position, not even the one GeoIP or an override put in its config", () => {
    // A config long enough to take two chunks, with the exit's position in it.
    const config = { "navigator.userAgent": "x".repeat(40_000), "geolocation:latitude": 35.68, "geolocation:longitude": 139.69, "geolocation:accuracy": 10, timezone: "Asia/Tokyo" };
    const blob = JSON.stringify(config);
    const built: Record<string, any> = {
      env: { PATH: "/bin", CAMOU_CONFIG_1: blob.slice(0, 32767), CAMOU_CONFIG_2: blob.slice(32767), FONTCONFIG_FILE: "/f.conf" },
      firefoxUserPrefs: { "permissions.default.geo": 1, other: true },
    };
    launch.withoutPosition(built);
    const left = fp.launchedConfig("camoucat", built);
    assert.deepEqual(Object.keys(left).filter((k) => k.startsWith("geolocation:")), []);
    assert.equal(left.timezone, "Asia/Tokyo");
    assert.equal(left["navigator.userAgent"], config["navigator.userAgent"]);
    assert.equal(built.firefoxUserPrefs["permissions.default.geo"], 2);
    assert.equal(built.firefoxUserPrefs.other, true);
    assert.deepEqual([built.env.PATH, built.env.FONTCONFIG_FILE], ["/bin", "/f.conf"]);
  });
  it("Camoucat turns Firefox's own per-launch canvas randomization off (noise off or left to camoucore)", () => {
    for (const canvasNoise of [false, null]) {
      const prefs = launch.prefsFor("camoucat", { canvasNoise }, null);
      for (const k of ["privacy.baselineFingerprintingProtection.overrides", "privacy.fingerprintingProtection.overrides"]) {
        assert.match(String(prefs[k]), /-CanvasRandomization/);
        assert.match(String(prefs[k]), /-EfficientCanvasRandomization/);
      }
    }
    // This computer's own Firefox stays as it is.
    assert.equal("privacy.fingerprintingProtection.overrides" in launch.prefsFor("camoucat", { passthrough: true }, null), false);
  });
});
