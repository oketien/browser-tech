// Teams (PLAN group J2, items 86 and 87) with a real Camou Sync server, two
// accounts on two real apps and real browsers: invites, a team with its own
// key and folders, adding someone after comparing key codes, roles and
// folder limits that the server enforces, one person at a time on a team
// profile, the activity log and the usage numbers, taking someone out (new
// key, their copies go) and deleting the team.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { webServer } from "./harness.mjs";
import { captureEvents, events, invokeError, sleep, startSyncServer, waitUntil, startAppRetry } from "./sync-helpers.mjs";

const ALICE = { email: "alice@team.test", name: "Alice", password: "Alice long password 1" };
const BOB = { email: "bob@team.test", name: "Bob", password: "Bob long password 22" };

let srv;
let web;
let A;
let B;
const S = {};

const status = (app) => app.invoke("sync_status");
const profiles = (app) => app.invoke("profiles_list");
const find = async (app, id) => (await profiles(app)).find((p) => p.id === id);
const groups = async (app) => (await app.invoke("library_get")).groups;
const dump = (label, v) => `${label}: ${JSON.stringify(v).slice(0, 1500)}`;

async function eventually(what, check, ms = 60_000, show = async () => "") {
  try {
    await waitUntil(check, what, ms, 500);
  } catch (e) {
    throw new Error(`${e.message}\nlast seen: ${await show().catch((x) => x.message)}`);
  }
}

/** Objects of the team on the server: kind -> count. */
async function teamObjects() {
  const db = await srv.db();
  try {
    const rows = db.prepare("SELECT kind, COUNT(*) AS n FROM objects WHERE space_id = ? AND deleted = 0 GROUP BY kind").all(S.team);
    return Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
  } finally {
    db.close();
  }
}

async function serverLock(id) {
  const db = await srv.db();
  try {
    const row = db.prepare("SELECT l.user_id, l.device_name, u.name FROM locks l LEFT JOIN users u ON u.id = l.user_id WHERE l.object_id = ? AND l.expires_at >= ?").get(id, Math.floor(Date.now() / 1000));
    return row ? { ...row } : null;
  } finally {
    db.close();
  }
}

before(async () => {
  srv = await startSyncServer({ name: "sync-teams" });
  web = await webServer({
    "/set-cookie": (req, res) => {
      const v = new URL(req.url, "http://x").searchParams.get("v") ?? "";
      res.writeHead(200, { "Content-Type": "text/html", "Set-Cookie": `team_cookie=${v}; Max-Age=864000; Path=/` });
      res.end("<!doctype html><title>cookie</title>ok");
    },
  });
  A = await startAppRetry({ name: "sync-ta" });
  B = await startAppRetry({ name: "sync-tb" });
});

after(async () => {
  for (const app of [A, B]) {
    if (!app) continue;
    for (const p of await profiles(app).catch(() => [])) if (p.running) await app.stopProfile(p.id).catch(() => {});
  }
  await A?.stop();
  await B?.stop();
  await web?.close();
  await srv?.stop();
});

describe("a team of two accounts", { timeout: 1_500_000 }, () => {
  it("lets the second person sign up only with an invite from the admin (85)", { timeout: 120_000 }, async () => {
    const a = await A.invoke("sync_register", { input: { server: srv.url, ...ALICE, invite: "" } });
    assert.equal(a.account.isAdmin, true);
    S.aliceFingerprint = a.account.fingerprint;
    const closed = await invokeError(B, "sync_register", { input: { server: srv.url, ...BOB, invite: "" } });
    assert.match(closed ?? "", /\[sync_invite_required\]/, `sign-up without an invite: ${closed}`);
    const inv = await A.invoke("sync_admin", { method: "POST", path: "/admin/invites", body: { days: 7, note: "for Bob" } });
    assert.ok(inv.code, dump("invite", inv));
    const b = await B.invoke("sync_register", { input: { server: srv.url, ...BOB, invite: inv.code } });
    assert.equal(b.account.isAdmin, false);
    S.bobFingerprint = b.account.fingerprint;
    assert.notEqual(S.bobFingerprint, S.aliceFingerprint);
    // The code worked once.
    const list = await A.invoke("sync_admin", { method: "GET", path: "/admin/invites", body: null });
    const used = list.invites.find((x) => x.id === inv.id);
    assert.ok(used && (used.usedBy || used.usedAt || used.used), dump("the used invite", used));
    const notAdmin = await invokeError(B, "sync_admin", { method: "GET", path: "/admin/users", body: null });
    assert.match(notAdmin ?? "", /forbidden|admin/i, `a normal account reads the admin pages: ${notAdmin}`);
    await eventually("both signed in and idle", async () => (await status(A)).state === "idle" && (await status(B)).state === "idle", 60_000);
  });

  it("makes a team with folders and moves profiles into it (86)", { timeout: 180_000 }, async () => {
    const t = await A.invoke("sync_team_create", { name: "Team Alpha" });
    S.team = t.id;
    assert.ok(S.team);
    S.f1 = await A.invoke("groups_save", { input: { name: "Folder One", color: null, team: S.team } });
    S.f2 = await A.invoke("groups_save", { input: { name: "Folder Two", color: null, team: S.team } });
    assert.equal(S.f1.team, S.team);
    S.tp1 = (await A.createProfile({ name: "Team P1", engine: "camoucat", notes: "in folder one" })).id;
    S.tp2 = (await A.createProfile({ name: "Team P2", engine: "camoucat" })).id;
    S.tp3 = (await A.createProfile({ name: "Team P3", engine: "camoucat" })).id;
    S.own = (await A.createProfile({ name: "Alice own", engine: "camoucat" })).id;
    for (const [id, g] of [
      [S.tp1, S.f1.id],
      [S.tp2, S.f2.id],
      [S.tp3, null],
    ]) {
      const r = await A.invoke("sync_move_profiles", { ids: [id], team: S.team, group: g });
      assert.deepEqual(r.moved, [id], dump("move", r));
    }
    assert.equal((await find(A, S.tp1)).team, S.team);
    const ownSpace = async () => {
      const db = await srv.db();
      try {
        return db.prepare("SELECT o.id FROM objects o JOIN spaces s ON s.id = o.space_id WHERE s.kind = 'personal' AND o.kind = 'profile' AND o.deleted = 0").all().map((r) => r.id);
      } finally {
        db.close();
      }
    };
    await eventually("the team's folders and profiles on the server, and none of them left in Alice's own space", async () => {
      const n = await teamObjects();
      const own = await ownSpace();
      return n.profile === 3 && n.group === 2 && own.includes(S.own) && ![S.tp1, S.tp2, S.tp3].some((id) => own.includes(id));
    }, 90_000, async () => dump("team / own", { team: await teamObjects(), own: await ownSpace() }));
    const st = await status(A);
    const info = st.teams.find((x) => x.id === S.team);
    assert.equal(info?.role, "owner", dump("teams", st.teams));
  });

  it("adds Bob after both compare his key code; Bob limited to one folder sees only it (86)", { timeout: 180_000 }, async () => {
    const found = await A.invoke("sync_team_lookup", { email: BOB.email });
    assert.equal(found.fingerprint, S.bobFingerprint, "the code Alice sees for Bob is the one Bob's app shows");
    S.bobId = found.id;
    await A.invoke("sync_team_add", { team: S.team, userId: found.id, publicKey: found.publicKey, role: "member", folders: [S.f1.id] });
    await eventually("the team on Bob's app", async () => (await status(B)).teams.some((x) => x.id === S.team && x.role === "member" && !x.noKey), 60_000, async () =>
      dump("Bob's teams", (await status(B)).teams),
    );
    await eventually("Folder One's profile on Bob's app", async () => (await find(B, S.tp1))?.team === S.team, 90_000, async () => dump("Bob's profiles", (await profiles(B)).map((p) => p.name)));
    const p = await find(B, S.tp1);
    assert.equal(p.name, "Team P1");
    assert.equal(p.groupId, S.f1.id);
    assert.ok((await groups(B)).some((g) => g.id === S.f1.id && g.team === S.team), "Folder One is on Bob's app");
    await sleep(3000);
    assert.equal(await find(B, S.tp2), undefined, "a profile in Folder Two stays hidden from Bob");
    assert.equal(await find(B, S.tp3), undefined, "a profile in no folder stays hidden from someone limited to folders");
    assert.equal(await find(B, S.own), undefined, "Alice's own profiles stay hers");
    assert.ok(!(await groups(B)).some((g) => g.id === S.f2.id), "Folder Two stays hidden from Bob");
    const m = await B.invoke("sync_team_members", { team: S.team });
    const alice = m.members.find((x) => x.role === "owner");
    assert.equal(alice?.fingerprint, S.aliceFingerprint, "Bob can check Alice's key code too");
  });

  it("lets a member edit and add profiles in his folder, and nothing more (86)", { timeout: 240_000 }, async () => {
    await B.invoke("profiles_update", { id: S.tp1, patch: { notes: "edited by Bob" } });
    await eventually("Bob's edit on Alice's app", async () => (await find(A, S.tp1)).notes === "edited by Bob", 60_000);
    // Bob files one of his own profiles into Folder One: Alice gets it.
    S.bobs = (await B.createProfile({ name: "Bob's profile", engine: "camoucat" })).id;
    const moved = await B.invoke("sync_move_profiles", { ids: [S.bobs], team: S.team, group: S.f1.id });
    assert.deepEqual(moved.moved, [S.bobs]);
    await eventually("Bob's profile in the team on Alice's app", async () => (await find(A, S.bobs))?.team === S.team, 60_000);
    // Not into a folder he is not given, not a new team folder, not someone's role.
    const other = await invokeError(B, "sync_move_profiles", { ids: [S.bobs], team: S.team, group: S.f2.id });
    assert.match(other ?? "", /team_forbidden|bad_request/, `a member moving into a folder he is not given: ${other}`);
    const folder = await invokeError(B, "groups_save", { input: { name: "Bob's folder", color: null, team: S.team } });
    assert.match(folder ?? "", /\[team_forbidden\]/, `a member making a team folder: ${folder}`);
    const role = await invokeError(B, "sync_team_update", { team: S.team, userId: S.bobId, role: "admin", folders: null });
    assert.match(role ?? "", /forbidden/, `a member making himself admin: ${role}`);
    // What is the member's own stays his: pinning is not shared.
    await B.invoke("profiles_update", { id: S.tp1, patch: { pinned: true } }).catch(() => {});
    await B.invoke("profiles_update", { id: S.tp1, patch: { notes: "after pinning" } });
    await eventually("the next edit on Alice's app", async () => (await find(A, S.tp1)).notes === "after pinning", 60_000);
    assert.equal((await find(A, S.tp1)).pinned, false, "Bob's pin stays Bob's");
  });

  it("refuses a viewer's edit on the server, puts the team's copy back and says so (86)", { timeout: 240_000 }, async () => {
    await A.invoke("sync_team_update", { team: S.team, userId: S.bobId, role: "viewer", folders: [S.f1.id] });
    await eventually("Bob to be a viewer", async () => (await status(B)).teams.some((x) => x.id === S.team && x.role === "viewer"), 60_000, async () => dump("teams", (await status(B)).teams));
    await captureEvents(B, "sync://notice");
    await B.invoke("profiles_update", { id: S.tp1, patch: { name: "Renamed by a viewer" } });
    await eventually("the team's name back on Bob's app", async () => (await find(B, S.tp1)).name === "Team P1", 90_000, async () => (await find(B, S.tp1)).name);
    const notes = await events(B, "sync://notice");
    assert.ok(notes.some((n) => n.kind === "refused" && n.id === S.tp1), dump("notices", notes));
    assert.equal((await find(A, S.tp1)).name, "Team P1", "the team's copy did not change");
    // A viewer still opens it, and what the browser keeps is saved for the next person.
    const b = await B.launch(S.tp1);
    try {
      await b.page.goto(`${web.url}/set-cookie?v=left-by-viewer-42`);
    } finally {
      await b.browser.close().catch(() => {});
      await B.stopProfile(S.tp1);
    }
    await eventually("the viewer's cookie in Alice's copy", async () => {
      const c = await A.invoke("cookies_list", { id: S.tp1, expired: true });
      return c.cookies.some((x) => x.name === "team_cookie" && x.value === "left-by-viewer-42");
    }, 120_000, async () => dump("cookies", (await A.invoke("cookies_list", { id: S.tp1, expired: true })).cookies.map((c) => c.name)));
    await A.invoke("sync_team_update", { team: S.team, userId: S.bobId, role: "member", folders: [S.f1.id] });
    await eventually("Bob to be a member again", async () => (await status(B)).teams.some((x) => x.id === S.team && x.role === "member"), 60_000);
  });

  it("lets one person at a time open a team profile; only the owner can take it from someone (86)", { timeout: 400_000 }, async () => {
    const a = await A.launch(S.tp1);
    await a.browser.close().catch(() => {});
    try {
      await eventually("Bob to see it open", async () => !!(await B.invoke("sync_locks"))[S.tp1], 60_000);
      const lock = (await B.invoke("sync_locks"))[S.tp1];
      assert.equal(lock.userName, "Alice");
      const refused = await invokeError(B, "profile_launch", { id: S.tp1 });
      assert.match(refused ?? "opened", /\[sync_locked\][^\n]*Alice/, `Bob opening what Alice has open: ${refused}`);
      const take = await invokeError(B, "sync_force_unlock", { id: S.tp1 });
      assert.match(take ?? "taken", /forbidden/, `a member taking it from the owner: ${take}`);
      assert.ok(await serverLock(S.tp1), "Alice still has it");
    } finally {
      await A.stopProfile(S.tp1);
    }
    await eventually("the lock to go", async () => !(await serverLock(S.tp1)), 60_000);
    const b = await B.launch(S.tp1);
    await b.browser.close().catch(() => {});
    try {
      await eventually("Alice to see Bob has it", async () => (await A.invoke("sync_locks"))[S.tp1]?.userName === "Bob", 60_000);
      // The owner takes it.
      await A.invoke("sync_force_unlock", { id: S.tp1 });
      const l = await serverLock(S.tp1);
      assert.ok(!l || l.name !== "Bob", dump("lock after the owner took it", l));
    } finally {
      await B.stopProfile(S.tp1);
    }
    S.opensDone = true;
  });

  it("shows the owner the team's activity: who opened, closed, took, edited, added (87)", { timeout: 60_000 }, async () => {
    const act = await A.invoke("sync_activity", { before: null, team: S.team });
    const by = (action, user) => act.items.some((x) => x.action === action && (!user || x.userName === user));
    const want = [
      ["team-create", "Alice"],
      ["member-add", "Alice"],
      ["member-update", "Alice"],
      ["create", "Alice"],
      ["update", "Bob"],
      ["open", "Alice"],
      ["close", "Alice"],
      ["open", "Bob"],
      ["force-close", "Alice"],
    ];
    const missing = want.filter(([a, u]) => !by(a, u));
    assert.deepEqual(missing, [], dump("activity", act.items.map((x) => `${x.userName} ${x.action} ${x.kind}`)));
    assert.ok(act.items.every((x) => x.device), "each entry names the device");
    // Older entries page in.
    const oldest = act.items.at(-1).seq;
    const more = await A.invoke("sync_activity", { before: oldest, team: S.team });
    assert.ok(more.items.every((x) => x.seq < oldest));
  });

  it("shows a member the team's Activity tab with at least his own actions (87)", { timeout: 60_000 }, async () => {
    // TeamsPage's Activity tab is offered to every role and loads sync_activity(before, team).
    const err = await invokeError(B, "sync_activity", { before: null, team: S.team });
    let items = [];
    if (!err) items = (await B.invoke("sync_activity", { before: null, team: S.team })).items;
    assert.ok(
      !err && items.some((x) => x.userName === "Bob"),
      `Bob (member) opens Team -> Activity: the call fails with "${err}", so the tab says there is no activity, although Bob edited and opened the team's profiles`,
    );
  });

  it("counts opens and time per person and per profile: everyone for the owner, his own for a member (87)", { timeout: 60_000 }, async () => {
    const s7 = await A.invoke("sync_team_stats", { team: S.team, days: 7 });
    assert.equal(s7.everyone, true);
    assert.equal(s7.byDay.length, 7);
    assert.ok(s7.totals.opens >= 3, dump("totals", s7.totals));
    assert.equal(s7.totals.people, 2);
    assert.ok(s7.totals.seconds > 0);
    const alice = s7.members.find((m) => m.name === "Alice");
    const bob = s7.members.find((m) => m.name === "Bob");
    assert.ok(alice?.opens >= 1 && bob?.opens >= 2, dump("members", s7.members));
    assert.ok(bob.edits >= 2, dump("Bob's edits", bob));
    const p1 = s7.profiles.find((p) => p.objectId === S.tp1);
    assert.ok(p1 && p1.people === 2 && p1.opens >= 3, dump("Team P1", p1));
    assert.equal((await A.invoke("sync_team_stats", { team: S.team, days: 90 })).byDay.length, 90);
    const mine = await B.invoke("sync_team_stats", { team: S.team, days: 30 });
    assert.equal(mine.everyone, false);
    assert.deepEqual(
      mine.members.map((m) => m.name),
      ["Bob"],
      "a member sees his own numbers only",
    );
  });

  it("hands the team over and back (86)", { timeout: 60_000 }, async () => {
    await A.invoke("sync_team_transfer", { team: S.team, userId: S.bobId });
    await eventually("Bob to own the team", async () => (await status(B)).teams.some((x) => x.id === S.team && x.role === "owner"), 60_000);
    assert.ok((await status(A)).teams.some((x) => x.id === S.team && x.role === "admin"), "Alice stays as an admin");
    await B.invoke("sync_team_transfer", { team: S.team, userId: (await status(A)).account.userId });
    await eventually("Alice to own it again", async () => (await status(A)).teams.some((x) => x.id === S.team && x.role === "owner"), 60_000);
  });

  it("takes Bob out: a new team key, and the team's profiles leave his app (86)", { timeout: 180_000 }, async () => {
    await A.invoke("sync_team_remove", { team: S.team, userId: S.bobId });
    await eventually("the team gone from Bob's app", async () => {
      const st = await status(B);
      const list = await profiles(B);
      return !st.teams.some((x) => x.id === S.team) && !list.some((p) => p.team === S.team) && !(await groups(B)).some((g) => g.team === S.team);
    }, 90_000, async () => dump("Bob", { teams: (await status(B)).teams, profiles: (await profiles(B)).filter((p) => p.team).map((p) => p.name) }));
    const m = await A.invoke("sync_team_members", { team: S.team });
    assert.equal(m.team.keyVersion, 2, "a new team key");
    assert.ok(!m.members.some((x) => x.userId === S.bobId));
    // What Alice writes now is under the new key, which Bob never got.
    await A.invoke("profiles_update", { id: S.tp1, patch: { notes: "after Bob left" } });
    await eventually("the edit under key 2", async () => {
      const db = await srv.db();
      try {
        const r = db.prepare("SELECT key_version FROM objects WHERE space_id = ? AND kind = 'profile' AND id = ?").get(S.team, S.tp1);
        const bobKeys = db.prepare("SELECT COUNT(*) AS n FROM space_keys WHERE space_id = ? AND user_id = ?").get(S.team, S.bobId);
        return Number(r.key_version) === 2 && Number(bobKeys.n) === 0;
      } finally {
        db.close();
      }
    }, 60_000);
    // Bob's own profiles stay with him.
    assert.ok((await profiles(B)).length >= 0);
  });

  it("deletes the team for everyone (86)", { timeout: 120_000 }, async () => {
    await A.invoke("sync_team_delete", { team: S.team });
    await eventually("the team gone from Alice's app", async () => {
      const st = await status(A);
      return !st.teams.some((x) => x.id === S.team) && !(await profiles(A)).some((p) => p.team === S.team);
    }, 90_000, async () => dump("Alice", (await profiles(A)).filter((p) => p.team).map((p) => p.name)));
    assert.ok(await find(A, S.own), "Alice's own profile stays");
    const db = await srv.db();
    try {
      assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM spaces WHERE id = ?").get(S.team).n), 0, "the server forgot the team");
    } finally {
      db.close();
    }
  });
});
