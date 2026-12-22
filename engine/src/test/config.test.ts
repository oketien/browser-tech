import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

// The module makes its folders when it loads, so point them somewhere first.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-config-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const { makePrivate, portableBrowserEnv } = await import("../config.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const mode = (p: string) => fs.lstatSync(p).mode & 0o7777;

describe("makePrivate", { skip: process.platform === "win32" }, () => {
  it("takes the group's and others' access away from a tree an unzip left open", () => {
    // What camoucore's unzip leaves for uBlock Origin: 0666 files in 0755 folders.
    const root = path.join(dataDir, "cache", "engine", "camouwolf", "addons", "UBO");
    fs.mkdirSync(path.join(root, "_locales", "vi"), { recursive: true });
    const files = [path.join(root, "manifest.json"), path.join(root, "_locales", "vi", "messages.json")];
    for (const f of files) {
      fs.writeFileSync(f, "{}");
      fs.chmodSync(f, 0o666);
    }
    const tool = path.join(root, "tool.sh");
    fs.writeFileSync(tool, "");
    fs.chmodSync(tool, 0o775);
    for (const d of [root, path.join(root, "_locales"), path.join(root, "_locales", "vi")]) fs.chmodSync(d, 0o755);
    const outside = path.join(dataDir, "outside.txt");
    fs.writeFileSync(outside, "");
    fs.chmodSync(outside, 0o644);
    fs.symlinkSync(outside, path.join(root, "link"));

    assert.equal(makePrivate(root), 6);
    for (const f of files) assert.equal(mode(f), 0o600, f);
    assert.equal(mode(tool), 0o700, "an owner's execute bit stays");
    for (const d of [root, path.join(root, "_locales"), path.join(root, "_locales", "vi")]) assert.equal(mode(d), 0o700, d);
    assert.equal(mode(outside), 0o644, "a symlink's target is not followed");
    assert.equal(makePrivate(root), 0, "nothing left to change");
  });

  it("is quiet about a folder that does not exist", () => {
    assert.equal(makePrivate(path.join(dataDir, "missing")), 0);
  });
});

describe("portableBrowserEnv", { skip: process.platform !== "linux" }, () => {
  it("leaves the environment alone outside portable mode", () => {
    delete process.env.CAMOU_BROWSER_HOME;
    assert.equal(portableBrowserEnv({ HOME: "/home/someone" }), null);
  });

  it("gives the browser a home in the data folder, and keeps the display and IBus of the real one", () => {
    const real = path.join(dataDir, "real-home");
    fs.mkdirSync(path.join(real, ".config", "ibus", "bus"), { recursive: true });
    fs.writeFileSync(path.join(real, ".Xauthority"), "");
    const bus = path.join(real, ".config", "ibus", "bus", "0123abcd-unix-0");
    fs.writeFileSync(bus, "# This file is created by ibus-daemon, please do not modify it.\nIBUS_ADDRESS=unix:path=/run/user/1000/ibus/socket-x\nIBUS_DAEMON_PID=42\n");
    const home = path.join(dataDir, "home");
    process.env.CAMOU_BROWSER_HOME = home;
    try {
      const env = portableBrowserEnv({ HOME: real, DISPLAY: ":5", PATH: "/usr/bin", XDG_CONFIG_HOME: "" });
      assert.ok(env);
      assert.equal(env.HOME, home);
      assert.equal(env.XDG_CONFIG_HOME, path.join(home, ".config"));
      assert.equal(env.XDG_DATA_HOME, path.join(home, ".local", "share"));
      assert.equal(env.XDG_STATE_HOME, path.join(home, ".local", "state"));
      for (const d of [env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME] as string[]) assert.ok(fs.statSync(d).isDirectory(), d);
      assert.equal(env.XAUTHORITY, path.join(real, ".Xauthority"));
      assert.equal(env.IBUS_ADDRESS, "unix:path=/run/user/1000/ibus/socket-x");
      assert.deepEqual([env.DISPLAY, env.PATH], [":5", "/usr/bin"], "the rest is passed on");
      // Values the user's session already sets are kept.
      const own = portableBrowserEnv({ HOME: real, XAUTHORITY: "/run/user/1000/xauth", IBUS_ADDRESS: "unix:abstract=x" });
      assert.deepEqual([own?.XAUTHORITY, own?.IBUS_ADDRESS], ["/run/user/1000/xauth", "unix:abstract=x"]);
    } finally {
      delete process.env.CAMOU_BROWSER_HOME;
    }
  });
});
