// The commands the fake answers. Engine methods are keyed "engine:<method>".

import type { InstalledBuild, Settings } from "../../src/lib/ipc";
import type { Group, Profile, ProfileSettings } from "../../src/lib/profiles";
import type { Cookie } from "../../src/lib/cookies";
import type { ProxyEntry } from "../../src/lib/proxies";
import type { Recipe } from "../../src/lib/recipes";
import { defaultSettings, makeProfile, makeProxy, type State } from "./state";

const NOW = "2026-12-01T08:00:00Z";

export function installedBuild(engine: "camouwolf" | "camoucat"): InstalledBuild {
  const version = engine === "camouwolf" ? "146.0.7680.80" : "150.0.1";
  return {
    engine,
    id: `${version}-1`,
    version,
    build: "1",
    prerelease: false,
    interface: 1,
    path: `/home/test/.local/share/dev.camoumanager.desktop/browsers/${engine}/${version}-1`,
    executable: engine === "camouwolf" ? "chrome" : "camoucat",
    size: 312_000_000,
    installedAt: NOW,
    releaseDate: "2026-11-20",
    sha256: "0".repeat(64),
    verified: true,
    healthy: true,
    inUseBy: [],
  };
}

/** The launch guard as launcher.rs decides it (no bypass lists here). */
function guardLaunch(state: State, p: Profile) {
  if (!state.settings.requireProxy || p.allowDirect) return;
  if (state.library.groups.some((g) => g.id === p.groupId && g.allowDirect)) return;
  const x = p.proxy;
  if (x.proxyId || (x.kind !== "none" && (x.host || x.config))) return;
  throw `[no_proxy] “${p.name}” has no proxy or VPN, so it would browse from this computer's real IP, and the launch guard (Settings › Launch protection) blocks that`;
}

export interface Ctx {
  state: State;
  emit: (event: string, payload: unknown) => void;
}

type Args = Record<string, unknown>;
type Handler = (args: Args, ctx: Ctx) => unknown;

const nothing: Handler = () => null;

export const handlers: Record<string, Handler> = {
  /* app */
  app_info: (_a, { state }) => state.appInfo,
  frontend_ready: nothing,
  take_pending_links: () => [],
  log_from_frontend: nothing,
  get_settings: (_a, { state }) => state.settings,
  update_settings: (a, { state, emit }) => {
    const patch = a.patch as Partial<Settings> & { shortcuts?: Record<string, string | null> };
    const { shortcuts, ...rest } = patch;
    const next = { ...state.settings, ...rest };
    if (shortcuts) {
      const merged: Record<string, string> = { ...state.settings.shortcuts };
      for (const [k, v] of Object.entries(shortcuts)) {
        if (v === null) delete merged[k];
        else merged[k] = v;
      }
      next.shortcuts = merged;
    }
    state.settings = next;
    emit("settings://changed", next);
    return next;
  },

  /* window (the custom title bar) */
  "plugin:window|is_maximized": () => false,

  /* sync, live view, vault: off and empty */
  sync_status: () => ({
    state: "off",
    lastSync: null,
    error: null,
    activity: null,
    conflicts: 0,
    pending: 0,
    account: null,
    config: {
      paused: false,
      profiles: true,
      browserData: true,
      proxies: true,
      extensions: true,
      automation: true,
      settings: true,
      skipProfiles: [],
      firstSyncDone: false,
    },
    waitingDeviceLogin: false,
    teams: [],
  }),
  sync_locks: () => ({}),
  screen_close_all: nothing,
  mirror_status: () => null,
  share_list: () => ({ shares: [] }),
  share_inbox: () => ({ items: [] }),
  vault_status: () => ({
    health: "ready",
    store: "keyring",
    portable: false,
    keyringFallback: false,
    detail: "",
    lostValues: 0,
    openedLate: false,
  }),

  /* engine */
  engine_status: () => ({
    running: true,
    nodePath: "/usr/lib/camou-manager/camou-node",
    nodeVersion: "24.24.0",
    script: "/usr/lib/camou-manager/engine/dist/main.js",
    pid: 4242,
    error: null,
    restarts: 0,
    startedAt: NOW,
    nodePathProblem: null,
  }),
  "engine:engine.info": (_a, { state }) => ({
    engineVersion: "0.1.0",
    camoucoreVersion: "0.4.2",
    playwrightVersion: "1.62.1",
    nodeVersion: "24.24.0",
    platform: state.appInfo.os,
    arch: "x64",
    dataDir: state.appInfo.paths.root,
    browsersDir: state.appInfo.paths.browsersDir,
    telemetry: false,
    engines: [
      { id: "camouwolf", title: "Camouwolf", core: "chromium", os: state.appInfo.os, arch: "x64", supported: true, repo: "daijro/camouwolf" },
      { id: "camoucat", title: "Camoucat", core: "firefox", os: state.appInfo.os, arch: "x64", supported: true, repo: "daijro/camoucat" },
    ],
  }),
  "engine:browsers.installed": (a, { state }) =>
    (["camouwolf", "camoucat"] as const)
      .filter((e) => state.installed[e] && (!a.engine || a.engine === e))
      .map(installedBuild),
  "engine:browsers.jobs": () => [],
  "engine:fingerprint.properties": () => [],
  "engine:fingerprint.gpus": (a) =>
    a.os === "windows"
      ? [
          { vendor: "Google Inc. (NVIDIA)", renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)" },
          { vendor: "Google Inc. (Intel)", renderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)" },
        ]
      : [{ vendor: "Mesa", renderer: "Mesa Intel(R) UHD Graphics 620 (KBL GT2)" }],
  "engine:browsers.available": (a) => {
    const engine = a.engine as "camouwolf" | "camoucat";
    const b = installedBuild(engine);
    return {
      engine,
      stale: false,
      checkedAt: NOW,
      versions: [
        { id: b.id, version: b.version, build: "1", prerelease: false, size: 110_000_000, date: "2026-11-20", sha256: "0".repeat(64), url: "https://example.invalid/b.zip", interface: 1 },
      ],
    };
  },
  // Download progress comes as engine events after the call returns; the
  // test lets the job go on with fake.emit or waits for "done" (~150 ms).
  "engine:browsers.install": (a, ctx) => {
    const engine = a.engine as "camouwolf" | "camoucat";
    const versionId = String(a.id ?? installedBuild(engine).id);
    const jobId = `bj-${ctx.state.nextId++}`;
    const ev = (phase: string, more: object = {}) => ctx.emit("engine://event", { type: "browser-job", jobId, engine, versionId, phase, ...more });
    setTimeout(() => ev("download", { downloaded: 55_000_000, total: 110_000_000, speed: 10_000_000 }), 30);
    setTimeout(() => {
      if (ctx.state.failInstall) return ev("error", { error: ctx.state.failInstall });
      ctx.state.installed[engine] = true;
      ev("done", { installed: installedBuild(engine) });
    }, ctx.state.installDelayMs);
    return { jobId, versionId, alreadyRunning: false };
  },
  "engine:browsers.remove": (a, ctx) => {
    ctx.state.installed[a.engine as "camouwolf" | "camoucat"] = false;
    return { removed: true };
  },
  "engine:geoip.status": () => ({
    source: "MaxMind GeoLite2 (sapics)",
    path: "/home/test/.cache/dev.camoumanager.desktop/geoip.mmdb",
    installed: true,
    size: 62_000_000,
    checkedAt: NOW,
    buildDate: "2026-11-28",
    needsUpdate: false,
    updating: false,
  }),

  "engine:tools.status": () => [
    { id: "xray", title: "Xray-core", repo: "XTLS/Xray-core", supported: true, installed: null, installedAt: null, latest: null, busy: false },
    { id: "wireproxy", title: "wireproxy-awg", repo: "artem-russkikh/wireproxy-awg", supported: true, installed: null, installedAt: null, latest: null, busy: false },
  ],

  /* logs, settings page */
  log_entries: (_a, { state }) => state.logs,
  clear_logs: (_a, { state }) => {
    const n = state.logs.length;
    state.logs = [];
    return n;
  },
  log_files: (_a, { state }) => (state.logs.length ? [{ name: "camou-manager.log.2026-12-01", size: 2048, modified: NOW }] : []),
  read_log_file: (_a, { state }) => state.logs.map((l) => `${l.ts}  ${l.level.toUpperCase()} ${l.target}: ${l.message}`),
  check_update: (_a, { state }) => ({
    configured: state.update !== null,
    missing: state.update !== null ? null : "endpoint",
    available: !!state.update,
    currentVersion: "0.1.0",
    version: state.update ? state.update.version : null,
    notes: state.update ? state.update.notes : null,
    date: state.update ? NOW : null,
  }),
  install_update: async (_a, ctx) => {
    const total = 40_000_000;
    for (const downloaded of [10_000_000, 30_000_000, total]) {
      await new Promise((r) => setTimeout(r, 60));
      ctx.emit("update://progress", { downloaded, total, done: downloaded === total });
    }
  },
  reset_settings: (_a, ctx) => {
    ctx.state.settings = { ...defaultSettings(), onboardingDone: true };
    ctx.emit("settings://changed", ctx.state.settings);
    return ctx.state.settings;
  },
  export_bug_report: nothing,
  // The native file dialogs answer what the test set (null: cancelled).
  "plugin:dialog|save": (_a, { state }) => state.dialogPath,
  "plugin:dialog|open": (_a, { state }) => state.dialogPath,
  default_browser_status: () => ({ registered: true, isDefault: false, needsUserAction: false }),
  get_diagnostics: (_a, { state }) => ({
    appVersion: "0.1.0",
    tauriVersion: "2.11.0",
    webviewVersion: "WebKitGTK 2.50",
    osName: "Ubuntu",
    osVersion: "24.04",
    kernelVersion: "6.8.0",
    arch: "x86_64",
    cpuBrand: "Fake CPU",
    cpuCores: 8,
    totalMemoryMb: 16000,
    availableMemoryMb: 9000,
    dataDir: state.appInfo.paths.root,
    dataDiskFreeMb: 100000,
    dataDiskTotalMb: 500000,
    portable: false,
    uptimeSeconds: 60,
    processMemoryMb: 120,
    generatedAt: NOW,
  }),

  /* proxies, extensions, automation */
  proxies_list: (_a, { state }) => state.proxies,
  proxies_save: (a, ctx) => {
    const entry = a.entry as ProxyEntry;
    const list = ctx.state.proxies;
    const at = list.findIndex((x) => x.id === entry.id);
    const saved = at >= 0 ? { ...list[at], ...entry } : makeProxy(`x${ctx.state.nextId++}`, { ...entry, id: undefined }, list.length);
    if (at >= 0) list[at] = saved;
    else list.push(saved);
    ctx.emit("proxies://changed", null);
    return saved;
  },
  proxies_delete: (a, ctx) => {
    const ids = a.ids as string[];
    const before = ctx.state.proxies.length;
    ctx.state.proxies = ctx.state.proxies.filter((x) => !ids.includes(x.id));
    ctx.emit("proxies://changed", null);
    return before - ctx.state.proxies.length;
  },
  proxies_import: (a, ctx) => {
    const input = a.input as { text: string; kind: string; group: string };
    const bad: { line: number; text: string }[] = [];
    let added = 0;
    let duplicates = 0;
    input.text.split("\n").forEach((raw, i) => {
      const line = raw.trim();
      if (!line || line.startsWith("#")) return;
      const e = parseProxyLine(line, input.kind || "http");
      if (!e) return void bad.push({ line: i + 1, text: line.slice(0, 80) });
      if (ctx.state.proxies.some((x) => x.host === e.host && x.port === e.port && x.username === e.username)) return void duplicates++;
      ctx.state.proxies.push(makeProxy(`x${ctx.state.nextId++}`, { ...e, group: input.group.trim() }, ctx.state.proxies.length));
      added++;
    });
    ctx.emit("proxies://changed", null);
    return { added, duplicates, bad };
  },
  proxies_check: (a, ctx) => {
    const ids = (a.ids as string[]).length ? (a.ids as string[]) : ctx.state.proxies.map((x) => x.id);
    // Results come one by one as events, after the call returns.
    setTimeout(() => {
      ids.forEach((id, i) => {
        const p = ctx.state.proxies.find((x) => x.id === id);
        if (!p) return;
        p.check = checkResult(p);
        ctx.emit("proxies://check", { id, result: p.check, done: i + 1, total: ids.length });
      });
    }, 50);
    return { total: ids.length, alive: ids.length };
  },
  proxies_check_settings: (a) => checkResult(a.proxy as ProxyEntry),
  /** A share link's scheme, server and port, as the engine's proxy.describe reads them (enough for the window). */
  proxies_describe: (a) => {
    const text = String(a.text ?? "").trim();
    const m = /^(vmess|vless|trojan|ss|hysteria2|hy2):\/\/(?:[^@/]*@)?([^:/?#]+):(\d+)/i.exec(text);
    if (!m) throw "[bad_request] not a vmess://, vless://, trojan://, ss:// or hysteria2:// link";
    const protocol = { hy2: "hysteria2", ss: "shadowsocks" }[m[1].toLowerCase()] ?? m[1].toLowerCase();
    const name = decodeURIComponent(text.split("#")[1] ?? "");
    const warnings = /[?&](insecure|allowInsecure)=1/.test(text) && !/[?&](pinSHA256|pcs)=/.test(text) ? ["the link asks to skip the server certificate check (insecure), which Xray 26 no longer does"] : [];
    return { kind: "xray", protocol, name, host: m[2], port: Number(m[3]), warnings };
  },
  extensions_list: () => [],
  recipes_list: (_a, { state }) => state.recipes,
  recipe_save: (a, ctx) => {
    const r = a.recipe as Recipe;
    const now = new Date().toISOString();
    const saved = { ...r, id: r.id || `r${ctx.state.nextId++}`, createdAt: r.createdAt ?? now, updatedAt: now };
    ctx.state.recipes = [...ctx.state.recipes.filter((x) => x.id !== saved.id), saved];
    ctx.emit("recipes://changed", null);
    return saved;
  },
  recipe_delete: (a, ctx) => {
    ctx.state.recipes = ctx.state.recipes.filter((x) => x.id !== a.id);
    ctx.emit("recipes://changed", null);
  },
  recipe_used_by: () => [],
  recipe_recording: () => [],

  /* cookies, site storage */
  cookies_list: (a, { state }) => ({ cookies: state.cookies[String(a.id)] ?? [], live: false, warnings: [] }),
  cookies_write: (a, ctx) => {
    const id = String(a.id);
    const change = a.change as { set?: Cookie[]; remove?: { name: string; domain: string; path: string }[]; clear?: "all" | "expired" | string[] | null };
    let list = ctx.state.cookies[id] ?? [];
    const before = list.length;
    const same = (x: { name: string; domain: string; path: string }, y: { name: string; domain: string; path: string }) =>
      x.name === y.name && x.domain === y.domain && x.path === y.path;
    if (change.clear === "all") list = [];
    else if (Array.isArray(change.clear)) {
      const domains = change.clear.map((d) => d.replace(/^\./, ""));
      list = list.filter((c) => !domains.some((d) => c.domain.replace(/^\./, "").endsWith(d)));
    }
    list = list.filter((c) => !(change.remove ?? []).some((k) => same(c, k)));
    const removed = before - list.length;
    for (const c of change.set ?? []) list = [...list.filter((x) => !same(x, c)), c];
    ctx.state.cookies[id] = list;
    return { set: change.set?.length ?? 0, removed, failed: 0, queued: 0, live: false };
  },
  storage_origins: () => ({ origins: [], live: false }),
  "engine:cookies.sites": () => [
    { id: "google", name: "Google", domains: ["google.com"] },
    { id: "facebook", name: "Facebook", domains: ["facebook.com"] },
  ],

  robot_list: () => ({ tasks: [] }),
  robot_log: () => [],

  /* automation */
  agent_chats: (_a, { state }) =>
    state.chats.map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, state: c.state, taskId: c.taskId, taskName: c.taskName, model: c.model })),
  agent_chat_get: (a, { state }) => {
    const c = state.chats.find((x) => x.id === a.id);
    if (!c) throw "[not_found] no such chat";
    return c;
  },
  agent_handoff: (_a, { state }) => state.handoff,
  agent_answer: (a, ctx) => {
    const q = ctx.state.handoff.questions.find((x) => x.id === a.questionId);
    if (!q) throw "[question_gone] no such question: it was answered, timed out or the agent stopped";
    ctx.state.handoff.questions = ctx.state.handoff.questions.filter((x) => x !== q);
    ctx.emit("agent://handoff", ctx.state.handoff);
    const chat = ctx.state.chats.find((c) => c.id === q.chatId);
    const index = chat?.log.findIndex((e) => e.kind === "question" && e.callId === q.callId) ?? -1;
    if (chat && index >= 0) {
      const entry = { ...chat.log[index], outcome: a.dismiss ? "dismissed" : "answered", answer: a.dismiss ? null : String(a.answer) };
      chat.log[index] = entry;
      ctx.emit("agent://chat", { chatId: chat.id, op: "update", index, entry });
    }
  },
  agent_take_over: (a, ctx) => {
    const p = find(ctx.state, String(a.profileId));
    if (p.run?.state !== "running") throw `[not_running] "${p.name}" is not running: open it first`;
    const chatId = (a.chatId as string | null) ?? null;
    const chats = Object.entries(ctx.state.handoff.driving).filter(([, ids]) => ids.includes(p.id)).map(([c]) => c);
    if (chatId && !chats.includes(chatId)) chats.push(chatId);
    const hold = { id: `h${ctx.state.nextId++}`, profileId: p.id, profileName: p.name, by: "user" as const, source: "user", reason: "", since: new Date().toISOString(), chatId, chats, waiting: false };
    ctx.state.handoff.holds = [...ctx.state.handoff.holds.filter((h) => h.profileId !== p.id), hold];
    ctx.emit("agent://handoff", ctx.state.handoff);
    return hold;
  },
  agent_return_control: (a, ctx) => {
    const before = ctx.state.handoff.holds.length;
    ctx.state.handoff.holds = ctx.state.handoff.holds.filter((h) => h.profileId !== a.profileId);
    if (before === ctx.state.handoff.holds.length) throw "[not_held] nobody has taken over this profile";
    ctx.emit("agent://handoff", ctx.state.handoff);
  },
  agent_show_profile: nothing,
  agent_stop: nothing,
  // A running profile's panel asks for its tabs and traffic.
  profile_control: (a) => (a.action === "tabs" ? [] : null),
  agent_settings_get: () => ({
    provider: "anthropic",
    anthropicModel: "claude-opus-5-5",
    effort: "high",
    openaiBaseUrl: "http://127.0.0.1:11434/v1",
    openaiModel: "",
    maxSteps: 60,
    anthropicKeySet: false,
    anthropicKeyHint: null,
    openaiKeySet: false,
    openaiKeyHint: null,
  }),
  tasks_list: () => ({ tasks: [] }),
  runs_list: () => [],
  tables_list: () => [],
  api_status: (_a, { state }) => ({
    running: state.settings.apiEnabled,
    port: state.settings.apiPort,
    url: `http://127.0.0.1:${state.settings.apiPort}`,
    error: null,
    requests: 0,
  }),
  mcp_command: () => ({ command: "/usr/bin/camou-manager", args: ["--mcp"] }),

  /* profiles */
  fingerprint_os_targets: (_a, { state }) =>
    state.appInfo.os === "macos"
      ? { camouwolf: ["macos"], camoucat: ["windows", "macos", "linux"] }
      : { camouwolf: ["windows", "linux"], camoucat: ["windows", "macos", "linux"] },
  profiles_history: (a, { state }) => state.history[String(a.id)] ?? [],
  profiles_list: (_a, { state }) => state.profiles,
  library_get: (_a, { state }) => state.library,
  profiles_create: async (a, ctx) => {
    const { state } = ctx;
    const input = a.input as { settings: ProfileSettings; count: number; namePattern: string; startNumber: number; jobId?: string };
    const jobId = input.jobId ?? `job-${state.nextId}`;
    const count = Math.max(1, input.count);
    const start = input.startNumber || 1;
    const base = input.settings.name.trim() || `Profile ${state.profiles.length + 1}`;
    const ids: string[] = [];
    ctx.emit("profiles://job", { jobId, kind: "create", done: 0, total: count, failed: 0 });
    for (let i = 0; i < count; i++) {
      const id = `p${state.nextId++}`;
      const os = input.settings.os === "auto" ? (state.appInfo.os as Profile["os"]) : input.settings.os;
      const p = makeProfile(id, { ...input.settings, os, name: makeName(input.namePattern, base, start + i, start + count - 1, count) }, state.profiles.length + 1);
      state.profiles.push(p);
      history(state, id, "created", { engine: p.engine });
      ids.push(id);
      changed(ctx, [p], []);
      ctx.emit("profiles://job", { jobId, kind: "create", done: i + 1, total: count, failed: 0 });
    }
    ctx.emit("profiles://job", { jobId, kind: "create", done: count, total: count, failed: 0, finished: true });
    return { jobId, ids, failed: 0, cancelled: false, error: null };
  },
  /* import from browsers on this computer: one Chrome profile, with saved passwords */
  profiles_import_sources: () => [
    {
      key: "chrome|/home/test/.config/google-chrome|Default",
      browser: "chrome",
      family: "chromium",
      name: "Person 1",
      dir: "/home/test/.config/google-chrome",
      profile: "Default",
      cookies: true,
      bookmarks: true,
      logins: true,
    },
  ],
  profiles_import_browsers: (a, ctx) => {
    const input = a.input as { keys: string[]; engine: string; cookies: boolean; bookmarks: boolean; logins?: boolean };
    const results = input.keys.map((key) => {
      const id = `p${ctx.state.nextId++}`;
      const p = makeProfile(id, { name: "Chrome – Person 1", engine: input.engine === "camoucat" ? "camoucat" : "camouwolf" }, ctx.state.profiles.length + 1);
      ctx.state.profiles.push(p);
      changed(ctx, [p], []);
      // As logins.importSource answers: counts only, and why some were skipped.
      const logins = input.logins ? { logins: 5, loginsSkipped: 2, loginsReasons: { v20: 1, keyring_locked: 1 } } : {};
      return { key, name: p.name, id, cookies: input.cookies ? 12 : 0, bookmarks: input.bookmarks ? 3 : 0, warnings: [], ...logins };
    });
    return { results };
  },
  profiles_update: (a, ctx) => {
    const p = find(ctx.state, String(a.id));
    const patch = { ...(a.patch as Record<string, unknown>) };
    for (const k of ["id", "createdAt", "fingerprint", "locked", "sealed", "running", "busy", "dataSealed", "screenshotAt", "os"]) delete patch[k];
    const fields = Object.keys(patch).filter((k) => JSON.stringify((p as unknown as Record<string, unknown>)[k]) !== JSON.stringify(patch[k]));
    Object.assign(p, patch, { updatedAt: new Date().toISOString() });
    learnTags(ctx, p.tags);
    if (fields.length) history(ctx.state, p.id, "edited", { fields });
    changed(ctx, [p], []);
    return p;
  },
  profiles_bulk_update: (a, ctx) => {
    const patch = a.patch as { set: Record<string, unknown>; tagsAdd?: string[]; tagsRemove?: string[] };
    const updated: Profile[] = [];
    for (const id of a.ids as string[]) {
      const p = find(ctx.state, id);
      const { name: _n, os: _o, ...set } = patch.set;
      Object.assign(p, set);
      const drop = (patch.tagsRemove ?? []).map((t) => t.toLowerCase());
      p.tags = [...p.tags.filter((t) => !drop.includes(t.toLowerCase())), ...(patch.tagsAdd ?? []).filter((t) => !p.tags.includes(t))];
      learnTags(ctx, p.tags);
      updated.push(p);
    }
    changed(ctx, updated, []);
    return { updated: updated.map((p) => p.id), skipped: [] };
  },
  profiles_trash: (a, ctx) => {
    const updated: Profile[] = [];
    const skipped: string[] = [];
    for (const id of a.ids as string[]) {
      const p = find(ctx.state, id);
      if (p.running) skipped.push(id);
      else if (!p.deletedAt) {
        p.deletedAt = new Date().toISOString();
        history(ctx.state, id, "trashed", null);
        updated.push(p);
      }
    }
    changed(ctx, updated, []);
    return { updated: updated.map((p) => p.id), skipped };
  },
  profiles_restore: (a, ctx) => {
    const updated = (a.ids as string[]).map((id) => find(ctx.state, id)).filter((p) => p.deletedAt);
    for (const p of updated) {
      p.deletedAt = null;
      history(ctx.state, p.id, "restored", null);
    }
    changed(ctx, updated, []);
    return { updated: updated.map((p) => p.id), skipped: [] };
  },
  profiles_delete: (a, ctx) => removeProfiles(ctx, a.ids as string[]),
  profiles_empty_trash: (_a, ctx) =>
    removeProfiles(
      ctx,
      ctx.state.profiles.filter((p) => p.deletedAt).map((p) => p.id),
    ),
  profile_launch: (a, ctx) => {
    const p = find(ctx.state, String(a.id));
    guardLaunch(ctx.state, p);
    p.running = true;
    p.run = { state: "running", startedAt: Date.now() };
    p.openCount += 1;
    p.lastOpenedAt = new Date().toISOString();
    history(ctx.state, p.id, "opened", null);
    changed(ctx, [p], []);
    return p;
  },
  profiles_launch_many: (a, ctx) =>
    (a.ids as string[]).map((id) => {
      try {
        handlers.profile_launch({ id }, ctx);
        return { id, ok: true };
      } catch (e) {
        return { id, ok: false, error: String(e) };
      }
    }),
  profile_close: (a, ctx) => {
    const p = find(ctx.state, String(a.id));
    p.running = false;
    p.run = null;
    history(ctx.state, p.id, "closed", null);
    changed(ctx, [p], []);
  },
  set_running_profiles: nothing,
  groups_save: (a, ctx) => {
    const input = a.input as { id?: string | null; name: string; color?: string; allowDirect?: boolean };
    const name = input.name.trim();
    if (!name) throw "[bad_request] the group needs a name";
    const lib = ctx.state.library;
    let g = input.id ? lib.groups.find((x) => x.id === input.id) : undefined;
    if (g) {
      g.name = name;
      if (input.color) g.color = input.color;
      if (input.allowDirect !== undefined) g.allowDirect = input.allowDirect;
    } else {
      g = {
        id: `g${ctx.state.nextId++}`,
        name,
        color: input.color ?? "#6d5efc",
        order: lib.groups.length,
        bookmarks: [],
        extensions: [],
        allowDirect: input.allowDirect ?? false,
        createdAt: new Date().toISOString(),
      } satisfies Group;
      lib.groups.push(g);
    }
    ctx.emit("library://changed", lib);
    return g;
  },
  groups_delete: (a, ctx) => {
    const lib = ctx.state.library;
    lib.groups = lib.groups.filter((g) => g.id !== a.id);
    const moved = ctx.state.profiles.filter((p) => p.groupId === a.id);
    for (const p of moved) {
      p.groupId = (a.moveTo as string | null) ?? null;
      if (a.trashProfiles) p.deletedAt = new Date().toISOString();
    }
    ctx.emit("library://changed", lib);
    changed(ctx, moved, []);
  },
};

/* ------------------------------------------------------------ helpers */

/** host:port[:user:pass] or kind://[user:pass@]host:port; a host "dead.*" fails the check. */
function parseProxyLine(line: string, kind: string): Partial<ProxyEntry> | null {
  const url = /^(https?|socks[45]):\/\/(?:([^:@]+):([^@]*)@)?([^:/]+):(\d+)\/?$/i.exec(line);
  if (url) return { kind: url[1].toLowerCase() as ProxyEntry["kind"], username: url[2] ?? "", password: url[3] ?? "", host: url[4], port: Number(url[5]) };
  const parts = line.split(":");
  if ((parts.length === 2 || parts.length === 4) && /^\d+$/.test(parts[1])) {
    return { kind: kind as ProxyEntry["kind"], host: parts[0], port: Number(parts[1]), username: parts[2] ?? "", password: parts[3] ?? "" };
  }
  return null;
}

function checkResult(p: Pick<ProxyEntry, "kind" | "host">): NonNullable<ProxyEntry["check"]> {
  const ok = !p.host.startsWith("dead.");
  const udp = ["socks5", "xray", "wireguard"].includes(p.kind);
  return {
    ok,
    ip: ok ? "198.51.100.7" : null,
    latencyMs: ok ? 120 : null,
    countryCode: ok ? "VN" : null,
    country: ok ? "Vietnam" : null,
    city: ok ? "Hanoi" : null,
    timezone: ok ? "Asia/Ho_Chi_Minh" : null,
    isp: ok ? "Fake ISP" : null,
    asn: ok ? "AS64500" : null,
    type: ok ? "residential" : "unknown",
    error: ok ? null : "connection refused",
    // SOCKS5 and tunnels carry UDP (from another address than the TCP exit); an HTTP proxy cannot.
    udp: ok ? udp : null,
    udpIp: ok && udp ? "198.51.100.8" : null,
    udpError: ok && !udp ? "HTTP proxies carry TCP only" : null,
    checkedAt: new Date().toISOString(),
  };
}

function find(state: State, id: string): Profile {
  const p = state.profiles.find((x) => x.id === id);
  if (!p) throw `[not_found] no profile ${id}`;
  return p;
}

function changed(ctx: Ctx, upserted: Profile[], removed: string[]): void {
  if (upserted.length || removed.length) ctx.emit("profiles://changed", { upserted, removed });
}

function history(state: State, id: string, kind: string, detail: Record<string, unknown> | null): void {
  (state.history[id] ??= []).unshift({ at: new Date().toISOString(), kind, ...(detail ? { detail } : {}) });
}

function learnTags(ctx: Ctx, tags: string[]): void {
  const lib = ctx.state.library;
  const fresh = tags.filter((t) => !lib.tags.some((x) => x.name.toLowerCase() === t.toLowerCase()));
  if (!fresh.length) return;
  lib.tags.push(...fresh.map((name) => ({ name, color: "#64748b" })));
  ctx.emit("library://changed", lib);
}

function removeProfiles(ctx: Ctx, ids: string[]): { updated: string[]; skipped: string[] } {
  const updated: string[] = [];
  const skipped: string[] = [];
  for (const id of ids) {
    const p = ctx.state.profiles.find((x) => x.id === id);
    if (!p) continue;
    if (p.running) skipped.push(id);
    else updated.push(id);
  }
  ctx.state.profiles = ctx.state.profiles.filter((p) => !updated.includes(p.id));
  changed(ctx, [], updated);
  return { updated, skipped };
}

/** The same numbering as make_name in src-tauri/src/profiles/mod.rs. */
export function makeName(pattern: string, base: string, n: number, last: number, count: number): string {
  const b = base.trim() || "Profile";
  let pat = pattern.trim();
  if (!pat) {
    if (count <= 1) return b;
    pat = "{name} {n}";
  }
  const width = String(last).length;
  const out = pat
    .replace("{0n}", String(n).padStart(width, "0"))
    .replace("{n}", String(n))
    .replace("{name}", b)
    .replace("{date}", new Date().toISOString().slice(0, 10));
  return count > 1 && out === pat && !pat.includes("{n}") && !pat.includes("{0n}") ? `${out} ${n}` : out;
}
