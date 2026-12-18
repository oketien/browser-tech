import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "camou-links-test-"));
process.env.CAMOU_DATA_DIR = dataDir;
const links = await import("../links.js");
const { extractTarGz } = await import("../tools.js");

after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

const ID = "b831381d-6324-4d53-ad4f-8cda48b30811";

describe("share links", () => {
  it("reads vmess (base64 JSON) with websocket and TLS", () => {
    const j = { v: "2", ps: "Tokyo 1", add: "jp.example.net", port: "443", id: ID, aid: "0", scy: "auto", net: "ws", type: "none", host: "cdn.example.net", path: "/ray", tls: "tls", sni: "jp.example.net" };
    const l = links.parseLink(`vmess://${Buffer.from(JSON.stringify(j)).toString("base64")}`);
    assert.equal(l.name, "Tokyo 1");
    assert.deepEqual([l.host, l.port], ["jp.example.net", 443]);
    const o = l.outbound as any;
    assert.equal(o.settings.vnext[0].users[0].id, ID);
    assert.equal(o.streamSettings.network, "ws");
    assert.deepEqual(o.streamSettings.wsSettings, { path: "/ray", host: "cdn.example.net" });
    assert.equal(o.streamSettings.tlsSettings.serverName, "jp.example.net");
  });

  it("reads vless with REALITY and flow", () => {
    const l = links.parseLink(`vless://${ID}@1.2.3.4:8443?encryption=none&flow=xtls-rprx-vision&security=reality&sni=www.microsoft.com&fp=chrome&pbk=SbVKOEMjK0sIlbwg4akyBg5mL5KZwwB-ed4eEE7YnRc&sid=6ba85179e30d4fc2&type=tcp#My%20VLESS`);
    const o = l.outbound as any;
    assert.equal(l.name, "My VLESS");
    assert.equal(o.settings.vnext[0].users[0].flow, "xtls-rprx-vision");
    assert.equal(o.streamSettings.security, "reality");
    assert.equal(o.streamSettings.realitySettings.publicKey, "SbVKOEMjK0sIlbwg4akyBg5mL5KZwwB-ed4eEE7YnRc");
    assert.equal(o.streamSettings.realitySettings.serverName, "www.microsoft.com");
  });

  it("reads trojan as TLS by default, and gRPC", () => {
    const l = links.parseLink("trojan://pa%24%24word@tr.example.org:443?type=grpc&serviceName=svc&sni=tr.example.org#TR");
    const o = l.outbound as any;
    assert.equal(o.settings.servers[0].password, "pa$$word");
    assert.equal(o.streamSettings.security, "tls");
    assert.equal(o.streamSettings.grpcSettings.serviceName, "svc");
  });

  it("reads Shadowsocks in SIP002 and legacy forms", () => {
    const sip = links.parseLink(`ss://${Buffer.from("chacha20-ietf-poly1305:secret").toString("base64url")}@5.6.7.8:8388#SS`);
    assert.deepEqual((sip.outbound as any).settings.servers[0], { address: "5.6.7.8", port: 8388, method: "chacha20-ietf-poly1305", password: "secret" });
    const ss2022 = links.parseLink("ss://2022-blake3-aes-128-gcm:YctPZ6U7xPPcU%2Bgp3u%2B0tx%2FtRizJN9K8y%2BuKlW2qjlI%3D@[2001:db8::1]:443");
    assert.equal(ss2022.host, "2001:db8::1");
    assert.equal((ss2022.outbound as any).settings.servers[0].password, "YctPZ6U7xPPcU+gp3u+0tx/tRizJN9K8y+uKlW2qjlI=");
    const legacy = links.parseLink(`ss://${Buffer.from("aes-256-gcm:p@ss:x@9.9.9.9:1234").toString("base64")}#Old`);
    assert.deepEqual([legacy.host, legacy.port, (legacy.outbound as any).settings.servers[0].password], ["9.9.9.9", 1234, "p@ss:x"]);
  });

  it("refuses what Xray would not run", () => {
    assert.throws(() => links.parseLink("http://x"), /not a vmess/);
    assert.throws(() => links.parseLink(`vless://${ID}@h:1?security=reality`), /public key/);
    assert.throws(() => links.parseLink(`vmess://${Buffer.from(JSON.stringify({ add: "h", port: 1, id: ID, aid: 64 })).toString("base64")}`), /alterId/);
    assert.throws(() => links.parseLink("ss://YWVzLTI1Ni1nY206cA@h:1/?plugin=obfs-local"), /plugins/);
  });
});

const WG = `[Interface]
PrivateKey = yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=
Address = 10.8.0.2/32, fd00::2/128
DNS = 9.9.9.9
# comment

[Peer]
PublicKey = xTIBA5rboUvnH4htodjb6e697QjLERt1NAB4mZqp8Dg=
AllowedIPs = 0.0.0.0/0, ::/0
Endpoint = vpn.example.com:51820
PersistentKeepalive = 25
`;

describe("WireGuard configs", () => {
  it("reads a WireGuard config into Xray's outbound", () => {
    const c = links.parseWireGuard(WG);
    assert.equal(c.kind, "wireguard");
    assert.deepEqual([c.host, c.port], ["vpn.example.com", 51820]);
    const o = links.wireguardOutbound(c) as any;
    assert.equal(o.settings.secretKey, "yAnz5TF+lXXJte14tji3zlMNq+hd2rYUIgJBgB3fBmk=");
    assert.deepEqual(o.settings.address, ["10.8.0.2/32", "fd00::2/128"]);
    assert.equal(o.settings.peers[0].endpoint, "vpn.example.com:51820");
    assert.equal(o.settings.peers[0].keepAlive, 25);
    assert.deepEqual(links.dnsOf(c), ["9.9.9.9"]);
  });

  it("knows AmneziaWG by its keys and writes wireproxy's config", () => {
    const c = links.parseWireGuard(WG.replace("DNS = 9.9.9.9", "DNS = 9.9.9.9\nJc = 4\nJmin = 40\nJmax = 70\nS1 = 0\nS2 = 0\nH1 = 1\nH2 = 2\nH3 = 3\nH4 = 4"));
    assert.equal(c.kind, "amneziawg");
    const conf = links.wireproxyConfig(c, "127.0.0.1:4000", "camou", "pw");
    assert.match(conf, /^Jc = 4$/m);
    assert.match(conf, /\[Peer\]\nPublicKey = xTIBA5/);
    assert.match(conf, /\[Socks5\]\nBindAddress = 127\.0\.0\.1:4000\nUsername = camou\nPassword = pw/);
    assert.doesNotMatch(conf, /comment/);
  });

  it("refuses a config without what a tunnel needs", () => {
    assert.throws(() => links.parseWireGuard("[Interface]\nAddress = 10.0.0.2/32"), /PrivateKey/);
    assert.throws(() => links.parseWireGuard(WG.replace(/Endpoint.*\n/, "")), /Endpoint/);
  });

  it("describes a link or a config for the app", () => {
    assert.deepEqual(links.describe({ text: WG }), { kind: "wireguard", protocol: "wireguard", name: "", host: "vpn.example.com", port: 51820 });
    assert.equal(links.describe({ text: "trojan://p@h.example:443#N" }).name, "N");
  });
});

describe("tool archives", () => {
  it("extracts a .tar.gz", () => {
    const src = fs.mkdtempSync(path.join(dataDir, "src-"));
    fs.writeFileSync(path.join(src, "wireproxy"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(src, "README.md"), "x".repeat(1000));
    const archive = path.join(dataDir, "t.tar.gz");
    execFileSync("tar", ["czf", archive, "-C", src, "wireproxy", "README.md"]);
    const dest = fs.mkdtempSync(path.join(dataDir, "dest-"));
    extractTarGz(archive, dest);
    assert.equal(fs.readFileSync(path.join(dest, "wireproxy"), "utf8"), "#!/bin/sh\n");
    assert.equal(fs.statSync(path.join(dest, "README.md")).size, 1000);
  });
});
