import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { applyFonts, extrasOf, firefoxPrefs, fontsOf, iccBytes, iccOf } from "../extras.js";
import * as launch from "../launch.js";

describe("a profile's own switches and prefs", () => {
  it("keeps harmless switches and drops what the app owns or what bypasses the proxy", () => {
    const e = extrasOf(
      [
        "--lang=fr",
        "  --force-dark-mode ",
        "--proxy-server=socks5://1.2.3.4:1080",
        "--no-proxy-server",
        "--user-data-dir=/tmp/x",
        "-profile",
        "--remote-debugging-port=9222",
        "--headless=new",
        "--force-webrtc-ip-handling-policy=default",
        "--host-resolver-rules=MAP * 1.2.3.4",
        "--load-extension=/tmp/ext",
        "-marionette",
        "https://example.com",
        "",
        42,
      ],
      null,
    );
    assert.deepEqual(e.args, ["--lang=fr", "--force-dark-mode"]);
    assert.deepEqual(e.dropped, [
      "--proxy-server=socks5://1.2.3.4:1080",
      "--no-proxy-server",
      "--user-data-dir=/tmp/x",
      "-profile",
      "--remote-debugging-port=9222",
      "--headless=new",
      "--force-webrtc-ip-handling-policy=default",
      "--host-resolver-rules=MAP * 1.2.3.4",
      "--load-extension=/tmp/ext",
      "-marionette",
      "https://example.com",
    ]);
  });

  it("drops prefs that steer the proxy, DNS or WebRTC", () => {
    const e = extrasOf(null, {
      "ui.systemUsesDarkTheme": 1,
      "browser.startup.page": 3,
      "network.proxy.type": 0,
      "network.trr.mode": 5,
      "media.peerconnection.enabled": true,
      "webrtc.ip_handling_policy": "default",
      "proxy.mode": "direct",
      "intl.accept_languages": "fr",
      "browser.theme": { color_scheme: 2 },
    });
    assert.deepEqual(e.prefs, {
      "ui.systemUsesDarkTheme": 1,
      "browser.startup.page": 3,
      "intl.accept_languages": "fr",
      "browser.theme": { color_scheme: 2 },
    });
    assert.deepEqual(e.dropped.sort(), ["media.peerconnection.enabled", "network.proxy.type", "network.trr.mode", "proxy.mode", "webrtc.ip_handling_policy"]);
  });

  it("drops and lists every pref the app sets from its own settings", () => {
    for (const engine of ["camouwolf", "camoucat"] as const) {
      const own = launch.prefsFor(engine, { geolocation: "block", askDownload: true, doh: "https://dns.example/dns-query" }, "/tmp/downloads");
      const keys = [...Object.keys(own), "signon.autofillForms"];
      const e = extrasOf(null, Object.fromEntries(keys.map((k) => [k, 1])));
      assert.deepEqual(e.prefs, {}, engine);
      assert.deepEqual(e.dropped.sort(), [...keys].sort(), engine);
    }
    assert.deepEqual(extrasOf(null, { "browser.download.start_downloads_in_tmp_dir": true }).dropped, []);
  });

  it("ignores anything but a list and an object", () => {
    assert.deepEqual(extrasOf("--lang=fr", ["a"]), { args: [], prefs: {}, dropped: [] });
  });

  it("gives Firefox only flat prefs", () => {
    const f = firefoxPrefs({ a: 1, b: "x", c: true, d: { e: 1 }, n: null });
    assert.deepEqual(f.prefs, { a: 1, b: "x", c: true });
    assert.deepEqual(f.dropped, ["d", "n"]);
  });
});

function icc(len: number, declared = len): Uint8Array {
  const b = new Uint8Array(len);
  new DataView(b.buffer).setUint32(0, declared);
  b.set([0x61, 0x63, 0x73, 0x70], 36);
  return b;
}
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");

describe("fonts", () => {
  it("reads the list, trimmed and each once", () => {
    assert.deepEqual(fontsOf({ list: [" Roboto ", "roboto", "", 3, "Ubuntu"], only: true }), { list: ["Roboto", "Ubuntu"], only: true });
    assert.equal(fontsOf({ list: [] }), null);
    assert.equal(fontsOf(null), null);
  });

  it("adds Camoucat's fonts to the kept list rather than replacing it", () => {
    const opts: Record<string, unknown> = { config: { fonts: ["Arial", "Tahoma"], "screen.width": 1 } };
    assert.equal(applyFonts("camoucat", opts, { list: ["Roboto", "Arial"], only: false }), null);
    assert.deepEqual(opts.config, { fonts: ["Arial", "Tahoma", "Roboto"], "screen.width": 1 });
    assert.equal(opts.fonts, undefined);
  });

  it("leaves Camoucat's list alone when it is not known", () => {
    const opts: Record<string, unknown> = { config: {} };
    assert.match(applyFonts("camoucat", opts, { list: ["Roboto"], only: false }) ?? "", /left out/);
    assert.deepEqual(opts.config, {});
  });

  it("makes only these fonts Camoucat's list, without camoucore's custom_fonts_only", () => {
    const only: Record<string, unknown> = { config: { fonts: ["Arial", "Tahoma"] } };
    applyFonts("camoucat", only, { list: ["Calibri", "Arial"], only: true });
    assert.deepEqual(only.config, { fonts: ["Calibri", "Arial"] });
    assert.equal(only.fonts, undefined);
    assert.equal(only.custom_fonts_only, undefined);
  });

  it("gives Camouwolf none", () => {
    const wolf: Record<string, unknown> = { config: { a: 1 } };
    assert.equal(applyFonts("camouwolf", wolf, { list: ["Roboto"], only: true }), null);
    assert.deepEqual(wolf, { config: { a: 1 } });
  });
});

describe("ICC profile", () => {
  it("takes an ICC profile, cut to its declared size", () => {
    assert.equal(iccOf(b64(icc(300)))?.length, 300);
    assert.equal(iccOf(b64(icc(300, 200)))?.length, 200);
  });

  it("refuses what is not one", () => {
    assert.equal(iccOf(b64(new Uint8Array(300))), null);
    assert.equal(iccOf(b64(icc(300, 400))), null);
    assert.equal(iccOf(b64(icc(100))), null);
    assert.equal(iccOf("%%%"), null);
    assert.equal(iccOf(""), null);
    assert.equal(iccBytes(icc(600 * 1024)), null);
  });
});
