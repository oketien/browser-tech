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

  it("says a trojan link's insecure flag is not honoured, unless the certificate is pinned", () => {
    assert.match(links.parseLink("trojan://p@h.example:443?allowInsecure=1#T").warnings.join(" "), /insecure/);
    assert.deepEqual(links.parseLink(`trojan://p@h.example:443?allowInsecure=1&pcs=${"ab".repeat(32)}#T`).warnings, []);
    assert.deepEqual(links.parseLink("trojan://p@h.example:443#T").warnings, []);
  });

  it("refuses what Xray would not run", () => {
    assert.throws(() => links.parseLink("http://x"), /not a vmess/);
    assert.throws(() => links.parseLink(`vless://${ID}@h:1?security=reality`), /public key/);
    assert.throws(() => links.parseLink(`vmess://${Buffer.from(JSON.stringify({ add: "h", port: 1, id: ID, aid: 64 })).toString("base64")}`), /alterId/);
    assert.throws(() => links.parseLink("ss://YWVzLTI1Ni1nY206cA@h:1/?plugin=obfs-local"), /plugins/);
  });
});

describe("Hysteria2 links", () => {
  const PIN = "76:D1:B9:98:1D:5E:EC:8A:F4:42:7B:0D:0F:53:36:FD:C9:48:2B:40:10:E6:2E:F1:2A:3B:E2:48:AA:2F:83:F2";

  it("reads a full hysteria2:// link into Xray's hysteria outbound over QUIC", () => {
    const l = links.parseLink(`hysteria2://us%3Aer%40pw@hy.example.net:8443/?sni=cdn.example.net&obfs=salamander&obfs-password=s%2Balt&pinSHA256=${PIN}&alpn=h3&upmbps=50&downmbps=200#HK%201`);
    assert.equal(l.protocol, "hysteria2");
    assert.deepEqual([l.name, l.host, l.port], ["HK 1", "hy.example.net", 8443]);
    const o = l.outbound as any;
    assert.equal(o.protocol, "hysteria");
    assert.deepEqual(o.settings, { version: 2, address: "hy.example.net", port: 8443 });
    const st = o.streamSettings;
    assert.equal(st.network, "hysteria");
    assert.deepEqual(st.hysteriaSettings, { version: 2, auth: "us:er@pw" }, "user:password auth stays one string, as Hysteria sends it");
    assert.equal(st.security, "tls");
    assert.equal(st.tlsSettings.serverName, "cdn.example.net");
    assert.deepEqual(st.tlsSettings.alpn, ["h3"]);
    assert.equal(st.tlsSettings.pinnedPeerCertSha256, PIN.replace(/:/g, "").toLowerCase());
    assert.deepEqual(st.finalmask.udp, [{ type: "salamander", settings: { password: "s+alt" } }]);
    assert.deepEqual(st.finalmask.quicParams, { brutalUp: "50 mbps", brutalDown: "200 mbps" });
    assert.deepEqual(l.warnings, []);
  });

  it("takes hy2://, a bare link with the default port, and an IPv6 server", () => {
    const a = links.parseLink("hy2://secret@hy.example.net");
    assert.deepEqual([a.protocol, a.host, a.port, (a.outbound as any).streamSettings.tlsSettings.serverName], ["hysteria2", "hy.example.net", 443, "hy.example.net"]);
    assert.equal((a.outbound as any).streamSettings.finalmask, undefined, "no obfuscation, no hopping: no finalmask");
    const b = links.parseLink("hysteria2://pw@[2001:db8::5]:443?sni=v6.example.net");
    assert.deepEqual([b.host, b.port], ["2001:db8::5", 443]);
  });

  it("reads port hopping from the port list or mport, with the interval", () => {
    const a = links.parseLink("hysteria2://pw@hy.example.net:443,20000-30000/?hop-interval=15#Hop");
    assert.equal(a.port, 443);
    assert.deepEqual((a.outbound as any).streamSettings.finalmask.quicParams.udpHop, { ports: "443,20000-30000", interval: 15 });
    const b = links.parseLink("hysteria2://pw@hy.example.net:20000-30000/");
    assert.equal(b.port, 20000, "the first port of the range is the one shown");
    assert.deepEqual((b.outbound as any).streamSettings.finalmask.quicParams.udpHop, { ports: "20000-30000", interval: 30 });
    const c = links.parseLink("hysteria2://pw@hy.example.net:443/?mport=40000-41000&hopInterval=2");
    assert.deepEqual((c.outbound as any).streamSettings.finalmask.quicParams.udpHop, { ports: "40000-41000", interval: 5 }, "Xray hops at most every 5 s");
  });

  it("explains what Xray 26 does not do", () => {
    const l = links.parseLink("hysteria2://pw@hy.example.net:443/?insecure=1&fastopen=1&lazy=1");
    assert.equal(l.warnings.length, 2);
    assert.match(l.warnings[0], /insecure.*pinSHA256/);
    assert.match(l.warnings[1], /fastopen, lazy/);
    assert.equal((l.outbound as any).streamSettings.tlsSettings.pinnedPeerCertSha256, undefined);
    assert.deepEqual(links.parseLink(`hysteria2://pw@hy.example.net:443/?insecure=1&pinSHA256=${PIN}`).warnings, [], "a pinned certificate needs no skipping");
    assert.deepEqual(links.describe({ text: "hy2://pw@h.example:443?insecure=1#N" }).warnings.length, 1);
  });

  it("refuses what Xray cannot run", () => {
    assert.throws(() => links.parseLink("hysteria2://pw@hy.example.net:443/?obfs=gecko"), /only salamander/);
    assert.throws(() => links.parseLink("hysteria2://pw@hy.example.net:443/?obfs=salamander"), /obfs-password/);
    assert.throws(() => links.parseLink("hysteria2://pw@hy.example.net:443/?pinSHA256=abcd"), /64 hex/);
    assert.throws(() => links.parseLink("hysteria2://pw@hy.example.net:70000"), /port/);
    assert.throws(() => links.parseLink("hysteria2://pw@hy.example.net:30000-20000"), /port/);
    assert.throws(() => links.parseLink("hysteria2://pw@:443"), /no server/);
    assert.throws(() => links.parseLink("hysteria2://pw@h.example:443?mport=a-b"), /mport/);
    assert.throws(() => links.parseLink("hysteria2://pw@h.example:443?upmbps=fast"), /Mbps/);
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
    assert.deepEqual(links.describe({ text: WG }), { kind: "wireguard", protocol: "wireguard", name: "", host: "vpn.example.com", port: 51820, warnings: [] });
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
