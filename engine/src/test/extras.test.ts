import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extrasOf, firefoxPrefs } from "../extras.js";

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

  it("ignores anything but a list and an object", () => {
    assert.deepEqual(extrasOf("--lang=fr", ["a"]), { args: [], prefs: {}, dropped: [] });
  });

  it("gives Firefox only flat prefs", () => {
    const f = firefoxPrefs({ a: 1, b: "x", c: true, d: { e: 1 }, n: null });
    assert.deepEqual(f.prefs, { a: 1, b: "x", c: true });
    assert.deepEqual(f.dropped, ["d", "n"]);
  });
});
