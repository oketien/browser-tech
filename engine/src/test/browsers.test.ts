import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, describe, it } from "node:test";

// Everything the engine writes goes here; set before browsers.js reads its folders.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-browsers-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
for (const k of ["CAMOU_BROWSERS_DIR", "CAMOU_TMP_DIR", "CAMOU_CACHE_DIR"]) delete process.env[k];
// camoucore's own cache (Camouwolf's addons, fetched after an install) too.
process.env.XDG_CACHE_HOME = path.join(dataDir, "xdg-cache");

type Browsers = typeof import("../browsers.js");
let b: Browsers;

/* GitHub, answered from here: the release lists and the archives. */
type Answer = { status: number; statusText?: string; body: unknown };
let api: (url: URL) => Answer | null = () => null;
const assets = new Map<string, Buffer>();
const realFetch = globalThis.fetch;

let suffix = ""; // "lin.x86_64": this machine's asset names

function release(engine: "camoucat" | "camouwolf", id: string, zip: Buffer) {
  const repo = engine === "camoucat" ? "daijro/camoucat" : "CamouBrowser/camouwolf";
  const name = `${engine}-${id}-${suffix}.zip`;
  const url = `https://github.com/${repo}/releases/download/v${id}/${name}`;
  assets.set(url, zip);
  const at = new Date().toISOString();
  return {
    tag_name: `v${id}`,
    prerelease: false,
    created_at: at,
    assets: [{ id: assets.size, name, size: zip.length, digest: null, created_at: at, updated_at: at, browser_download_url: url }],
  };
}

async function fakeBuildZip(engine: "camoucat" | "camouwolf", marker: string): Promise<Buffer> {
  const { default: AdmZip } = (await import("adm-zip" as string)) as { default: new () => any };
  const zip = new AdmZip();
  // Where camoucore looks for the executable on this OS (Product.launchFiles):
  // an install without it is refused.
  const title = engine === "camoucat" ? "Camoucat" : "Camouwolf";
  const exe =
    process.platform === "win32"
      ? `${engine}.exe`
      : process.platform === "darwin"
        ? `${title}.app/Contents/MacOS/${engine}`
        : engine === "camoucat"
          ? "camoucat-bin"
          : "camouwolf";
  zip.addFile(`${engine}/${exe}`, Buffer.from(`#!/bin/sh\necho ${marker}\nexit 3\n`), "", 0o755);
  zip.addFile(`${engine}/README.txt`, Buffer.from(`${marker}\n`), "", 0o644);
  return zip.toBuffer();
}

async function installAndWait(engine: "camoucat" | "camouwolf", id: string) {
  const job = await b.install({ engine, id });
  for (let i = 0; i < 400 && b.listJobs().some((j) => j.jobId === job.jobId); i++) await new Promise((r) => setTimeout(r, 25));
  const got = b.listInstalled({ engine }).find((x) => x.id === id);
  assert.ok(got, `${engine} ${id} installed`);
  return got;
}

before(async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.host === "api.github.com") {
      const a = api(url);
      if (a) return new Response(JSON.stringify(a.body), { status: a.status, statusText: a.statusText ?? "" });
    }
    const bytes = assets.get(url.href);
    if (bytes) return new Response(new Uint8Array(bytes), { status: 200 });
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404, statusText: "Not Found" });
  }) as typeof fetch;
  b = await import("../browsers.js");
  const info = b.engineInfo(b.ENGINES.camoucat);
  suffix = `${info.os}.${info.arch}`;
});

after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe("build order", () => {
  it("compares the version first, then the build", () => {
    const wolf = (id: string) => ({ version: id.split("-")[0], build: id.split("-").slice(1).join("-") });
    // Every stable Camouwolf build is "1": camoucore alone finds these equal.
    assert.equal(b.compareBuilds("camouwolf", wolf("159.0.8200.10-1"), wolf("158.0.8127.36-1")), 1);
    assert.equal(b.compareBuilds("camouwolf", wolf("158.0.8127.36-1"), wolf("159.0.8200.10-1")), -1);
    assert.equal(b.compareBuilds("camouwolf", wolf("158.0.8127.36-alpha.2"), wolf("158.0.8127.36-1")), -1);
    assert.equal(b.compareBuilds("camoucat", wolf("159.0-beta.48"), wolf("158.0.1-beta.41")), 1);
    assert.equal(b.compareBuilds("camoucat", wolf("159.0-beta.48"), wolf("159.0-beta.50")), -1);
    assert.equal(b.compareBuilds("camoucat", wolf("159.0-beta.48"), wolf("159.0-beta.48")), 0);
  });
});

describe("update check", () => {
  it("finds a newer Camouwolf whose build part is the same, and lists installed builds newest first", async () => {
    const wolfOld = release("camouwolf", "158.0.8127.36-1", await fakeBuildZip("camouwolf", "old"));
    const wolfNew = release("camouwolf", "159.0.8200.10-1", await fakeBuildZip("camouwolf", "new"));
    const lists: Record<string, unknown[]> = { "/repos/CamouBrowser/camouwolf/releases": [wolfOld], "/repos/daijro/camoucat/releases": [] };
    api = (u) => (lists[u.pathname] ? { status: 200, body: lists[u.pathname] } : null);
    await installAndWait("camouwolf", "158.0.8127.36-1");
    lists["/repos/CamouBrowser/camouwolf/releases"] = [wolfNew, wolfOld];
    const wolf = (await b.checkUpdates({})).find((r) => r.engine === "camouwolf");
    assert.equal(wolf?.latest?.id, "159.0.8200.10-1");
    assert.equal(wolf?.newestInstalled, "158.0.8127.36-1");
    assert.equal(wolf?.updateAvailable, true, JSON.stringify(wolf));
    // Listed oldest first by GitHub: still newest first here.
    lists["/repos/CamouBrowser/camouwolf/releases"] = [wolfOld, wolfNew];
    const offered = await b.listAvailable({ engine: "camouwolf", refresh: true });
    assert.deepEqual(offered.versions.map((v) => v.id), ["159.0.8200.10-1", "158.0.8127.36-1"]);
    await installAndWait("camouwolf", "159.0.8200.10-1");
    assert.deepEqual(b.listInstalled({ engine: "camouwolf" }).map((x) => x.id), ["159.0.8200.10-1", "158.0.8127.36-1"]);
    assert.deepEqual(b.listInstalled({ engine: "camouwolf" })[0].inUseBy, []);
    const again = (await b.checkUpdates({})).find((r) => r.engine === "camouwolf");
    assert.equal(again?.updateAvailable, false, "the newest is installed");
  });

  it("reports a check GitHub refuses as failed, not from the list fetched before", async () => {
    api = () => ({ status: 403, statusText: "rate limit exceeded", body: { message: "API rate limit exceeded" } });
    const report = await b.checkUpdates({});
    for (const r of report) {
      assert.equal(r.updateAvailable, false);
      assert.match(r.error ?? "", /403.*rate limit/, `${r.engine}: ${JSON.stringify(r)}`);
    }
  });

  it("gives the main repo's error for Camoucat, not the dead fallback's 404", async () => {
    api = (u) =>
      u.pathname === "/repos/daijro/camoucat/releases"
        ? { status: 502, statusText: "Bad Gateway", body: { message: "Server Error" } }
        : { status: 404, statusText: "Not Found", body: { message: "Not Found" } };
    const list = await b.listAvailable({ engine: "camoucat", refresh: true }).catch((e: Error) => ({ error: e.message }));
    assert.match(list.error ?? "", /502.*daijro\/camoucat/, JSON.stringify(list));
    assert.doesNotMatch(list.error ?? "", /camoufox\/camoufox/);
  });
});

describe("checking an install", () => {
  let exe = "";
  const dir = () => path.join(dataDir, "browsers", "camoucat", "159.0-beta.99");

  it("notices changed bytes of the same size, and says when only sizes could be compared", async () => {
    const zip = await fakeBuildZip("camoucat", "build-99");
    const list = [release("camoucat", "159.0-beta.99", zip)];
    api = (u) => (u.pathname === "/repos/daijro/camoucat/releases" ? { status: 200, body: list } : null);
    await b.listAvailable({ engine: "camoucat", refresh: true });
    exe = (await installAndWait("camoucat", "159.0-beta.99")).executable;
    const fresh = await b.verify({ engine: "camoucat", id: "159.0-beta.99" });
    assert.equal(fresh.ok, true, JSON.stringify(fresh));
    assert.equal(fresh.hashed, true);
    const readme = path.join(dir(), "README.txt");
    fs.writeFileSync(readme, "x".repeat(fs.statSync(readme).size));
    const changed = await b.verify({ engine: "camoucat", id: "159.0-beta.99" });
    assert.equal(changed.ok, false);
    assert.deepEqual(changed.changed, ["README.txt"]);
    // A manifest from before the hashes: sizes only, and it says so.
    const file = path.join(dir(), ".camou-install.json");
    const m = JSON.parse(fs.readFileSync(file, "utf8"));
    m.files = m.files.map(([p, s]: [string, number]) => [p, s]);
    fs.writeFileSync(file, JSON.stringify(m));
    const legacy = await b.verify({ engine: "camoucat", id: "159.0-beta.99" });
    assert.deepEqual([legacy.ok, legacy.hashed], [true, false]);
  });

  it("names the damage after a failed launch", () => {
    assert.equal(b.damagedBuild(exe), null);
    fs.rmSync(path.join(dir(), "README.txt"));
    assert.match(b.damagedBuild(exe) ?? "", /^Camoucat 159\.0-beta\.99 is damaged \(1 file missing: README\.txt\)$/);
    assert.equal(b.damagedBuild(path.join(dataDir, "browsers", "camoucat", "nope", "camoucat-bin")), null);
    assert.equal(b.damagedBuild("/usr/bin/true"), null);
  });

  it("removes a build no browser runs from", () => {
    assert.deepEqual(b.remove({ engine: "camoucat", id: "159.0-beta.99" }), { removed: true });
    assert.ok(!fs.existsSync(dir()));
  });
});
