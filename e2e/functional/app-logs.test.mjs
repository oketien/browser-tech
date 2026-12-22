// PLAN A item 12: the log files, the live log the viewer shows, its
// commands (list, read, clear), diagnostics and the bug report archive.
//
// The app runs in a time zone whose date differs from the UTC date, as it
// does every day in Vietnam (UTC+7) between 00:00 and 07:00 local time.

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { root, waitUntil } from "./harness.mjs";
import { dateIn, logText, readZip, startAppPatient, zoneWithOtherDate } from "./app-helpers.mjs";

const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
const TZ = zoneWithOtherDate();

let app;

before(async () => {
  app = await startAppPatient({ name: "app-logs", env: { TZ } });
});

after(async () => {
  await app?.stop();
});

const logsDir = () => path.join(app.data, "logs");

describe("logs, diagnostics and the bug report (12)", { timeout: 600_000 }, () => {
  it("writes what the app logs to the daily file and the live feed, and the viewer reads it back", async () => {
    const mark = `viewer-mark-${Date.now()}`;
    await app.invoke("log_from_frontend", { level: "warn", message: mark });
    const live = await app.invoke("log_entries");
    const entry = live.find((e) => e.message.includes(mark));
    assert.ok(entry, "the live log has the line");
    assert.equal(entry.level, "WARN");
    assert.equal(entry.target, "camou_manager_lib::ui");

    const files = await app.invoke("log_files");
    assert.ok(files.length >= 1, "at least one log file");
    for (const f of files) assert.match(f.name, /^camou-manager\.log\.\d{4}-\d{2}-\d{2}$/);
    const names = files.map((f) => f.name);
    assert.deepEqual(names, [...names].sort().reverse(), "newest first");

    let lines = [];
    await waitUntil(async () => {
      lines = await app.invoke("read_log_file", { name: files[0].name, maxLines: 50 });
      return lines.some((l) => l.includes(mark));
    }, "the line in the newest log file", 10_000);
    assert.ok(lines.length <= 50);
    assert.equal((await app.invoke("read_log_file", { name: files[0].name, maxLines: 2 })).length, 2, "maxLines is honoured");
  });

  it("reads only log files by name: no other files, no paths", async () => {
    for (const name of ["../settings.json", "settings.json", "camou-manager.log/../../settings.json", "camou-manager.log.2026-01-01/../../vault.key", "..\\vault.key"]) {
      await assert.rejects(app.invoke("read_log_file", { name, maxLines: 5 }), /invalid log file name/, name);
    }
    await assert.rejects(app.invoke("read_log_file", { name: "camou-manager.log.1999-01-01", maxLines: 5 }), (e) => e.message.length > 0, "a file that is not there");
  });

  it("collects diagnostics about this system without the host name", async () => {
    const d = await app.invoke("get_diagnostics");
    assert.equal(d.appVersion, version);
    assert.equal(d.portable, true);
    assert.equal(d.dataDir, app.data);
    assert.ok(d.cpuCores > 0 && d.totalMemoryMb > 0, "CPU and memory");
    assert.ok(d.dataDiskTotalMb > 0 && d.dataDiskFreeMb > 0, "the data disk");
    assert.ok(d.osName && d.kernelVersion && d.webviewVersion, `OS, kernel and WebView versions (${d.osName}, ${d.kernelVersion}, ${d.webviewVersion})`);
    assert.equal(d.hostnameHidden, true);
    assert.ok(!JSON.stringify(d).includes(os.hostname()), "the host name is not in the diagnostics");
  });

  it("exports a bug report zip: diagnostics, settings with secrets masked, recent logs, the live log and the note", { timeout: 60_000 }, async () => {
    const gh = `ghp_${"A1b2C3d4E5f6".repeat(3)}`;
    await app.invoke("update_settings", { patch: { githubToken: gh, updatePubkey: "UPDATE-PUBKEY-VALUE" } });
    const mark = `report-mark-${Date.now()}`;
    await app.invoke("log_from_frontend", { level: "info", message: mark });
    await waitUntil(() => logText(app).includes(mark), "the mark in the log file", 10_000);
    const dest = path.join(app.work, "report.zip");
    const note = "It broke after I used socks5://bob:hunter2pw@10.0.0.9:1080 and password=supersecret1";
    await app.invoke("export_bug_report", { path: dest, note });
    assert.equal(fs.statSync(dest).mode & 0o777, 0o600, "the report is readable by this user only");

    const zip = readZip(dest);
    const names = [...zip.keys()];
    for (const want of ["diagnostics.json", "settings.json", "note.txt", "recent-live-log.json"]) assert.ok(names.includes(want), `${want} in ${names}`);
    const logs = names.filter((n) => n.startsWith("logs/camou-manager.log."));
    assert.ok(logs.length >= 1, `log files in the report: ${names}`);
    assert.ok(logs.some((n) => zip.get(n).toString("utf8").includes(mark)), "the current log is in the report");

    const diag = JSON.parse(zip.get("diagnostics.json").toString("utf8"));
    assert.equal(diag.appVersion, version);
    const settings = JSON.parse(zip.get("settings.json").toString("utf8"));
    assert.deepEqual([settings.githubToken, settings.apiToken, settings.updatePubkey], ["***", "***", "***"], "secrets masked in settings.json");
    const all = names.map((n) => zip.get(n).toString("utf8")).join("\n");
    for (const secret of [gh, app.apiToken, "hunter2pw", "supersecret1"]) assert.ok(!all.includes(secret), `"${secret.slice(0, 6)}…" is not in the report`);
    const noteText = zip.get("note.txt").toString("utf8");
    assert.ok(noteText.includes("It broke after I used"), "the note is there");
    const liveLog = JSON.parse(zip.get("recent-live-log.json").toString("utf8"));
    assert.ok(Array.isArray(liveLog) && liveLog.some((e) => e.message.includes(mark)), "the live log is there");

    await assert.rejects(app.invoke("export_bug_report", { path: path.join(app.work, "no-such-dir", "r.zip"), note: "" }), (e) => e.message.length > 0);
  });

  it(`clears the logs and keeps logging into today's file (local date ${dateIn(TZ)}, UTC date ${dateIn("UTC")})`, { timeout: 60_000 }, async () => {
    const old = path.join(logsDir(), "camou-manager.log.2026-01-01");
    fs.writeFileSync(old, "an old line\n");
    const current = (await app.invoke("log_files")).map((f) => f.name).filter((n) => n !== path.basename(old));
    const removed = await app.invoke("clear_logs");
    assert.ok(removed >= 1, "older files removed");
    assert.ok(!fs.existsSync(old), "the old file is gone");
    assert.deepEqual(
      (await app.invoke("log_entries")).filter((e) => !e.message.includes("logs cleared")),
      [],
      "the live log is empty",
    );
    const mark = `after-clear-${Date.now()}`;
    await app.invoke("log_from_frontend", { level: "info", message: mark });
    const files = () => fs.readdirSync(logsDir()).filter((n) => n.startsWith("camou-manager.log"));
    try {
      await waitUntil(() => files().some((n) => fs.readFileSync(path.join(logsDir(), n), "utf8").includes(mark)), "a line logged after clearing to reach a log file", 10_000);
    } catch {
      assert.fail(
        `after "clear logs" nothing logged reaches a file any more: the file being written (${current.join(", ")}) was deleted instead of emptied; files now: [${files().join(", ")}]`,
      );
    }
    assert.ok((await app.invoke("read_log_file", { name: (await app.invoke("log_files"))[0].name, maxLines: 20 })).some((l) => l.includes(mark)), "the viewer shows the new line");
  });
});
