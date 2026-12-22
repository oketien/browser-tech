// The proxy library (PLAN F 53, 54, 56, and reading the links and configs of
// 58 to 60): add, edit, delete and group proxies; import a pasted list in
// every form the importer documents, with duplicates and bad lines reported;
// export as text and as a 0600 file; hand proxies out to many profiles (least
// used, in turn, at random); the local API's proxy routes. Nothing is opened
// in a browser here (see proxy-traffic.test.mjs).

import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { startPatientApp } from "./proxy-app.mjs";

let app;

before(async () => {
  app = await startPatientApp({ name: "proxy-library" });
});

after(async () => {
  await app?.stop();
});

const list = () => app.invoke("proxies_list");
const save = (entry) => app.invoke("proxies_save", { entry });
const importText = (text, more = {}) => app.invoke("proxies_import", { input: { text, kind: "http", group: "", rotateUrl: "", name: "", ...more } });
const byHost = (all, host, port) => all.find((p) => p.host === host && (port === undefined || p.port === port));
const rejects = async (promise, re, what) => {
  await assert.rejects(promise, (e) => {
    assert.match(e.message, re, `${what}: unexpected error ${e.message}`);
    return true;
  });
};

const UUID = "b831381d-6324-4d53-ad4f-8cda48b30811";
const vmessLink = (o) => `vmess://${Buffer.from(JSON.stringify(o)).toString("base64")}`;

describe("proxy library: add, edit, group, delete (53)", { timeout: 300_000 }, () => {
  it("keeps every field of a saved proxy and refuses incomplete ones with a clear message", async () => {
    const e = await save({ name: "Shop A", kind: "socks5", host: "10.20.0.1", port: 1080, username: "alice", password: "s3cret", group: "Shops", tags: ["eu", "shop"], notes: "first", rotateUrl: "https://provider.example/rotate?k=1" });
    assert.ok(e.id, "a saved proxy gets an id");
    assert.ok(e.createdAt, "and a creation time");
    const got = (await list()).find((p) => p.id === e.id);
    assert.ok(got, "the new proxy is listed");
    assert.deepEqual(
      { name: got.name, kind: got.kind, host: got.host, port: got.port, username: got.username, password: got.password, group: got.group, tags: got.tags, notes: got.notes, rotateUrl: got.rotateUrl, uses: got.uses },
      { name: "Shop A", kind: "socks5", host: "10.20.0.1", port: 1080, username: "alice", password: "s3cret", group: "Shops", tags: ["eu", "shop"], notes: "first", rotateUrl: "https://provider.example/rotate?k=1", uses: 0 },
    );
    await rejects(save({ kind: "ftp", host: "10.20.0.2", port: 21 }), /unknown proxy type/, "an unknown type");
    await rejects(save({ kind: "http", host: "", port: 8080 }), /host and a port/, "no host");
    await rejects(save({ kind: "http", host: "10.20.0.3", port: 0 }), /host and a port/, "port 0");
    await rejects(save({ kind: "http", host: "10.20.0.4", port: 8080, rotateUrl: "ftp://provider.example/x" }), /change-IP link must start with http/, "a change-IP link that is not http(s)");
    await rejects(save({ kind: "xray", config: "" }), /paste the link/, "a tunnel without its link");
  });

  it("edits in place, moves between groups, and deletes", async () => {
    const e = await save({ name: "Edit me", kind: "http", host: "10.20.1.1", port: 3128, group: "G1" });
    const edited = await save({ ...e, port: 3129, password: "pw2", username: "bob" });
    assert.equal(edited.id, e.id, "an edit keeps the id");
    assert.equal(edited.createdAt, e.createdAt, "and the creation time");
    let now = (await list()).filter((p) => p.host === "10.20.1.1");
    assert.equal(now.length, 1, "an edit does not add a second entry");
    assert.deepEqual([now[0].port, now[0].username, now[0].password], [3129, "bob", "pw2"]);

    await app.invoke("proxies_set_group", { ids: [e.id], group: " Moved " });
    assert.equal((await list()).find((p) => p.id === e.id).group, "Moved", "moved to the group (trimmed)");
    await app.invoke("proxies_set_group", { ids: [e.id], group: "" });
    assert.equal((await list()).find((p) => p.id === e.id).group, "", "and out of every group");

    assert.equal(await app.invoke("proxies_delete", { ids: [e.id] }), 1, "one proxy deleted");
    now = (await list()).filter((p) => p.id === e.id);
    assert.equal(now.length, 0, "the deleted proxy is gone from the list");
  });

  it("refreshes the copy a profile keeps when the proxy changes, and leaves it its settings when the proxy is deleted", async () => {
    const e = await save({ name: "Shared", kind: "socks5", host: "10.20.2.1", port: 1080, username: "u", password: "p", rotateUrl: "https://provider.example/new-ip" });
    const p = await app.createProfile({ name: "Uses Shared", proxy: { kind: e.kind, host: e.host, port: e.port, username: e.username, password: e.password, proxyId: e.id, rotateLink: true } });
    assert.equal(p.proxy.proxyId, e.id);
    assert.equal((await list()).find((x) => x.id === e.id).uses, 1, "the library counts the profile using it");

    await save({ ...e, host: "10.20.2.2", port: 1081, password: "p2" });
    let q = await app.profile(p.id);
    assert.deepEqual([q.proxy.host, q.proxy.port, q.proxy.password], ["10.20.2.2", 1081, "p2"], "the profile's copy follows the edited proxy");

    await app.invoke("proxies_delete", { ids: [e.id] });
    q = await app.profile(p.id);
    assert.equal(q.proxy.proxyId ?? null, null, "the profile no longer points at the deleted proxy");
    assert.deepEqual([q.proxy.kind, q.proxy.host, q.proxy.port, q.proxy.username, q.proxy.password], ["socks5", "10.20.2.2", 1081, "u", "p2"], "it keeps the proxy's settings as its own, never no proxy");
    assert.equal(q.proxy.rotateLink, false, "a change-IP link it can no longer reach is switched off");
  });
});

describe("proxy import and export (54)", { timeout: 300_000 }, () => {
  const lines = [
    "# a pasted list", // 1
    "", // 2
    "http://u1:p1@10.1.0.1:8001", // 3
    "socks5://u2:p%3A2@10.1.0.2:8002", // 4  percent-encoded password
    "socks5h://10.1.0.3:8003", // 5
    "socks4a://10.1.0.4:8004", // 6
    "u5:p5@10.1.0.5:8005", // 7
    "10.1.0.6:8006@u6:p6", // 8
    "10.1.0.7:8007:u7:p7", // 9
    "u8:p8:10.1.0.8:8008", // 10
    "10.1.0.9:8009", // 11
    "socks5 10.1.0.10 8010 u10 p10", // 12
    "https://10.1.0.11:8011 # Named one", // 13
    "proxy.example.net:3128", // 14
    "http://u1:p1@10.1.0.1:8001", // 15 the same as line 3
    "ftp://10.1.0.12:21", // 16 bad
    "just some text", // 17 bad
    "10.1.0.13:99999", // 18 bad
  ];

  it("reads every documented line format, skips duplicates and comments, and reports bad lines by number", async () => {
    const r = await importText(lines.join("\n"), { kind: "http", group: "Imported", rotateUrl: "https://provider.example/change?key=abc" });
    assert.equal(r.added, 12, `12 proxies added (got ${JSON.stringify(r)})`);
    assert.equal(r.duplicates, 1, "line 15 repeats line 3");
    assert.deepEqual(r.bad.map((b) => b.line), [16, 17, 18], `bad lines by number: ${JSON.stringify(r.bad)}`);
    assert.equal(r.bad[1].text, "just some text", "a bad line is reported with its text");

    const all = await list();
    const want = [
      ["10.1.0.1", 8001, "http", "u1", "p1"],
      ["10.1.0.2", 8002, "socks5", "u2", "p:2"],
      ["10.1.0.3", 8003, "socks5", "", ""],
      ["10.1.0.4", 8004, "socks4", "", ""],
      ["10.1.0.5", 8005, "http", "u5", "p5"],
      ["10.1.0.6", 8006, "http", "u6", "p6"],
      ["10.1.0.7", 8007, "http", "u7", "p7"],
      ["10.1.0.8", 8008, "http", "u8", "p8"],
      ["10.1.0.9", 8009, "http", "", ""],
      ["10.1.0.10", 8010, "socks5", "u10", "p10"],
      ["10.1.0.11", 8011, "https", "", ""],
      ["proxy.example.net", 3128, "http", "", ""],
    ];
    for (const [host, port, kind, username, password] of want) {
      const e = byHost(all, host, port);
      assert.ok(e, `${host}:${port} was imported`);
      assert.deepEqual([e.kind, e.username, e.password], [kind, username, password], `${host}:${port}: type and login`);
      assert.equal(e.group, "Imported", `${host}: the import's group`);
      assert.equal(e.rotateUrl, "https://provider.example/change?key=abc", `${host}: the import's change-IP link`);
    }
    assert.equal(byHost(all, "10.1.0.11").name, "Named one", "text after ' # ' is the name");

    const again = await importText(lines.join("\n"), { group: "Imported" });
    assert.deepEqual([again.added, again.duplicates, again.bad.length], [0, 13, 3], "importing the same list again adds nothing");
  });

  it("uses the chosen type for lines without one", async () => {
    const r = await importText("10.1.1.1:1080\n10.1.1.2:1080:user:pass", { kind: "socks5" });
    assert.equal(r.added, 2);
    const all = await list();
    assert.equal(byHost(all, "10.1.1.1").kind, "socks5");
    assert.equal(byHost(all, "10.1.1.2").kind, "socks5");
  });

  it("imports IPv6 proxies with and without a login", async () => {
    const r = await importText("http://[2001:db8::1]:8012\nsocks5://user:pass@[2001:db8::2]:8013\n[2001:db8::3]:8014", {});
    assert.equal(
      r.added,
      3,
      `every IPv6 line should be read (the importer strips [ ] from hosts, so IPv6 is meant to work); added ${r.added}, not understood: ${JSON.stringify(r.bad)}`,
    );
  });

  it("refuses a change-IP link that is not http(s) on import, as the edit form does", async () => {
    let r;
    let err = null;
    try {
      r = await importText("10.1.2.1:8080", { rotateUrl: "javascript:alert(1)" });
    } catch (e) {
      err = e;
    }
    const stored = byHost(await list(), "10.1.2.1");
    assert.ok(
      err || !stored || stored.rotateUrl === "",
      `the import stored the change-IP link "${stored?.rotateUrl}" that proxies_save refuses ("must start with http:// or https://"); result ${JSON.stringify(r)}`,
    );
  });

  it("imports V2Ray-family share links as tunnels, read by the engine", async () => {
    const links = [
      vmessLink({ v: "2", ps: "VM Tokyo", add: "vm.example.com", port: "443", id: UUID, aid: "0", net: "ws", type: "none", host: "vm.example.com", path: "/ws", tls: "tls", sni: "vm.example.com" }),
      `vless://${UUID}@vl.example.com:8443?type=grpc&security=reality&pbk=bXkgcHVibGljIGtleSBmb3IgdGVzdHMgb25seSEhISE&sni=www.example.com&sid=ab#VL%20Osaka`,
      "trojan://pass%40word@tr.example.com:443?sni=tr.example.com#Trojan%20One",
      `ss://${Buffer.from("aes-256-gcm:sspass").toString("base64")}@ss.example.com:8388#SS%20One`,
      "ss://2022-blake3-aes-128-gcm:YctPZ6U7xPPcU%2Bgp3u%2B0tx%2FtRizJN9K8y%2BuKlW2qjlI%3D@ss2.example.com:8389#SS2022",
      "vmess://not-base64-at-all!!",
      "vless://@novless.example.com:443?type=tcp",
    ];
    const r = await importText(links.join("\n"));
    assert.equal(r.added, 5, `5 links added: ${JSON.stringify(r)}`);
    assert.deepEqual(r.bad.map((b) => b.line), [6, 7], "the unreadable vmess link and the vless link without an id are reported");
    assert.ok(r.bad.every((b) => b.error), "each with the engine's reason");
    const all = await list();
    const want = [
      ["vm.example.com", 443, "VM Tokyo"],
      ["vl.example.com", 8443, "VL Osaka"],
      ["tr.example.com", 443, "Trojan One"],
      ["ss.example.com", 8388, "SS One"],
      ["ss2.example.com", 8389, "SS2022"],
    ];
    for (const [host, port, name] of want) {
      const e = byHost(all, host, port);
      assert.ok(e, `${host} imported`);
      assert.equal(e.kind, "xray", `${host} runs in Xray`);
      assert.equal(e.name, name, `${host}: the name comes from the link`);
      assert.ok(links.includes(e.config), `${host}: the link is kept whole`);
    }
    const d = await app.invoke("proxies_describe", { text: links[2] });
    assert.deepEqual([d.kind, d.protocol, d.host, d.port], ["xray", "trojan", "tr.example.com", 443]);
  });

  it("imports a WireGuard and an AmneziaWG config as one VPN each", async () => {
    const wg = "[Interface]\nPrivateKey = IByU3jn4y38qZUD87+XCWz4Oev08V/vK4LZa+EM1kmo=\nAddress = 10.66.0.2/32\nDNS = 10.66.0.53\n\n[Peer]\nPublicKey = iG3dVUPM1fVYdjD9oDAvFFhWi/IxdgDCwtYeWvjMsCc=\nEndpoint = wg.example.com:51820\nAllowedIPs = 0.0.0.0/0\n";
    const r = await importText(wg, { name: "office-vpn" });
    assert.equal(r.added, 1, JSON.stringify(r));
    const awg = wg.replace("[Peer]", "Jc = 4\nJmin = 40\nJmax = 70\nS1 = 15\nS2 = 30\nH1 = 11\nH2 = 22\nH3 = 33\nH4 = 44\n\n[Peer]").replace("wg.example.com", "awg.example.com");
    const r2 = await importText(awg, { name: "awg-vpn" });
    assert.equal(r2.added, 1, JSON.stringify(r2));
    const all = await list();
    const w = byHost(all, "wg.example.com", 51820);
    const a = byHost(all, "awg.example.com", 51820);
    assert.deepEqual([w?.kind, w?.name], ["wireguard", "office-vpn"]);
    assert.deepEqual([a?.kind, a?.name], ["amneziawg", "awg-vpn"], "AmneziaWG keys make it AmneziaWG");
    const dup = await importText(wg, { name: "again" });
    assert.equal(dup.duplicates, 1, "the same config again is a duplicate");
  });

  it("exports as URLs or host:port:user:pass, to the clipboard text or a private file, and the export imports back as duplicates", async () => {
    const all = await list();
    const ids = ["10.1.0.2", "10.1.0.3", "10.1.0.7", "10.1.0.11"].map((h) => byHost(all, h).id);
    const urls = (await app.invoke("proxies_export", { ids, format: "url" })).split("\n");
    assert.deepEqual(urls.sort(), ["https://10.1.0.11:8011", "http://u7:p7@10.1.0.7:8007", "socks5://10.1.0.3:8003", "socks5://u2:p%3A2@10.1.0.2:8002"].sort());
    const colon = (await app.invoke("proxies_export", { ids, format: "colon" })).split("\n");
    assert.deepEqual(colon.sort(), ["10.1.0.11:8011", "10.1.0.2:8002:u2:p:2", "10.1.0.3:8003", "10.1.0.7:8007:u7:p7"].sort());

    const everything = await app.invoke("proxies_export", { ids: [], format: "url" });
    assert.ok(everything.includes("trojan://pass%40word@tr.example.com"), "share links are exported as they were given");
    assert.ok(!everything.includes("[Interface]"), "a WireGuard config is not a line of the list");

    const file = path.join(app.work, "export", "proxies.txt");
    const n = await app.invoke("proxies_export_file", { ids: [], format: "url", path: file });
    const text = fs.readFileSync(file, "utf8");
    assert.equal(n, text.trim().split("\n").length, "the count is the number of lines written");
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, "the file holds passwords: only its owner may read it");
    const before = (await list()).length;
    const read = await app.invoke("proxies_read_file", { path: file });
    const back = await importText(read);
    assert.equal(back.added, 0, `re-importing the export adds nothing (${JSON.stringify({ added: back.added, bad: back.bad })})`);
    assert.equal(back.bad.length, 0, `every exported line can be imported again: ${JSON.stringify(back.bad)}`);
    assert.equal((await list()).length, before);
  });

  it("reads a list file with a byte-order mark and Windows line ends", async () => {
    const file = path.join(app.work, "export", "bom.txt");
    fs.writeFileSync(file, "\ufeff10.1.3.1:8080:bom:user\r\nsocks5://10.1.3.2:1080\r\n");
    const text = await app.invoke("proxies_read_file", { path: file });
    const r = await importText(text);
    assert.equal(r.added, 2, JSON.stringify(r));
    const e = byHost(await list(), "10.1.3.1");
    assert.deepEqual([e.username, e.password], ["bom", "user"], "no stray \\r in the password");
  });
});

describe("handing proxies out to profiles (56)", { timeout: 600_000 }, () => {
  let pool;
  let profiles;
  let outsider;

  before(async () => {
    pool = [];
    for (const n of [1, 2, 3, 4]) pool.push(await save({ name: `Pool ${n}`, kind: "http", host: `10.30.0.${n}`, port: 8000 + n, group: "Pool" }));
    const res = await app.invoke("profiles_create", { input: { settings: { engine: "camoucat", name: "Hand out" }, count: 6 } });
    assert.equal(res.ids.length, 6, JSON.stringify(res));
    profiles = res.ids;
    outsider = (await app.createProfile({ name: "Outsider" })).id;
  });

  const proxyOf = async (id) => (await app.profile(id)).proxy;

  it("in turn: the first profile gets the first proxy, and round again", async () => {
    const r = await app.invoke("proxies_assign", { input: { profileIds: profiles, proxyIds: pool.map((p) => p.id), mode: "order" } });
    assert.deepEqual(r.updated, profiles);
    const got = [];
    for (const id of profiles) got.push((await proxyOf(id)).proxyId);
    const ids = pool.map((p) => p.id);
    assert.deepEqual(got, [ids[0], ids[1], ids[2], ids[3], ids[0], ids[1]]);
    const p1 = await proxyOf(profiles[1]);
    assert.deepEqual([p1.kind, p1.host, p1.port], ["http", "10.30.0.2", 8002], "the profile keeps a copy of the proxy's settings");
    const uses = Object.fromEntries((await list()).filter((p) => p.group === "Pool").map((p) => [p.name, p.uses]));
    assert.deepEqual(uses, { "Pool 1": 2, "Pool 2": 2, "Pool 3": 1, "Pool 4": 1 });
  });

  it("least used first: free proxies go out before shared ones", async () => {
    await app.invoke("proxies_assign", { input: { profileIds: [outsider], proxyIds: [pool[0].id], mode: "order" } });
    const r = await app.invoke("proxies_assign", { input: { profileIds: profiles, proxyIds: pool.map((p) => p.id), mode: "unused" } });
    assert.equal(r.updated.length, 6);
    const got = [];
    for (const id of profiles) got.push((await proxyOf(id)).proxyId);
    const first3 = new Set(got.slice(0, 3));
    assert.deepEqual(first3, new Set([pool[1].id, pool[2].id, pool[3].id]), "the first three profiles get the three proxies nobody uses (Pool 1 is the outsider's)");
    const uses = (await list()).filter((p) => p.group === "Pool").map((p) => p.uses);
    assert.ok(Math.max(...uses) - Math.min(...uses) <= 1, `spread evenly: ${uses}`);
  });

  it("at random: every profile gets one of the chosen proxies", async () => {
    const chosen = [pool[2].id, pool[3].id];
    const r = await app.invoke("proxies_assign", { input: { profileIds: profiles, proxyIds: chosen, mode: "random" } });
    assert.equal(r.updated.length, 6);
    for (const id of profiles) assert.ok(chosen.includes((await proxyOf(id)).proxyId));
  });

  it("skips locked profiles and refuses an empty pool", async () => {
    const res = await app.invoke("profiles_create", { input: { settings: { engine: "camoucat", name: "Locked" }, count: 1, password: "pw-123456" } });
    const locked = res.ids[0];
    await app.invoke("profiles_lock", { ids: [locked] });
    const r = await app.invoke("proxies_assign", { input: { profileIds: [locked, profiles[0]], proxyIds: [pool[0].id], mode: "order" } });
    assert.deepEqual(r.skipped, [locked], "a locked profile is left as it was");
    assert.deepEqual(r.updated, [profiles[0]]);
    await rejects(app.invoke("proxies_assign", { input: { profileIds: profiles, proxyIds: [], mode: "order" } }), /pick at least one proxy/, "an empty pool");
  });
});

describe("the local API's proxy routes", { timeout: 300_000 }, () => {
  it("adds a proxy from one line, lists it, and takes a one-line proxy when it makes or edits a profile", async () => {
    const e = await app.api("POST", "/api/v1/proxies", { line: "socks5://api:pw@10.40.0.1:1080", name: "From API" });
    assert.deepEqual([e.kind, e.host, e.port, e.username, e.password, e.name], ["socks5", "10.40.0.1", 1080, "api", "pw", "From API"]);
    const listed = await app.api("GET", "/api/v1/proxies");
    assert.ok(listed.items.some((p) => p.id === e.id));
    await assert.rejects(app.api("POST", "/api/v1/proxies", { line: "not a proxy" }), /400/);

    const made = await app.api("POST", "/api/v1/profiles", { name: "API proxy", engine: "camoucat", proxy: "10.40.0.2:8080:au:ap" });
    const p = made.items[0];
    assert.deepEqual([p.proxy.kind, p.proxy.host, p.proxy.port, p.proxy.username, p.proxy.password], ["http", "10.40.0.2", 8080, "au", "ap"]);
    const patched = await app.api("PATCH", `/api/v1/profiles/${p.id}`, { proxy: "none" });
    assert.equal(patched.proxy.kind, "none");
  });
});
