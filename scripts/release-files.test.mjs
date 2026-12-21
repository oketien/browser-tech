import assert from "node:assert/strict";
import { test } from "node:test";
import { archOf, buildManifest, changelogSection, kindOf, signingConfig, versions } from "./release-files.mjs";

// The names Tauri 2 gives its bundles, after release-files collect.
const NAMES = [
  "Camou-Manager_0.2.0_amd64.AppImage",
  "Camou-Manager_0.2.0_amd64.deb",
  "Camou-Manager-0.2.0-1.x86_64.rpm",
  "Camou-Manager_0.2.0_x64-setup.exe",
  "Camou-Manager_0.2.0_x64_en-US.msi",
  "Camou-Manager_0.2.0_aarch64.dmg",
  "Camou-Manager_0.2.0_aarch64.app.tar.gz",
  "Camou-Manager_0.2.0_x64.app.tar.gz",
];

test("kinds and CPUs from bundle names", () => {
  assert.deepEqual(
    NAMES.map((n) => `${kindOf(n)?.os}/${kindOf(n)?.kind}/${archOf(n)}`),
    ["linux/appimage/x86_64", "linux/deb/x86_64", "linux/rpm/x86_64", "windows/nsis/x86_64", "windows/msi/x86_64", "darwin/dmg/aarch64", "darwin/app/aarch64", "darwin/app/x86_64"],
  );
  assert.equal(kindOf("SHA256SUMS.txt"), null);
  assert.equal(archOf("Camou-Manager.app.tar.gz"), null);
});

test("the update feed lists every signed bundle, with a default per system", () => {
  const files = [
    ...NAMES.map((name) => ({ name, text: "" })),
    ...NAMES.filter((n) => !n.endsWith(".dmg")).map((name) => ({ name: `${name}.sig`, text: `sig of ${name}\n` })),
    { name: "Camou-Manager_0.2.0_aarch64.dmg.sig", text: "never an update" },
  ];
  const feed = buildManifest(files, { version: "0.2.0", urlBase: "https://example.test/dl/v0.2.0/", notes: "n", date: "2026-12-20T00:00:00Z" });
  assert.equal(feed.version, "0.2.0");
  assert.deepEqual(Object.keys(feed.platforms).sort(), [
    "darwin-aarch64", "darwin-aarch64-app", "darwin-x86_64", "darwin-x86_64-app",
    "linux-x86_64", "linux-x86_64-appimage", "linux-x86_64-deb", "linux-x86_64-rpm",
    "windows-x86_64", "windows-x86_64-msi", "windows-x86_64-nsis",
  ]);
  assert.equal(feed.platforms["linux-x86_64"].url, "https://example.test/dl/v0.2.0/Camou-Manager_0.2.0_amd64.AppImage");
  assert.equal(feed.platforms["windows-x86_64"].url.endsWith("_x64-setup.exe"), true);
  assert.equal(feed.platforms["darwin-x86_64"].signature, "sig of Camou-Manager_0.2.0_x64.app.tar.gz");
});

test("no signatures, no feed entries", () => {
  const feed = buildManifest(NAMES.map((name) => ({ name, text: "" })), { version: "0.2.0", urlBase: "u", notes: "", date: "d" });
  assert.deepEqual(feed.platforms, {});
});

test("the app's version files agree", () => {
  const found = Object.values(versions());
  assert.equal(new Set(found).size, 1, JSON.stringify(versions()));
});

test("release notes come from the version's changelog section", () => {
  const text = "# Changes\n\n## 0.2.0\n\n- new\n- more\n\n## 0.1.0\n\n- first\n";
  assert.equal(changelogSection(text, "0.2.0"), "- new\n- more");
  assert.equal(changelogSection(text, "0.1.0"), "- first");
  assert.equal(changelogSection(text, "0.3.0"), "");
});

test("signing turns on only with its keys", () => {
  assert.deepEqual(signingConfig({}), { config: {}, on: [] });
  const both = signingConfig({ UPDATER_PUBKEY: "PUB", TAURI_SIGNING_PRIVATE_KEY: "PRIV", WINDOWS_CERTIFICATE_THUMBPRINT: "AB12" });
  assert.deepEqual(both.config, {
    bundle: { createUpdaterArtifacts: true, windows: { certificateThumbprint: "AB12", digestAlgorithm: "sha256", timestampUrl: "http://timestamp.digicert.com" } },
    plugins: { updater: { pubkey: "PUB" } },
  });
  assert.deepEqual(signingConfig({ WINDOWS_SIGN_COMMAND: "trusted-signing-cli -e E -a A -c C %1" }).config, {
    bundle: { windows: { signCommand: "trusted-signing-cli -e E -a A -c C %1" } },
  });
  assert.throws(() => signingConfig({ WINDOWS_SIGN_COMMAND: "sign-it" }), /%1/);
  assert.throws(() => signingConfig({ WINDOWS_SIGN_COMMAND: "x %1", WINDOWS_CERTIFICATE_THUMBPRINT: "AB" }), /not both/);
  // Half an updater key pair is a mistake worth stopping the release for.
  assert.throws(() => signingConfig({ UPDATER_PUBKEY: "PUB" }), /both/);
  assert.throws(() => signingConfig({ TAURI_SIGNING_PRIVATE_KEY: "PRIV" }), /both/);
});
