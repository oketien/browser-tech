// PLAN group K: the vault (89), secrets kept out of the logs (90), private
// files and the engine's refusal of paths outside its folders (91).
//
// Secrets of every kind are planted (proxy passwords, a tunnel link, a
// change-IP link, tokens, AI keys, a 2FA secret, notes, a task's Telegram
// bot token), a profile is opened through a local proxy that wants the
// password, and then the data folder, the logs, the app's console output
// and a bug report are searched for them.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { root, waitUntil, webServer } from "./harness.mjs";
import { grepTree, readZip, restartPatient, settleEngine, sleep, startAppPatient, walk } from "./app-helpers.mjs";

const rnd = (n = 12) => crypto.randomBytes(n).toString("hex");
const S = {
  profileProxyPassword: `Pp-${rnd()}`,
  libraryProxyPassword: `Lp-${rnd()}`,
  rotateUrl: `https://rotate.example.net/change?key=${rnd()}`,
  vlessId: crypto.randomUUID(),
  githubToken: `ghp_${rnd(18)}`,
  anthropicKey: `sk-ant-api03-${rnd(20)}`,
  openaiKey: `sk-proj-${rnd(20)}`,
  totpSecret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP",
  notes: `private note ${rnd()}`,
  recipeVariable: `Rv-${rnd()}`,
  recipeTyped: `Rt-${rnd()}`,
};
const telegramToken = `123456789:AA${crypto.randomBytes(24).toString("base64url").slice(0, 33)}`;
const PROXY_USER = "proxyuser";

let app;
let web;
let proxy;
let profile;

/** An HTTP proxy that wants a password and answers for "the internet" itself. */
async function fakeProxy(user, pass, upstreamPort) {
  const expected = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  const seen = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    const ok = req.headers["proxy-authorization"] === expected;
    seen.push({ method: req.method, url: req.url, ok });
    if (!ok) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="test"' });
      return res.end();
    }
    const u = new URL(req.url);
    if (u.hostname === "ip-api.com") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "success", query: "203.0.113.9", country: "Testland", countryCode: "TL", city: "Test", timezone: "Etc/UTC", isp: "Test ISP", as: "AS64500 Test", mobile: false, proxy: false, hosting: false }));
    }
    const fwd = http.request({ host: "127.0.0.1", port: upstreamPort, method: req.method, path: u.pathname + u.search, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    fwd.on("error", () => res.destroy());
    req.pipe(fwd);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  server.on("connect", (req, socket, head) => {
    const ok = req.headers["proxy-authorization"] === expected;
    seen.push({ method: "CONNECT", url: req.url, ok });
    if (!ok) return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="test"\r\n\r\n');
    const up = net.connect(upstreamPort, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("error", () => up.destroy());
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    port: server.address().port,
    seen,
    close: () =>
      new Promise((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

before(async () => {
  web = await webServer();
  proxy = await fakeProxy(PROXY_USER, S.profileProxyPassword, web.port);
  app = await startAppPatient({ name: "app-security", settings: { logLevel: "debug" } });
});

after(async () => {
  await app?.stop();
  await proxy?.close();
  await web?.close();
});

/** The app's own lines in its console output (the driver log also has D-Bus and WebKit noise). */
const appConsole = () =>
  fs
    .readFileSync(app.logFile, "utf8")
    .split("\n")
    .filter((l) => l.includes("camou_manager"))
    .join("\n");
const logsDir = () => path.join(app.data, "logs");
const skipBrowsers = (rel) => rel === "browsers" || rel.startsWith(`browsers${path.sep}`) || rel === "tools" || rel.startsWith(`tools${path.sep}`);

describe("security (89-91)", { timeout: 900_000 }, () => {
  it("seals every secret the vault keeps before it reaches the disk, and reads them back after a restart (89)", { timeout: 300_000 }, async () => {
    try {
      // Settings: GitHub token (the API token came in plain from the harness).
      await app.invoke("update_settings", { patch: { githubToken: S.githubToken } });
      // The token restarts the engine; let it finish (calls made during the
      // restart can fail: app-engine.test.mjs shows that on its own).
      await sleep(1000);
      await settleEngine(app);
      // AI keys.
      await app.invoke("agent_settings_save", { input: { anthropicKey: S.anthropicKey, openaiKey: S.openaiKey } });
      // Library proxies: one with a password and a change-IP link, one tunnel link.
      await app.invoke("proxies_save", {
        entry: { name: "Lib HTTP", kind: "http", host: "127.0.0.1", port: proxy.port, username: PROXY_USER, password: S.libraryProxyPassword, rotateUrl: S.rotateUrl },
      });
      await app.invoke("proxies_save", { entry: { name: "Lib VLESS", kind: "xray", config: `vless://${S.vlessId}@vless.example.net:443?security=tls&type=tcp#Lib` } });
      // A profile with its own proxy password, notes and a 2FA secret.
      profile = await app.createProfile({
        name: "Secret profile",
        // Camouwolf: Camoucat looks up the exit IP over HTTPS through any
        // proxy (camoucore turns geoip on by itself), which this local
        // stand-in proxy cannot serve.
        engine: "camouwolf",
        notes: S.notes,
        proxy: { kind: "http", host: "127.0.0.1", port: proxy.port, username: PROXY_USER, password: S.profileProxyPassword },
        // Set by hand, so nothing needs the GeoIP database.
        timezone: { mode: "manual", value: "Europe/Berlin" },
        locale: { mode: "manual", value: "en-US" },
        geolocation: { mode: "manual", latitude: 52.52, longitude: 13.405, accuracy: 100 },
      });
      await app.invoke("profiles_totp_add", { id: profile.id, input: S.totpSecret, label: "Test 2FA" });
      // A scheduled task that reports to Telegram (its bot token is a secret too).
      await app.invoke("task_save", {
        task: { name: "Notify task", kind: "agent", enabled: false, agent: { prompt: "Say hi" }, schedule: { kind: "manual" }, notify: { kind: "telegram", token: telegramToken, chatId: "42" } },
      });
      // A recipe: a variable's value and the text a step types are sealed.
      const recipe = await app.invoke("recipe_save", {
        recipe: {
          name: "Login recipe",
          variables: [{ name: "pw", value: S.recipeVariable, secret: true }],
          steps: [
            { action: "navigate", url: "https://shop.example/login" },
            { action: "fill", selector: "#password", value: S.recipeTyped },
          ],
        },
      });

      const vault = await app.invoke("vault_status");
      assert.deepEqual([vault.health, vault.store, vault.portable, vault.lostValues], ["ready", "file", true, 0], "the vault is open, its key in vault.key");
      const meta = JSON.parse(fs.readFileSync(path.join(app.data, "vault.json"), "utf8"));
      assert.equal(meta.store, "file");
      assert.ok(meta.check && meta.id, "vault.json has the key's check value");
      const keyText = fs.readFileSync(path.join(app.data, "vault.key"), "utf8").trim();
      assert.equal(Buffer.from(keyText, "base64").length, 32, "vault.key holds a 32-byte key");

      const sealedIn = (file, pick) => {
        const doc = JSON.parse(fs.readFileSync(path.join(app.data, file), "utf8"));
        for (const [name, value] of Object.entries(pick(doc))) assert.ok(String(value).startsWith("vault1:"), `${file}: ${name} is sealed (${String(value).slice(0, 16)}…)`);
      };
      sealedIn("settings.json", (d) => ({ apiToken: d.apiToken, githubToken: d.githubToken }));
      sealedIn(path.join("profiles", profile.id, "profile.json"), (d) => ({ "proxy.password": d.proxy.password, notes: d.notes, "totp[0].secret": d.totp[0].secret }));
      const agentFile = walk(app.data, skipBrowsers).find((f) => !f.dir && /agent.*settings\.json$/.test(f.rel));
      assert.ok(agentFile, "the agent's settings file");
      sealedIn(agentFile.rel, (d) => ({ anthropicKey: d.anthropicKey, openaiKey: d.openaiKey }));
      const proxiesFile = walk(app.data, skipBrowsers).find((f) => !f.dir && /prox.*\.json$/.test(f.rel));
      assert.ok(proxiesFile, "the proxy library file");
      sealedIn(proxiesFile.rel, (list) => {
        const http = list.find((p) => p.kind === "http");
        const vless = list.find((p) => p.kind === "xray");
        return { password: http.password, rotateUrl: http.rotateUrl, config: vless.config };
      });

      await restartPatient(app);
      assert.equal((await app.invoke("get_settings")).githubToken, S.githubToken, "the GitHub token opens after a restart");
      const p = (await app.invoke("profiles_list")).find((x) => x.id === profile.id);
      assert.equal(p.proxy.password, S.profileProxyPassword, "the profile's proxy password opens after a restart");
      assert.equal(p.notes, S.notes, "the notes open after a restart");
      assert.equal((await app.invoke("profiles_totp_codes", { id: profile.id })).length ?? 1, 1, "the 2FA entry still gives codes");
      const r = (await app.invoke("recipes_list")).find((x) => x.id === recipe.id);
      assert.equal(r.variables[0].value, S.recipeVariable, "the recipe's variable opens after a restart");
      assert.equal(r.steps[1].value, S.recipeTyped, "the text a step types opens after a restart");
      assert.equal(r.steps[0].url, "https://shop.example/login", "the address stays as it was");
    } catch (e) {
      throw new Error(`${e.message}\n${app.logs(3000)}`);
    }
  });

  it("opens a profile through a proxy that needs the password (the activity the log checks look at)", { timeout: 300_000 }, async () => {
    const { browser, page } = await app.launch(profile.id);
    try {
      await page.goto("http://camou-secret-site.test/through-proxy", { timeout: 60_000 });
      assert.equal(await page.title(), "Test page");
      assert.ok(proxy.seen.some((r) => r.ok), "the proxy saw requests with the right password");
      assert.ok(web.requests.some((r) => r.url === "/through-proxy"), "the page came through the proxy");
    } finally {
      await browser.close().catch(() => {});
    }
    await app.stopProfile(profile.id);
    // A proxy check of the library entry (its lookups go through the proxy) and of a wrong password.
    const lib = (await app.invoke("proxies_list")).find((x) => x.kind === "http");
    await app.invoke("proxies_check", { ids: [lib.id], lookup: true }).catch(() => {});
    await app.invoke("proxies_check_settings", { proxy: { kind: "http", host: "127.0.0.1", port: proxy.port, username: PROXY_USER, password: S.libraryProxyPassword } }).catch(() => {});
  });

  it("hides the secrets the vault knows wherever they turn up in the log, the console and a bug report (90)", { timeout: 120_000 }, async () => {
    const known = { ...S, apiToken: app.apiToken };
    delete known.notes; // notes are sealed but, being ordinary words, not hidden from the log
    delete known.recipeTyped; // so is what a recipe step types (a secret variable's value is hidden)
    delete known.vlessId; // a tunnel link is hidden by its form (vless://…@), checked below
    const mark = `secrets-line-${Date.now()}`;
    await app.invoke("log_from_frontend", { level: "error", message: `${mark} ${Object.values(known).join(" | ")}` });
    await app.invoke("log_from_frontend", { level: "warn", message: `tunnel vless://${S.vlessId}@vless.example.net:443?security=tls` });
    await waitUntil(() => fs.readdirSync(logsDir()).some((n) => fs.readFileSync(path.join(logsDir(), n), "utf8").includes(mark)), "the line in the log file", 10_000);
    const report = path.join(app.work, "report.zip");
    await app.invoke("export_bug_report", { path: report, note: `my proxy password is ${S.profileProxyPassword} and key ${S.anthropicKey}` });

    const leaks = [];
    const look = (where, text) => {
      for (const [name, value] of Object.entries({ ...known, vlessId: S.vlessId })) if (text.includes(value)) leaks.push(`${name} in ${where}`);
    };
    for (const n of fs.readdirSync(logsDir())) look(`logs/${n}`, fs.readFileSync(path.join(logsDir(), n), "utf8"));
    look("the live log", JSON.stringify(await app.invoke("log_entries")));
    look("the app's console output", appConsole());
    for (const [n, b] of readZip(report)) look(`report.zip:${n}`, b.toString("utf8"));
    assert.deepEqual(leaks, [], `secrets in clear text: ${leaks.join(", ")}`);
    assert.ok(fs.readFileSync(path.join(logsDir(), fs.readdirSync(logsDir()).find((n) => n.startsWith("camou-manager.log"))), "utf8").includes("***"), "the log shows *** where the secrets were");
  });

  it("keeps no secret the vault seals in plain text anywhere in the data folder (89)", async () => {
    const needles = { ...S };
    const hits = grepTree(app.data, needles, skipBrowsers);
    // The API token is plain in api.json on purpose (the SDKs read it); nowhere else.
    const tokenHits = grepTree(app.data, { apiToken: app.apiToken }, skipBrowsers).filter((h) => h.file !== "api.json");
    assert.deepEqual([...hits, ...tokenHits], [], `plain secrets on disk: ${JSON.stringify([...hits, ...tokenHits])}`);
  });

  it("keeps a scheduled task's notification secret (Telegram bot token) out of the data folder in plain text", async () => {
    const hits = grepTree(app.data, { telegramToken }, skipBrowsers);
    assert.deepEqual(hits, [], `the Telegram bot token is stored in plain text in ${hits.map((h) => h.file).join(", ")}`);
  });

  it("keeps the data folder private: folders 0700, files without group or other access (91)", async () => {
    for (const d of ["", "logs", "profiles", "browsers", "cache", "tmp"]) {
      assert.equal(fs.statSync(path.join(app.data, d)).mode & 0o777, 0o700, `data/${d} is 0700`);
    }
    const open = walk(app.data, skipBrowsers).filter((f) => !f.link && (f.mode & 0o077) !== 0);
    assert.deepEqual(open.map((f) => `${f.mode.toString(8)} ${f.rel}`), [], "nothing in data/ is open to the group or others");
    const owner = os.userInfo().uid;
    assert.deepEqual(walk(app.data, skipBrowsers).filter((f) => f.uid !== owner).map((f) => f.rel), [], "everything belongs to this user");
    const secretFiles = ["settings.json", "vault.json", "vault.key", "api.json", path.join("profiles", profile.id, "profile.json"), path.join("profiles", profile.id, "fingerprint.json")];
    for (const f of secretFiles) assert.equal(fs.statSync(path.join(app.data, f)).mode & 0o777, 0o600, `${f} is 0600`);
    for (const n of fs.readdirSync(logsDir())) assert.equal(fs.statSync(path.join(logsDir(), n)).mode & 0o777, 0o600, `logs/${n} is 0600`);
    assert.equal(fs.statSync(path.join(app.work, "report.zip")).mode & 0o777, 0o600, "a bug report is 0600");
    const shm = path.join("/dev/shm", `camou-manager-${owner}`);
    if (fs.existsSync(shm)) assert.equal(fs.statSync(shm).mode & 0o777, 0o700, `${shm} is 0700`);
  });

  it("the engine refuses folders outside the data folder, and the window may call only its whitelist (91)", async () => {
    const outside = path.join(app.work, "outside");
    const victim = path.join(outside, "Default", "Cookies");
    fs.mkdirSync(path.dirname(victim), { recursive: true });
    fs.writeFileSync(victim, "keep me");
    fs.writeFileSync(path.join(outside, "cookies.sqlite"), "keep me too");
    const refused = async (method, params) =>
      assert.rejects(app.engine(method, params), /outside|absolute/, `${method} ${JSON.stringify(params)}`);
    await refused("profileData.clear", { engine: "camouwolf", dir: outside, kinds: ["cookies", "history", "cache", "siteData", "sessions"] });
    await refused("profileData.clear", { engine: "camoucat", dir: `${app.data}/profiles/../../outside`, kinds: ["cookies"] });
    await refused("profileData.clear", { engine: "camoucat", dir: path.join(app.data, "profiles", profile.id, "data"), downloadsDir: outside, kinds: ["downloads"] });
    await refused("profileData.usage", { engine: "camoucat", dir: "/etc" });
    await refused("profileData.usage", { engine: "camoucat", dir: "relative/dir" });
    await refused("fingerprint.inspect", { engine: "camoucat", dir: "/tmp" });
    await refused("fingerprint.generate", { engine: "camoucat", dir: outside });
    assert.equal(fs.readFileSync(victim, "utf8"), "keep me", "the outside Chromium cookie file is untouched");
    assert.equal(fs.readFileSync(path.join(outside, "cookies.sqlite"), "utf8"), "keep me too");
    assert.ok(!fs.existsSync(path.join(outside, "fingerprint.json")), "no fingerprint written outside");
    for (const method of ["profile.launch", "profile.closeAll", "cookies.write", "transfer.readProfile", "agent.run", "net.post", "process.exit"]) {
      await assert.rejects(app.engine(method, {}), /unknown engine method/, `${method} is not for the window`);
    }
  });

  it("the engine's launch refuses an executable, profile folder, extension or file outside its folders (launch.ts within())", { timeout: 300_000 }, async () => {
    const base = path.join(app.work, "engine-alone");
    const data = path.join(base, "data");
    const browsers = path.join(data, "browsers");
    const fakeExe = path.join(browsers, "camoucat", "x", "camoucat");
    fs.mkdirSync(path.dirname(fakeExe), { recursive: true });
    fs.writeFileSync(fakeExe, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    const fp = path.join(data, "profiles", "p", "fingerprint.json");
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, "{}");
    const outside = path.join(base, "outside");
    fs.mkdirSync(outside, { recursive: true });
    const env = {
      PATH: process.env.PATH,
      HOME: path.join(base, "home"),
      XDG_CACHE_HOME: path.join(base, "home", ".cache"),
      CAMOU_DATA_DIR: data,
      CAMOU_BROWSERS_DIR: browsers,
      CAMOU_TMP_DIR: path.join(data, "tmp"),
      CAMOU_CACHE_DIR: path.join(data, "cache"),
      FPGEN_DATA_DIR: path.join(data, "cache", "engine", "fpgen"),
      CAMOUCAT_TELEMETRY: "0",
      CAMOUWOLF_TELEMETRY: "0",
    };
    const engine = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(root, "engine", "dist", "main.js")], {
      cwd: path.join(root, "engine"),
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const replies = new Map();
    let buf = "";
    engine.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; ) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const m = JSON.parse(line);
          if (m.id !== undefined) replies.get(m.id)?.(m);
        } catch {
          /* not ours */
        }
      }
    });
    engine.stderr.resume();
    let next = 1;
    const call = (method, params) =>
      new Promise((resolve, reject) => {
        const id = next++;
        const timer = setTimeout(() => reject(new Error(`no answer to ${method}`)), 240_000);
        replies.set(id, (m) => {
          clearTimeout(timer);
          resolve(m);
        });
        engine.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      });
    try {
      await call("engine.ping", {});
      const ok = {
        id: crypto.randomUUID(),
        engine: "camoucat",
        executable: fakeExe,
        userDataDir: path.join(data, "profiles", "p", "data"),
        fingerprintFile: fp,
      };
      const cases = {
        "executable outside": { executable: "/usr/bin/true" },
        "executable by ..": { executable: `${browsers}/../../../outside/x` },
        "relative executable": { executable: "browsers/camoucat/x/camoucat" },
        "fingerprint outside": { fingerprintFile: path.join(outside, "fp.json") },
        "profile folder outside": { userDataDir: outside },
        "downloads outside": { downloadsDir: outside },
        "preview file outside": { screenshotFile: path.join(outside, "shot.jpg") },
        "extension outside": { extensions: [outside] },
        "import file outside": { importFile: path.join(outside, "import.json") },
      };
      for (const [name, change] of Object.entries(cases)) {
        const m = await call("profile.launch", { ...ok, ...change });
        assert.ok(m.error, `${name}: refused`);
        assert.equal(m.error.code, "bad_request", `${name}: ${m.error.message}`);
        assert.match(m.error.message, /outside the app's folders|absolute path/, name);
      }
      assert.deepEqual(fs.readdirSync(outside), [], "nothing was made outside");
      assert.ok(!fs.existsSync(ok.userDataDir), "nothing was made inside either: every check runs before any folder is made");
    } finally {
      engine.stdin.end();
      await new Promise((r) => {
        const t = setTimeout(() => {
          engine.kill("SIGKILL");
          r();
        }, 10_000);
        engine.on("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
  });
});
