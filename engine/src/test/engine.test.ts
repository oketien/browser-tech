import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const main = path.resolve(here, "..", "main.js");
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-engine-test-"));
process.env.CAMOU_DATA_DIR = dataDir;

const payload = Buffer.alloc(3 * 1024 * 1024, 7);
let server: http.Server;
let base = "";

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/file") {
      res.writeHead(200, { "content-length": String(payload.length) });
      res.end(payload);
    } else if (req.url === "/slow") {
      res.writeHead(200, { "content-length": String(payload.length) });
      res.write(payload.subarray(0, 1024));
      // never finishes: the test cancels
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("download", () => {
  it("hashes while streaming and reports progress", async () => {
    const { downloadToFile } = await import("../download.js");
    const dest = path.join(dataDir, "a.bin");
    let reports = 0;
    const r = await downloadToFile(`${base}/file`, dest, new AbortController().signal, () => reports++);
    assert.equal(r.size, payload.length);
    assert.equal(r.sha256, createHash("sha256").update(payload).digest("hex"));
    assert.equal(fs.statSync(dest).size, payload.length);
    assert.ok(reports >= 1);
  });

  it("cancels", async () => {
    const { downloadToFile } = await import("../download.js");
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 200);
    await assert.rejects(downloadToFile(`${base}/slow`, path.join(dataDir, "b.bin"), ctl.signal, () => {}), /cancelled/);
  });

  it("fails on HTTP errors", async () => {
    const { downloadToFile } = await import("../download.js");
    await assert.rejects(downloadToFile(`${base}/missing`, path.join(dataDir, "c.bin"), new AbortController().signal, () => {}), /HTTP 404/);
  });
});

describe("rpc process", () => {
  it("answers on stdout with protocol lines only", async () => {
    const child = spawn(process.execPath, [main], {
      env: { ...process.env, CAMOU_DATA_DIR: dataDir, CAMOUCAT_TELEMETRY: "0", CAMOUWOLF_TELEMETRY: "0" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines: Record<string, unknown>[] = [];
    let buf = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(JSON.parse(buf.slice(0, i)));
        buf = buf.slice(i + 1);
      }
    });
    const send = (m: unknown) => child.stdin.write(`${JSON.stringify(m)}\n`);
    send({ id: 1, method: "engine.info" });
    send({ id: 2, method: "nope" });
    send({ id: 3, method: "browsers.installed" });
    send({ id: 4, method: "browsers.remove", params: { engine: "camouwolf", id: "../../etc" } });
    send({ id: 5, method: "browsers.available", params: { engine: "netscape" } });
    const wait = async (id: number) => {
      // Generous: a cold start on a slow disk takes seconds.
      for (let i = 0; i < 2400; i++) {
        const m = lines.find((l) => l.id === id);
        if (m) return m as { result?: any; error?: { message: string; code: string } };
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`no reply ${id}`);
    };
    try {
    const info = await wait(1);
    assert.equal(info.result.telemetry, false);
    assert.deepEqual(info.result.engines.map((e: { id: string }) => e.id), ["camouwolf", "camoucat"]);
    assert.equal((await wait(2)).error?.code, "unknown_method");
    assert.deepEqual((await wait(3)).result, []);
    assert.equal((await wait(4)).error?.code, "bad_request");
    assert.equal((await wait(5)).error?.code, "bad_request");
    } catch (e) {
      child.kill();
      throw e;
    }
    child.stdin.end();
    const code = await new Promise((r) => child.on("exit", r));
    assert.equal(code, 0);
  });
});

describe("unzip", () => {
  it("keeps modes and links, flattens a single root folder", async () => {
    const { default: AdmZip } = (await import("adm-zip" as string)) as { default: new () => any };
    const { extractZip, flattenSingleRoot } = await import("../unzip.js");
    const zip = new AdmZip();
    zip.addFile("pkg/bin/browser", Buffer.from("#!/bin/sh\necho hi\n"), "", 0o755);
    zip.addFile("pkg/lib/data.txt", Buffer.from("data"), "", 0o644);
    zip.addFile("pkg/bin/alias", Buffer.from("browser"), "");
    zip.getEntry("pkg/bin/alias").attr = ((0o120777 << 16) >>> 0);
    const file = path.join(dataDir, "t.zip");
    zip.writeZip(file);
    const out = path.join(dataDir, "out");
    let reports = 0;
    await extractZip(file, out, new AbortController().signal, () => reports++);
    flattenSingleRoot(out);
    assert.equal(fs.readFileSync(path.join(out, "lib/data.txt"), "utf8"), "data");
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(path.join(out, "bin/browser")).mode & 0o777, 0o755);
      assert.equal(fs.readlinkSync(path.join(out, "bin/alias")), "browser");
    }
    assert.ok(reports >= 1);
  });

  it("refuses paths and links that leave the folder", async () => {
    const { safeJoin, extractZip } = await import("../unzip.js");
    const root = path.join(dataDir, "root");
    assert.throws(() => safeJoin(root, "../evil"), /unsafe/);
    assert.throws(() => safeJoin(root, "a/../../evil"), /unsafe/);
    assert.throws(() => safeJoin(root, "/etc/passwd"), /unsafe/);
    assert.throws(() => safeJoin(root, "C:/x"), /unsafe/);
    assert.equal(safeJoin(root, "a/b"), path.join(root, "a", "b"));

    const { default: AdmZip } = (await import("adm-zip" as string)) as { default: new () => any };
    const zip = new AdmZip();
    zip.addFile("link", Buffer.from("../../outside"), "");
    zip.getEntry("link").attr = ((0o120777 << 16) >>> 0);
    const file = path.join(dataDir, "bad.zip");
    zip.writeZip(file);
    await assert.rejects(extractZip(file, path.join(dataDir, "bad"), new AbortController().signal, () => {}), /unsafe link/);
  });
});
