// Sync between two devices of one account (PLAN group J1, items 82 to 85),
// with a real Camou Sync server, two real apps and real browsers:
// sign-up, password and device-code sign-in, profiles, proxies, groups and
// settings both ways, browser data (cookies) and the one-device-at-a-time
// lock, what the server keeps (ciphertext only), offline edits, conflicts,
// versions, restore points, status, password change, device removal and the
// recovery code.
//
// Device B reaches the server through a TCP relay the test can cut, to be
// "offline" while device A stays online.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { webServer } from "./harness.mjs";
import { captureEvents, events, invokeError, looksSealed, sleep, startSyncServer, tcpRelay, waitUntil, startAppRetry } from "./sync-helpers.mjs";

const EMAIL = "alice@sync.test";
const PASSWORD = "Correct horse 42 battery";
const NEW_PASSWORD = "Another long pass 77";
const RECOVERED_PASSWORD = "Recovered pass phrase 31";
/** Text that must never reach the server in the clear. */
const SECRET = {
  profileName: "Secret Profile Omega 7f3a",
  notes: "private note 5a5a-9c1d",
  proxyHost: "proxy-7f3a.sync.test",
  proxyUser: "proxyuser-8e2b",
  proxyPassword: "pr0xy-Pa55-9f8e7d",
  libraryPassword: "l1brary-Pa55-4c3b2a",
  groupName: "Secret Group Psi 31c",
  cookieValue: "cookie-v4lue-1b2c3d4e5f",
  offlineCookie: "offline-c00kie-6a7b8c",
};

let srv;
/** A's and B's ways to the server: each can be cut. */
let relayA;
let relay;
let web;
let A;
let B;
/** What the steps share. */
const S = {};

const status = (app) => app.invoke("sync_status");
const profiles = (app) => app.invoke("profiles_list");
const byName = async (app, name) => (await profiles(app)).find((p) => p.name === name);
const library = (app) => app.invoke("library_get");

/** Wait for a condition on an app, saying what was there at the end. */
async function eventually(what, check, ms = 60_000, show = async () => "") {
  try {
    await waitUntil(check, what, ms, 500);
  } catch (e) {
    throw new Error(`${e.message}\nlast seen: ${await show().catch((x) => x.message)}`);
  }
}

function dump(label, v) {
  return `${label}: ${JSON.stringify(v, null, 0).slice(0, 1500)}`;
}

/** The lock the server holds on a profile now, or null. */
async function serverLock(id) {
  const db = await srv.db();
  try {
    const row = db.prepare("SELECT object_id, user_id, session_id, device_name, acquired_at, expires_at FROM locks WHERE object_id = ? AND expires_at >= ?").get(id, Math.floor(Date.now() / 1000));
    return row ? { ...row } : null;
  } finally {
    db.close();
  }
}

/** A lock left behind: A opens and closes the profile once more to let go of it. */
/** The app's own log lines about sending data after a close and about locks. */
function syncLogLines(app) {
  return app
    .logs(400_000)
    .split("\n")
    .filter((l) => /after closing|sync lock|changed on another device|could not sync browser data/.test(l))
    .slice(-6)
    .map((l) => l.slice(0, 300))
    .join(" / ");
}

async function clearStaleLock(id) {
  const again = await A.launch(id).catch(() => null);
  await again?.browser.close().catch(() => {});
  await A.stopProfile(id).catch(() => {});
  await waitUntil(async () => !(await serverLock(id)), "the stale lock to go", 60_000).catch(() => {});
}

before(async () => {
  srv = await startSyncServer({ name: "sync" });
  relayA = await tcpRelay(srv.port);
  relay = await tcpRelay(srv.port);
  web = await webServer({
    "/set-cookie": (req, res) => {
      const v = new URL(req.url, "http://x").searchParams.get("v") ?? "";
      const n = new URL(req.url, "http://x").searchParams.get("n") ?? "sync_secret";
      res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": `${n}=${v}; Max-Age=864000; Path=/; SameSite=Lax` });
      res.end("<!doctype html><title>cookie set</title><p>ok</p>");
    },
  });
  // One after the other: two engines starting at once on a busy machine can miss the harness's 30 s.
  A = await startAppRetry({ name: "sync-a" });
  B = await startAppRetry({ name: "sync-b" });
});

after(async () => {
  for (const app of [A, B]) {
    if (!app) continue;
    for (const p of await profiles(app).catch(() => [])) if (p.running) await app.stopProfile(p.id).catch(() => {});
  }
  await A?.stop();
  await B?.stop();
  await relay?.close();
  await relayA?.close();
  await web?.close();
  if (srv && process.env.KEEP_APP_DATA !== "1") {
    // The server must not have logged what it cannot read.
    const log = fs.readFileSync(`${srv.dir}/server.log`, "utf8");
    for (const s of Object.values(SECRET)) if (log.includes(s)) console.error(`the server log holds "${s}"`);
  }
  await srv?.stop();
});

describe("sync between two devices of one account", { timeout: 1_800_000 }, () => {
  it("creates the account on device A (the first account is the admin) and uploads what A has (82, 85)", { timeout: 180_000 }, async () => {
    // Things that exist before sync is turned on.
    S.group = await A.invoke("groups_save", { input: { name: SECRET.groupName, color: null, team: null } });
    S.libProxy = await A.invoke("proxies_save", {
      entry: { id: "", name: "Lib proxy", kind: "socks5", host: "lib-" + SECRET.proxyHost, port: 1080, username: "libuser", password: SECRET.libraryPassword, group: "", tags: [], notes: "", rotateUrl: "", config: "", check: null, createdAt: null, order: 0 },
    });
    S.p1 = await A.createProfile({ name: SECRET.profileName, engine: "camoucat", notes: SECRET.notes, groupId: S.group.id });
    S.p2 = await A.createProfile({
      name: "Proxy profile",
      engine: "camoucat",
      proxy: { kind: "http", host: SECRET.proxyHost, port: 3128, username: SECRET.proxyUser, password: SECRET.proxyPassword },
    });
    await A.invoke("update_settings", { patch: { accentColor: "#13a37f", trashRetentionDays: 17, launchParallel: 4 } });

    const info = await A.invoke("sync_server_info", { server: relayA.url });
    assert.equal(info.firstUser, true, dump("server info", info));
    assert.equal(info.server, relayA.url);
    const r = await A.invoke("sync_register", { input: { server: relayA.url, email: EMAIL, name: "Alice", password: PASSWORD, invite: "" } });
    assert.equal(r.account.email, EMAIL);
    assert.equal(r.account.isAdmin, true, "the first account is the server's admin");
    assert.match(r.recoveryCode, /^[A-Z2-7]{4}(-[A-Z2-7]{4}){7}$/, `recovery code: ${r.recoveryCode}`);
    assert.match(r.account.fingerprint, /^\d{3} \d{3}$/);
    S.recoveryCode = r.recoveryCode;
    S.fingerprint = r.account.fingerprint;

    // Profiles were here before: the app asks what to do with them first.
    await eventually("A to ask about the profiles already here", async () => (await status(A)).state === "setup", 30_000, async () => dump("status", await status(A)));
    const st = await A.invoke("sync_first_choice", { uploadExisting: true });
    assert.equal(st.config.firstSyncDone, true);
    await eventually("A to finish its first sync", async () => {
      const s = await status(A);
      return s.state === "idle" && s.lastSync;
    }, 60_000, async () => dump("status", await status(A)));

    const db = await srv.db();
    try {
      const kinds = db.prepare("SELECT kind, COUNT(*) AS n FROM objects WHERE deleted = 0 GROUP BY kind").all();
      const n = Object.fromEntries(kinds.map((k) => [k.kind, Number(k.n)]));
      assert.ok(n.profile >= 2 && n.proxy >= 1 && n.group >= 1 && n.settings === 1, dump("objects on the server", n));
    } finally {
      db.close();
    }
    // Sign-up is by invite only once the first account exists (the default).
    const after = await A.invoke("sync_server_info", { server: relayA.url });
    assert.equal(after.signup, "invite", dump("server info after sign-up", after));
    const users = await A.invoke("sync_admin", { method: "GET", path: "/admin/users", body: null });
    assert.equal(users.users.length, 1);
  });

  it("signs device B in with the password and brings everything over: profiles, proxies, groups, settings (82, 85)", { timeout: 180_000 }, async () => {
    const wrong = await invokeError(B, "sync_login", { server: relay.url, email: EMAIL, password: "not the password at all" });
    assert.match(wrong ?? "", /\[sync_wrong_login\]/, `a wrong password: ${wrong}`);
    const a = await B.invoke("sync_login", { server: relay.url, email: EMAIL, password: PASSWORD });
    assert.equal(a.email, EMAIL);
    assert.equal(a.fingerprint, S.fingerprint, "both devices show the same key code");
    const t0 = Date.now();
    await eventually("A's profiles on B", async () => {
      const list = await profiles(B);
      return list.some((p) => p.id === S.p1.id) && list.some((p) => p.id === S.p2.id);
    }, 90_000, async () => dump("B profiles", (await profiles(B)).map((p) => p.name)));
    S.firstPullMs = Date.now() - t0;
    const p1 = await B.profile(S.p1.id);
    assert.equal(p1.name, SECRET.profileName);
    assert.equal(p1.notes, SECRET.notes);
    assert.equal(p1.groupId, S.group.id, "the profile keeps its group");
    assert.equal(p1.fingerprint?.userAgent, S.p1.fingerprint?.userAgent, "the same fingerprint");
    const p2 = await B.profile(S.p2.id);
    assert.equal(p2.proxy.password, SECRET.proxyPassword, "the profile's own proxy comes with its password");
    assert.equal(p2.proxy.host, SECRET.proxyHost);
    await eventually("the group, the library proxy and the settings on B", async () => {
      const lib = await library(B);
      const prox = await B.invoke("proxies_list");
      const set = await B.invoke("get_settings");
      return lib.groups.some((g) => g.id === S.group.id && g.name === SECRET.groupName) && prox.some((x) => x.id === S.libProxy.id) && set.accentColor === "#13a37f";
    }, 60_000, async () => dump("B library/proxies/settings", { groups: (await library(B)).groups, proxies: await B.invoke("proxies_list"), settings: await B.invoke("get_settings") }));
    const lp = (await B.invoke("proxies_list")).find((x) => x.id === S.libProxy.id);
    assert.equal(lp.password, SECRET.libraryPassword, "the library proxy comes with its password");
    const set = await B.invoke("get_settings");
    assert.equal(set.trashRetentionDays, 17);
    assert.equal(set.launchParallel, 4);
    assert.equal(set.apiPort, B.apiPort, "settings of the computer (API port) stay this device's");
    assert.equal(set.apiToken, B.apiToken, "the API token is not synced");
  });

  it("sends edits made on either device to the other within seconds (82)", { timeout: 240_000 }, async () => {
    // B -> A: a profile edit, a new proxy, a new group, a setting.
    let t = Date.now();
    await B.invoke("profiles_update", { id: S.p1.id, patch: { notes: "edited on B" } });
    S.bProxy = await B.invoke("proxies_save", {
      entry: { id: "", name: "From B", kind: "http", host: "b-proxy.sync.test", port: 8080, username: "", password: "", group: "", tags: [], notes: "", rotateUrl: "", config: "", check: null, createdAt: null, order: 0 },
    });
    S.bGroup = await B.invoke("groups_save", { input: { name: "Group from B", color: null, team: null } });
    await B.invoke("update_settings", { patch: { trashRetentionDays: 21 } });
    await eventually("B's edits on A", async () => {
      const p = await A.profile(S.p1.id);
      const prox = await A.invoke("proxies_list");
      const lib = await library(A);
      const set = await A.invoke("get_settings");
      return p.notes === "edited on B" && prox.some((x) => x.id === S.bProxy.id) && lib.groups.some((g) => g.id === S.bGroup.id) && set.trashRetentionDays === 21;
    }, 60_000, async () => dump("A", { notes: (await A.profile(S.p1.id)).notes, settings: (await A.invoke("get_settings")).trashRetentionDays }));
    S.latencyBtoA = Date.now() - t;

    // A -> B: a new profile, then to the trash, then gone for good.
    t = Date.now();
    S.p3 = await A.createProfile({ name: "Made on A", engine: "camoucat", notes: "v1" });
    await eventually("the new profile on B", async () => !!(await profiles(B)).find((p) => p.id === S.p3.id), 60_000);
    S.latencyAtoB = Date.now() - t;
    S.p9 = await A.createProfile({ name: "To delete", engine: "camoucat" });
    await eventually("the second new profile on B", async () => !!(await profiles(B)).find((p) => p.id === S.p9.id), 60_000);
    await A.invoke("profiles_trash", { ids: [S.p9.id] });
    await eventually("the trashed profile in B's trash", async () => !!(await profiles(B)).find((p) => p.id === S.p9.id)?.deletedAt, 60_000);
    await A.invoke("profiles_delete", { ids: [S.p9.id] });
    await eventually("the deleted profile gone from B", async () => !(await profiles(B)).find((p) => p.id === S.p9.id), 60_000);
    // A proxy deleted on A goes from B too.
    await A.invoke("proxies_delete", { ids: [S.bProxy.id] });
    await eventually("the deleted proxy gone from B", async () => !(await B.invoke("proxies_list")).some((x) => x.id === S.bProxy.id), 60_000);
    console.log(`# sync latency: B to A ${S.latencyBtoA} ms, A to B ${S.latencyAtoB} ms, first pull on B ${S.firstPullMs} ms`);
    assert.ok(S.latencyBtoA < 30_000 && S.latencyAtoB < 30_000, `changes took ${S.latencyBtoA} ms (B to A) and ${S.latencyAtoB} ms (A to B); the guide says a few seconds`);
  });

  it("carries a profile's cookies to the other device and lets one device at a time open it (82)", { timeout: 600_000 }, async () => {
    const id = S.p1.id;
    const a = await A.launch(id);
    try {
      await a.page.goto(`${web.url}/set-cookie?v=${SECRET.cookieValue}`);
      assert.match(await a.page.evaluate(() => document.cookie), new RegExp(SECRET.cookieValue));
      // B learns that A has it open.
      await eventually("B to see the profile open on A", async () => !!(await B.invoke("sync_locks"))[id], 60_000, async () => dump("B locks", await B.invoke("sync_locks")));
      const lock = (await B.invoke("sync_locks"))[id];
      assert.ok(lock.deviceName && lock.userName === "Alice", dump("the lock B sees", lock));
      const refused = await invokeError(B, "profile_launch", { id });
      assert.match(refused ?? "opened", /\[sync_locked\]/, `opening on B while A has it open: ${refused}`);
      assert.ok(refused.includes(lock.deviceName), `the refusal names the device that has it: ${refused}`);
      assert.equal((await B.profile(id)).running, false, "B did not open it");
      // The same through B's REST API: a refusal, said as one (not a server error).
      const res = await fetch(`http://127.0.0.1:${B.apiPort}/api/v1/profiles/${id}/start`, {
        method: "POST",
        headers: { Authorization: `Bearer ${B.apiToken}`, "Content-Type": "application/json" },
        body: "{}",
      });
      const body = await res.json().catch(() => null);
      S.apiLockStatus = { status: res.status, body };
    } finally {
      await a.browser.close().catch(() => {});
      await A.stopProfile(id);
    }
    // Closing sends the data, then frees the lock.
    await eventually("the lock to go when A closes", async () => !(await B.invoke("sync_locks"))[id], 60_000, async () => dump("B locks", await B.invoke("sync_locks")));
    await eventually("the cookie in B's copy of the profile", async () => {
      const c = await B.invoke("cookies_list", { id, expired: true });
      return c.cookies.some((x) => x.name === "sync_secret" && x.value === SECRET.cookieValue);
    }, 90_000, async () => dump("B cookies", await B.invoke("cookies_list", { id, expired: true })));
    const b = await B.launch(id);
    try {
      await b.page.goto(`${web.url}/hello`);
      assert.match(await b.page.evaluate(() => document.cookie), new RegExp(SECRET.cookieValue), "B's browser has the cookie A's browser set");
      const hit = web.requests.filter((r) => r.url === "/hello").at(-1);
      assert.match(hit.headers.cookie ?? "", new RegExp(SECRET.cookieValue));
      // Now A is refused, and told it is open on B.
      await eventually("A to see the profile open on B", async () => !!(await A.invoke("sync_locks"))[id], 60_000);
      const refused = await invokeError(A, "profile_launch", { id });
      assert.match(refused ?? "opened", /\[sync_locked\]/, `opening on A while B has it: ${refused}`);
    } finally {
      await b.browser.close().catch(() => {});
      await B.stopProfile(id);
    }
    await eventually("the lock to go when B closes", async () => !(await A.invoke("sync_locks"))[id], 60_000);
  });

  it("answers a REST API start of a profile open on another device with a clear refusal, not a server error", async () => {
    const r = S.apiLockStatus;
    assert.ok(r, "measured in the step before");
    assert.equal(r.body?.error?.code, "sync_locked", dump("the API's answer", r));
    assert.ok([409, 423].includes(r.status), `POST /api/v1/profiles/{id}/start on B while A has the profile open answered HTTP ${r.status} ${JSON.stringify(r.body)}; a script reads 5xx as the app failing, a 409/423 would say "in use elsewhere"`);
  });

  it("keeps the lock of a long session alive past its 120 s life (renewed every 45 s) (82)", { timeout: 400_000 }, async () => {
    const id = S.p1.id;
    const a = await A.launch(id);
    await a.browser.close().catch(() => {});
    try {
      await eventually("B to see the profile open on A", async () => !!(await B.invoke("sync_locks"))[id], 60_000);
      await sleep(135_000);
      const late = await invokeError(B, "profile_launch", { id });
      assert.match(late ?? "opened", /\[sync_locked\]/, `after 135 s the lock must still hold: ${late}`);
      assert.ok(await serverLock(id), "the server still has the lock");
    } finally {
      if ((await B.profile(id)).running) await B.stopProfile(id);
      await A.stopProfile(id);
    }
    await eventually("the lock to go when A closes", async () => !(await serverLock(id)), 60_000);
  });

  it("frees the lock of a profile closed while the server was out of reach, once it is back (82)", { timeout: 400_000 }, async () => {
    const id = S.p1.id;
    const a = await A.launch(id);
    await a.browser.close().catch(() => {});
    try {
      await eventually("the lock on the server", async () => !!(await serverLock(id)), 60_000);
      relayA.setOnline(false);
      await A.stopProfile(id);
      await eventually("A to say it is offline", async () => (await status(A)).state === "offline", 60_000, async () => dump("A status", await status(A)));
    } finally {
      relayA.setOnline(true);
    }
    // A finds the server again, sends the closed profile's data and should let go of it.
    await A.invoke("sync_now", { full: false }).catch(() => {});
    await eventually("A to sync again", async () => (await status(A)).state === "idle", 120_000, async () => dump("A status", await status(A)));
    await sleep(60_000); // longer than one renewal period (45 s)
    const held = await serverLock(id);
    let refused = null;
    let why = "";
    if (held) {
      why = syncLogLines(A);
      refused = await invokeError(B, "profile_launch", { id });
      if ((await B.profile(id)).running) await B.stopProfile(id);
      // Clean up for the steps after: open and close it on A once more.
      await clearStaleLock(id);
    }
    assert.equal(
      held,
      null,
      `A closed the profile while offline; 60 s after A was back and synced, the server still has it locked by A (${JSON.stringify(held)}), so B is refused: ${refused}. A's log: ${why}`,
    );
  });

  it("lets a device take a profile over from one that left it open (force unlock) (82)", { timeout: 400_000 }, async () => {
    const id = S.p1.id;
    const a = await A.launch(id);
    await a.browser.close().catch(() => {});
    try {
      await eventually("B to see the profile open on A", async () => !!(await B.invoke("sync_locks"))[id], 60_000);
      // B may still be bringing in the data A sent last.
      await eventually("B's copy to be free", async () => !(await B.profile(id)).busy, 120_000);
      await B.invoke("sync_force_unlock", { id });
      assert.equal((await B.invoke("sync_locks"))[id], undefined, "the lock is gone from B's list");
      const b = await B.launch(id);
      await b.browser.close().catch(() => {});
      assert.equal((await B.profile(id)).running, true, "B opened it after taking it over");
      await B.stopProfile(id);
    } finally {
      await A.stopProfile(id).catch(() => {});
    }
    // Both settle: no device stays in error, and nobody keeps the profile locked.
    await eventually("both devices to settle", async () => (await status(A)).state === "idle" && (await status(B)).state === "idle", 120_000, async () =>
      dump("states", { a: await status(A), b: await status(B) }),
    );
    await sleep(60_000); // a renewal period
    S.forceHeld = await serverLock(id);
    if (S.forceHeld) {
      S.forceWhy = `A's log: ${syncLogLines(A)} | B's log: ${syncLogLines(B)}`;
      await clearStaleLock(id);
    }
  });

  it("leaves nobody holding the profile once both devices closed it after a take-over (82)", () => {
    assert.equal(S.forceHeld, null, `B took the profile over and both closed it, yet a minute later the server holds a lock on it: ${JSON.stringify(S.forceHeld)}. ${S.forceWhy}`);
  });

  it("keeps only ciphertext on the server: no profile names, notes, proxy passwords or cookies (83)", { timeout: 60_000 }, async () => {
    const files = srv.files();
    assert.ok(files.some((f) => f.endsWith("camou-sync.db")), "the server's database is there");
    const chunks = files.filter((f) => f.includes("/blobs/") && !f.split("/").pop().startsWith("."));
    assert.ok(chunks.length > 0, "browser data went up as file chunks");
    // The scan does find what the server stores in the clear by design.
    assert.ok(srv.filesContaining(EMAIL).length > 0, "the scan sees plain text (the account's email)");
    const leaks = {};
    for (const [k, v] of Object.entries(SECRET)) {
      if (k === "offlineCookie") continue;
      const hit = srv.filesContaining(v);
      if (hit.length) leaks[k] = hit.map((f) => f.slice(srv.dataDir.length));
    }
    assert.deepEqual(leaks, {}, "plain text found in the server's files");
    for (const f of chunks) assert.ok(looksSealed(fs.readFileSync(f)), `${f} is sealed`);
    const db = await srv.db();
    try {
      const rows = [...db.prepare("SELECT kind, id, body FROM objects WHERE deleted = 0").all(), ...db.prepare("SELECT kind, id, body FROM versions WHERE deleted = 0").all()];
      assert.ok(rows.length > 5);
      for (const r of rows) assert.ok(looksSealed(Buffer.from(r.body)), `${r.kind}/${r.id} is sealed`);
      // The private key and space keys are stored wrapped, never raw.
      const u = db.prepare("SELECT private_key, recovery_key FROM users").get();
      assert.ok(looksSealed(Buffer.from(u.private_key, "base64")) && looksSealed(Buffer.from(u.recovery_key, "base64")));
    } finally {
      db.close();
    }
  });

  it("opens a profile while the server is unreachable and sends its data on reconnecting (82, 84)", { timeout: 400_000 }, async () => {
    const id = S.p1.id;
    relay.setOnline(false);
    // An edit on B tries to sync and finds the server gone.
    await B.invoke("profiles_update", { id: S.p3.id, patch: { tags: ["offline-tag"] } });
    await eventually("B to say it is offline", async () => (await status(B)).state === "offline", 60_000, async () => dump("B status", await status(B)));
    const b = await B.launch(id);
    try {
      await b.page.goto(`${web.url}/set-cookie?n=offline_cookie&v=${SECRET.offlineCookie}`);
    } finally {
      await b.browser.close().catch(() => {});
      await B.stopProfile(id);
    }
    await sleep(3000);
    relay.setOnline(true);
    const t = Date.now();
    // Nobody presses anything: B finds the server again by itself.
    await eventually("B to reconnect by itself and send what changed offline", async () => (await A.profile(S.p3.id)).tags.includes("offline-tag"), 150_000, async () =>
      dump("B status", await status(B)),
    );
    S.reconnectMs = Date.now() - t;
    console.log(`# B found the server again by itself after ${S.reconnectMs} ms`);
    await eventually("the offline session's cookie on A", async () => {
      const c = await A.invoke("cookies_list", { id, expired: true });
      return c.cookies.some((x) => x.name === "offline_cookie" && x.value === SECRET.offlineCookie);
    }, 120_000, async () => dump("A cookies", (await A.invoke("cookies_list", { id, expired: true })).cookies.map((c) => c.name)));
  });

  describe("the same profile edited on both devices while B is offline (84)", () => {
    it("records the edits", { timeout: 180_000 }, async () => {
      await eventually("both idle", async () => (await status(A)).state === "idle" && (await status(B)).state === "idle", 60_000);
      S.p4 = await A.createProfile({ name: "P4 original", engine: "camoucat", notes: "p4" });
      await eventually("P4 on B", async () => !!(await profiles(B)).find((p) => p.id === S.p4.id), 60_000);
      relay.setOnline(false);
      // P2: B changes name and notes first; A changes the name later, and the tags.
      await B.invoke("profiles_update", { id: S.p2.id, patch: { name: "P2 name from B (earlier)", notes: "notes from B" } });
      await eventually("B offline", async () => (await status(B)).state === "offline", 60_000);
      await sleep(2500);
      await A.invoke("profiles_update", { id: S.p2.id, patch: { name: "P2 name from A (later)", tags: ["from-a"] } });
      // P4: A changes the name first, B later.
      await A.invoke("profiles_update", { id: S.p4.id, patch: { name: "P4 name from A (earlier)" } });
      await eventually("A to send its edits", async () => {
        const db = await srv.db();
        try {
          return Number(db.prepare("SELECT version FROM objects WHERE kind = 'profile' AND id = ?").get(S.p4.id).version) >= 2;
        } finally {
          db.close();
        }
      }, 60_000);
      await sleep(2500);
      await B.invoke("profiles_update", { id: S.p4.id, patch: { name: "P4 name from B (later)" } });
      await sleep(2000);
      relay.setOnline(true);
      await B.invoke("sync_now", { full: false }).catch(() => {});
      await eventually("both devices to agree", async () => {
        const [a2, b2, a4, b4] = [await A.profile(S.p2.id), await B.profile(S.p2.id), await A.profile(S.p4.id), await B.profile(S.p4.id)];
        return a2.name === b2.name && a2.notes === b2.notes && a4.name === b4.name && JSON.stringify(a2.tags) === JSON.stringify(b2.tags);
      }, 120_000, async () => dump("P2/P4", { a2: (await A.profile(S.p2.id)).name, b2: (await B.profile(S.p2.id)).name, a4: (await A.profile(S.p4.id)).name, b4: (await B.profile(S.p4.id)).name }));
      S.merged = { p2: await A.profile(S.p2.id), p4: await A.profile(S.p4.id) };
    });

    it("keeps both sides' edits to different fields", () => {
      assert.equal(S.merged?.p2.notes, "notes from B", "B's notes");
      assert.deepEqual(S.merged?.p2.tags, ["from-a"], "A's tags");
    });

    it("lets the later edit of the same field win (B edited P4 last)", () => {
      assert.equal(S.merged?.p4.name, "P4 name from B (later)");
    });

    it("lets the later edit of the same field win (A edited P2 last, B was offline)", () => {
      assert.equal(
        S.merged?.p2.name,
        "P2 name from A (later)",
        "B renamed P2 while offline, then A renamed it 2.5 s later; the guide and PLAN 84 say the later edit wins, but B's older offline edit replaced A's newer one on both devices",
      );
    });

    it("lists the conflict for the person to review", { timeout: 30_000 }, async () => {
      const list = [...(await B.invoke("sync_conflicts")), ...(await A.invoke("sync_conflicts"))];
      const c = list.find((x) => x.objectId === S.p2.id);
      assert.ok(c, dump("conflicts", list));
      assert.ok(c.fields.some((f) => f.endsWith("name")), dump("conflict", c));
    });
  });

  it("keeps a version history and restores an old version everywhere (84)", { timeout: 180_000 }, async () => {
    const id = S.p3.id;
    await A.invoke("profiles_update", { id, patch: { notes: "v2" } });
    await eventually("v2 on B", async () => (await B.profile(id)).notes === "v2", 60_000);
    await A.invoke("profiles_update", { id, patch: { notes: "v3" } });
    await eventually("v3 on B", async () => (await B.profile(id)).notes === "v3", 60_000);
    const v = await A.invoke("sync_versions", { kind: "profile", id, team: null });
    assert.ok(v.versions.length >= 3, dump("versions", v));
    assert.ok(v.versions.every((x) => x.updatedBy?.name === "Alice" && x.device), dump("versions", v.versions));
    const first = Math.min(...v.versions.map((x) => x.version));
    await A.invoke("sync_restore_version", { kind: "profile", id, version: first, team: null });
    await eventually("the first version back on A", async () => (await A.profile(id)).notes === "v1", 60_000, async () => (await A.profile(id)).notes);
    await eventually("the first version back on B", async () => (await B.profile(id)).notes === "v1", 60_000, async () => (await B.profile(id)).notes);
  });

  it("restores a restore point: later items go, edited items come back, on every device (84)", { timeout: 240_000 }, async () => {
    await eventually("both idle", async () => (await status(A)).state === "idle" && (await status(B)).state === "idle", 60_000);
    await A.invoke("sync_snapshot_create", { label: "before the clean-up" });
    const list = await A.invoke("sync_snapshots");
    const snap = list.snapshots.find((s) => s.label === "before the clean-up");
    assert.ok(snap && snap.objects > 5, dump("restore points", list));
    const later = await A.createProfile({ name: "Made after the restore point", engine: "camoucat" });
    await A.invoke("profiles_update", { id: S.p3.id, patch: { name: "Renamed after the restore point" } });
    await A.invoke("proxies_delete", { ids: [S.libProxy.id] });
    await eventually("the changes on B", async () => {
      const list = await profiles(B);
      return list.some((p) => p.id === later.id) && (await B.profile(S.p3.id)).name === "Renamed after the restore point" && !(await B.invoke("proxies_list")).some((x) => x.id === S.libProxy.id);
    }, 60_000);
    const r = await A.invoke("sync_snapshot_restore", { id: snap.id });
    assert.ok(r.restored >= 3, dump("restore", r));
    for (const [app, name] of [
      [A, "A"],
      [B, "B"],
    ]) {
      await eventually(`the restore point on ${name}`, async () => {
        const list = await profiles(app);
        const prox = await app.invoke("proxies_list");
        return !list.some((p) => p.id === later.id && !p.deletedAt) && (await app.profile(S.p3.id)).name === "Made on A" && prox.some((x) => x.id === S.libProxy.id);
      }, 90_000, async () =>
        dump(name, { later: (await profiles(app)).find((p) => p.id === later.id)?.deletedAt ?? "gone", p3: (await app.profile(S.p3.id)).name, proxy: (await app.invoke("proxies_list")).some((x) => x.id === S.libProxy.id) }),
      );
    }
    const pw = (await B.invoke("proxies_list")).find((x) => x.id === S.libProxy.id);
    assert.equal(pw.password, SECRET.libraryPassword, "the restored proxy has its password");
    await A.invoke("sync_snapshot_delete", { id: snap.id });
    assert.ok(!(await A.invoke("sync_snapshots")).snapshots.some((s) => s.id === snap.id));
  });

  it("pauses, skips what it is told to skip, and shows usage and activity (84)", { timeout: 300_000 }, async () => {
    // Paused: the status says so, and nothing goes out until it resumes.
    await eventually("A idle", async () => (await status(A)).state === "idle", 60_000);
    const t = Date.now();
    await A.invoke("sync_config_save", { patch: { paused: true } });
    await eventually("A to say paused", async () => (await status(A)).state === "paused", 90_000, async () => dump("A status", await status(A)));
    S.pausedShownMs = Date.now() - t;
    await A.invoke("profiles_update", { id: S.p3.id, patch: { notes: "while paused" } });
    // A profile kept on this device only, and proxies turned off, while paused.
    const local = await A.createProfile({ name: "Only on A", engine: "camoucat" });
    await A.invoke("sync_skip_profiles", { ids: [local.id], skip: true });
    await A.invoke("sync_config_save", { patch: { proxies: false } });
    const quiet = await A.invoke("proxies_save", {
      entry: { id: "", name: "Not synced", kind: "http", host: "quiet.sync.test", port: 81, username: "", password: "", group: "", tags: [], notes: "", rotateUrl: "", config: "", check: null, createdAt: null, order: 0 },
    });
    await sleep(5000);
    assert.equal((await status(A)).state, "paused");
    assert.notEqual((await B.profile(S.p3.id)).notes, "while paused", "nothing left A while paused");
    await A.invoke("sync_config_save", { patch: { paused: false } });
    await eventually("the paused edit on B after resuming", async () => (await B.profile(S.p3.id)).notes === "while paused", 90_000);
    await A.invoke("profiles_update", { id: S.p3.id, patch: { notes: "marker after skip" } });
    await eventually("the marker on B", async () => (await B.profile(S.p3.id)).notes === "marker after skip", 90_000);
    assert.ok(!(await profiles(B)).some((p) => p.id === local.id), "a profile kept on A only did not reach B");
    assert.ok(!(await B.invoke("proxies_list")).some((x) => x.id === quiet.id), "proxies were turned off on A");
    await A.invoke("sync_config_save", { patch: { proxies: true } });
    await eventually("the proxy once proxies sync again", async () => (await B.invoke("proxies_list")).some((x) => x.id === quiet.id), 90_000);

    const u = await A.invoke("sync_usage");
    assert.ok(u.bytes > 0 && u.fileChunks > 0 && u.objects >= 8, dump("usage", u));
    const act = await A.invoke("sync_activity", { before: null, team: null });
    const kinds = new Set(act.items.map((x) => x.action));
    for (const k of ["create", "update", "delete", "open", "close"]) assert.ok(kinds.has(k), `activity has "${k}": ${[...kinds]}`);
    assert.ok(act.items.some((x) => x.action === "open" && x.objectId === S.p1.id && x.device), dump("activity", act.items.slice(0, 5)));
    await eventually("B idle with nothing waiting", async () => {
      const st = await status(B);
      return st.state === "idle" && st.pending === 0;
    }, 60_000, async () => dump("B status", await status(B)));
  });

  it("shows \"paused\" as soon as sync is paused (the sidebar and settings read the state)", () => {
    assert.ok(S.pausedShownMs !== undefined, "measured in the step before");
    assert.ok(S.pausedShownMs < 10_000, `after Pause the status still said "idle" (shown as synced, green cloud) for ${Math.round(S.pausedShownMs / 1000)} s`);
  });

  it("signs B in again by a code approved on A, without duplicating anything (85)", { timeout: 300_000 }, async () => {
    const before = (await profiles(B)).map((p) => p.id).sort();
    await B.invoke("sync_logout");
    assert.equal((await status(B)).state, "off");
    assert.deepEqual((await profiles(B)).map((p) => p.id).sort(), before, "signing out keeps the profiles");
    await captureEvents(B, "sync://device-login");
    const code = await B.invoke("sync_device_start", { server: relay.url });
    assert.match(code.userCode, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/, dump("device code", code));
    assert.match(code.fingerprint, /^\d{3} \d{3}$/);
    assert.equal((await status(B)).waitingDeviceLogin, true);
    const found = await A.invoke("sync_device_lookup", { code: code.userCode });
    assert.equal(found.fingerprint, code.fingerprint, "both screens show the same code");
    assert.ok(found.device?.name, dump("lookup", found));
    await A.invoke("sync_device_approve", { code: code.userCode, publicKey: found.publicKey });
    await eventually("B to be signed in", async () => (await events(B, "sync://device-login")).some((e) => e.ok === true), 60_000, async () => dump("events", await events(B, "sync://device-login")));
    const st = await status(B);
    assert.equal(st.account?.email, EMAIL);
    assert.equal(st.account?.fingerprint, S.fingerprint, "the account's key arrived");
    // B already has profiles: it asks first, then merges them with the account's.
    await eventually("B to ask about the profiles it has", async () => (await status(B)).state === "setup", 30_000, async () => dump("B status", await status(B)));
    await B.invoke("sync_first_choice", { uploadExisting: true });
    await A.invoke("profiles_update", { id: S.p3.id, patch: { notes: "after device sign-in" } });
    await eventually("sync to run again on B", async () => (await B.profile(S.p3.id)).notes === "after device sign-in", 90_000);
    const listA = (await profiles(A)).filter((p) => !p.deletedAt);
    const listB = (await profiles(B)).filter((p) => !p.deletedAt);
    assert.equal(new Set(listB.map((p) => p.id)).size, listB.length, "no profile twice on B");
    assert.deepEqual(
      listB.map((p) => p.name).sort(),
      listA.filter((p) => p.name !== "Only on A").map((p) => p.name).sort(),
      "B has the account's profiles, no more and no fewer",
    );
    // A code nobody approves can be refused.
    const start = await srv.api("POST", "/device/start", { device: { name: "Stranger", os: "linux" }, publicKey: Buffer.alloc(32, 7).toString("base64") });
    assert.equal(start.status, 200, dump("device start", start));
    await A.invoke("sync_device_deny", { code: start.body.userCode });
    const poll = await srv.api("POST", "/device/poll", { deviceCode: start.body.deviceCode });
    assert.equal(poll.body?.error?.code, "code_denied", dump("poll after deny", poll));
    const unknown = await invokeError(A, "sync_device_lookup", { code: "ZZZZ-ZZZZ" });
    assert.match(unknown ?? "", /code_unknown/, `an unknown code: ${unknown}`);
  });

  it("signs other devices out on a password change, removes a device, and recovers with the recovery code (85)", { timeout: 300_000 }, async () => {
    const devs = await A.invoke("sync_devices");
    assert.ok(devs.devices.length >= 2 && devs.devices.filter((d) => d.current).length === 1, dump("devices", devs));
    const wrong = await invokeError(A, "sync_change_password", { current: "wrong current password", password: NEW_PASSWORD, signOutOthers: true });
    assert.match(wrong ?? "", /\[sync_wrong_password\]/, `wrong current password: ${wrong}`);
    await A.invoke("sync_change_password", { current: PASSWORD, password: NEW_PASSWORD, signOutOthers: true });
    // B finds out on its next call to the server.
    await A.invoke("profiles_update", { id: S.p3.id, patch: { notes: "after the password change" } });
    await eventually("B to be signed out", async () => (await status(B)).state === "signed_out", 90_000, async () => dump("B status", await status(B)));
    assert.deepEqual((await profiles(B)).filter((p) => p.id === S.p3.id).length, 1, "B keeps its profiles");
    const old = await invokeError(B, "sync_login", { server: relay.url, email: EMAIL, password: PASSWORD });
    assert.match(old ?? "", /\[sync_wrong_login\]/, `the old password: ${old}`);
    await B.invoke("sync_login", { server: relay.url, email: EMAIL, password: NEW_PASSWORD });
    await eventually("B to sync again", async () => (await B.profile(S.p3.id)).notes === "after the password change", 90_000);
    // A removes B.
    const list = (await A.invoke("sync_devices")).devices;
    const other = list.find((d) => !d.current);
    await A.invoke("sync_revoke_device", { id: other.id });
    await A.invoke("profiles_update", { id: S.p3.id, patch: { notes: "after removing B" } });
    await eventually("B to be signed out after its removal", async () => (await status(B)).state === "signed_out", 90_000, async () => dump("B status", await status(B)));
    // Forgot the password: the recovery code sets a new one and signs everything else out.
    const r = await B.invoke("sync_recover", { server: relay.url, email: EMAIL, code: S.recoveryCode, password: RECOVERED_PASSWORD });
    assert.equal(r.account.email, EMAIL);
    assert.ok(r.recoveryCode && r.recoveryCode !== S.recoveryCode, "a new recovery code replaces the used one");
    assert.equal(r.account.fingerprint, S.fingerprint, "the same account key");
    await A.invoke("profiles_update", { id: S.p3.id, patch: { notes: "after recovery" } }).catch(() => {});
    await eventually("A to be signed out by the recovery", async () => (await status(A)).state === "signed_out", 90_000, async () => dump("A status", await status(A)));
    const reused = await invokeError(A, "sync_recover", { server: relayA.url, email: EMAIL, code: S.recoveryCode, password: "Yet another pass 1234" });
    assert.match(reused ?? "", /wrong_recovery/, `the used recovery code: ${reused}`);
    await A.invoke("sync_login", { server: relayA.url, email: EMAIL, password: RECOVERED_PASSWORD });
    await eventually("A and B in sync again", async () => (await A.profile(S.p3.id)).notes === (await B.profile(S.p3.id)).notes && (await status(A)).state === "idle", 90_000);
  });

  it("renames the account, sets who may sign up, and deletes an account with its data (85)", { timeout: 240_000 }, async () => {
    await A.invoke("sync_rename", { name: "Alice Renamed" });
    assert.equal((await status(A)).account.name, "Alice Renamed");
    let users = await A.invoke("sync_admin", { method: "GET", path: "/admin/users", body: null });
    assert.ok(users.users.some((u) => u.name === "Alice Renamed"), dump("users", users));
    // No new accounts.
    await A.invoke("sync_admin", { method: "PATCH", path: "/admin/settings", body: { signup: "closed" } });
    await B.invoke("sync_logout");
    const carol = { server: relay.url, email: "carol@sync.test", name: "Carol", password: "Carol long password 9", invite: "" };
    const closed = await invokeError(B, "sync_register", { input: carol });
    assert.match(closed ?? "", /\[sync_signup_closed\]/, `sign-up while closed: ${closed}`);
    // Open to anyone.
    await A.invoke("sync_admin", { method: "PATCH", path: "/admin/settings", body: { signup: "open" } });
    const c = await B.invoke("sync_register", { input: carol });
    assert.equal(c.account.isAdmin, false);
    await eventually("B to ask about the profiles it has", async () => (await status(B)).state === "setup", 30_000, async () => dump("B status", await status(B)));
    await B.invoke("sync_first_choice", { uploadExisting: false });
    await eventually("Carol's first sync", async () => (await status(B)).state === "idle", 60_000, async () => dump("B status", await status(B)));
    const before = await profiles(B);
    // Carol deletes her account: the server forgets her and her data; the profiles stay on B.
    const wrong = await invokeError(B, "sync_delete_account", { password: "not her password" });
    assert.match(wrong ?? "", /wrong_password/, `deleting with a wrong password: ${wrong}`);
    await B.invoke("sync_delete_account", { password: carol.password });
    assert.equal((await status(B)).state, "off");
    assert.equal((await profiles(B)).length, before.length, "the profiles stay on the device");
    users = await A.invoke("sync_admin", { method: "GET", path: "/admin/users", body: null });
    assert.ok(!users.users.some((u) => u.email === carol.email), dump("users", users));
    const db = await srv.db();
    try {
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM users WHERE email = ?").get(carol.email).n), 0);
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM spaces WHERE owner_id NOT IN (SELECT id FROM users)").get().n), 0, "no space left without its owner");
    } finally {
      db.close();
    }
    const again = await invokeError(B, "sync_login", { server: relay.url, email: carol.email, password: carol.password });
    assert.match(again ?? "", /\[sync_wrong_login\]/, `signing in to the deleted account: ${again}`);
  });

  it("still holds no plain text on the server at the end (83)", { timeout: 60_000 }, async () => {
    const leaks = {};
    for (const [k, v] of Object.entries(SECRET)) {
      const hit = srv.filesContaining(v);
      if (hit.length) leaks[k] = hit.map((f) => f.slice(srv.dataDir.length));
    }
    assert.deepEqual(leaks, {}, "plain text found in the server's files");
    assert.ok(!Object.values(SECRET).some((v) => srv.logs(1_000_000).includes(v)), "the server's log has none of it");
  });
});
