/**
 * Camou Manager SDK for Node.js (18+): manage profiles through the app's
 * local API and drive a running profile with Playwright or Puppeteer. One
 * file, no dependencies: copy it next to your script, or install the folder.
 *
 *   import { chromium, firefox } from "playwright";
 *   import { CamouManager } from "./camou-manager.mjs";
 *
 *   const cm = new CamouManager(); // finds the running app (Automation > API must be on)
 *   const p = await cm.createProfile({ name: "Shop 1", engine: "camouwolf", proxy: "socks5://user:pass@1.2.3.4:1080" });
 *   const { browser, context } = await cm.connect({ chromium, firefox }, p.id);
 *   const page = context.pages()[0] ?? (await context.newPage());
 *   await page.goto("https://example.com");
 *   await browser.close(); // disconnects; the profile stays open
 *   await cm.stop(p.id);
 *
 * Use the same Playwright major.minor as the app's engine: npm i playwright@1.62.
 * Other versions may connect but are not supported (some actions can fail
 * without a clear error). Puppeteer works with Camouwolf profiles (any version).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const VERSION = "1.0.0";
const APP_ID = "dev.camoumanager.desktop";

const q = (s) => encodeURIComponent(String(s));

export class ApiError extends Error {
  constructor(status, code, message) {
    super(`[${code}] ${message}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function dataDirs() {
  const dirs = [];
  if (process.env.CAMOU_MANAGER_DATA) dirs.push(process.env.CAMOU_MANAGER_DATA);
  const home = os.homedir();
  if (process.platform === "win32") dirs.push(path.join(process.env.APPDATA ?? path.join(home, "AppData", "Roaming"), APP_ID));
  else if (process.platform === "darwin") dirs.push(path.join(home, "Library", "Application Support", APP_ID));
  else dirs.push(path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), APP_ID));
  return dirs;
}

/**
 * { url, token } of the running app: CAMOU_API_URL and CAMOU_API_TOKEN, or
 * the api.json the app writes while its API is on (CAMOU_MANAGER_DATA points
 * at a portable install's data folder).
 */
export function discover() {
  const { CAMOU_API_URL: url, CAMOU_API_TOKEN: token } = process.env;
  if (url && token) return { url: url.replace(/\/+$/, ""), token };
  for (const dir of dataDirs()) {
    const file = path.join(dir, "api.json");
    if (fs.existsSync(file)) {
      const info = JSON.parse(fs.readFileSync(file, "utf8"));
      return { url: info.url.replace(/\/+$/, ""), token: info.token };
    }
  }
  throw new ApiError(0, "not_found", "Camou Manager's API is not on: turn it on in Automation > API, or set CAMOU_API_URL and CAMOU_API_TOKEN");
}

const flag = (v) => (v === undefined || v === null ? undefined : v ? "true" : "false");

export class CamouManager {
  /** @param {{ url?: string, token?: string, timeoutMs?: number }} [options] */
  constructor(options = {}) {
    const found = options.url && options.token ? options : discover();
    this.url = (options.url ?? found.url).replace(/\/+$/, "");
    this.token = options.token ?? found.token;
    this.timeoutMs = options.timeoutMs ?? 300_000;
  }

  /* ------------------------------------------------------------ plumbing */

  async request(method, p, body, query) {
    const q = new URLSearchParams(Object.entries(query ?? {}).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));
    const url = `${this.url}/api/v1${p}${q.size ? `?${q}` : ""}`;
    let res;
    try {
      res = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new ApiError(0, "unreachable", `cannot reach Camou Manager at ${this.url} (${e?.cause?.message ?? e?.message ?? e}): is the app running, with Automation > API on?`);
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* not JSON */
    }
    if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? "error", data?.error?.message ?? res.statusText);
    return data;
  }

  /* ------------------------------------------------------------ app */

  status() {
    return this.request("GET", "/status");
  }

  /* ------------------------------------------------------------ profiles */

  /** Profiles that match; `group` is a group's id or name. */
  async profiles({ search, group, tag, engine, running, trash, limit, offset } = {}) {
    return (await this.request("GET", "/profiles", undefined, { search, group, tag, engine, running: flag(running), trash: trash ? "true" : undefined, limit, offset })).items;
  }

  profile(id) {
    return this.request("GET", `/profiles/${id}`);
  }

  /** The profile with exactly this name, or null. */
  async find(name) {
    return (await this.profiles({ search: name })).find((p) => p.name === name) ?? null;
  }

  /**
   * Make profiles. Settings as in the app: name, engine ("camouwolf" or
   * "camoucat"), os, group (name or id), tags, notes, proxy (one line such as
   * "socks5://user:pass@host:port", or "none"), startUrls, ... plus count and
   * namePattern. Returns the new profiles.
   */
  async createProfiles(settings = {}) {
    return (await this.request("POST", "/profiles", settings)).items;
  }

  async createProfile(settings = {}) {
    return (await this.createProfiles({ ...settings, count: 1 }))[0];
  }

  updateProfile(id, patch) {
    return this.request("PATCH", `/profiles/${id}`, patch);
  }

  /** To the trash, or for good. */
  deleteProfile(id, { permanent = false } = {}) {
    return this.request("DELETE", `/profiles/${id}`, undefined, { permanent: permanent ? "true" : undefined });
  }

  restoreProfile(id) {
    return this.request("POST", `/profiles/${id}/restore`);
  }

  regenerateFingerprint(id, { os } = {}) {
    return this.request("POST", `/profiles/${id}/fingerprint`, os ? { os } : {});
  }

  /* ------------------------------------------------------------ running */

  /**
   * Open the profile (or find it open). The answer's `automation` says where
   * to connect: playwright.wsEndpoint, and cdp when the DevTools port is open.
   */
  start(id, { headless = false, remoteDebugging = false, url } = {}) {
    return this.request("POST", `/profiles/${id}/start`, { headless, remoteDebugging, ...(url ? { url } : {}) });
  }

  /** Close the profile; resolves once its data is put away. */
  stop(id) {
    return this.request("POST", `/profiles/${id}/stop`);
  }

  kill(id) {
    return this.request("POST", `/profiles/${id}/kill`);
  }

  automation(id) {
    return this.request("GET", `/profiles/${id}/automation`);
  }

  openUrl(id, url) {
    return this.request("POST", `/profiles/${id}/open`, { url });
  }

  tabs(id) {
    return this.request("GET", `/profiles/${id}/tabs`);
  }

  async running() {
    return (await this.request("GET", "/running")).items;
  }

  stopAll() {
    return this.request("POST", "/stop-all");
  }

  /* ------------------------------------------------------------ data */

  cookies(id, { expired = false } = {}) {
    return this.request("GET", `/profiles/${id}/cookies`, undefined, { expired: expired ? "true" : undefined });
  }

  /**
   * Add cookies: a list of {name, value, domain, path, ...}, or { text } with
   * a cookie file (Netscape cookies.txt or JSON); replace clears first.
   */
  setCookies(id, cookiesOrText, { replace = false } = {}) {
    const body = typeof cookiesOrText === "string" ? { text: cookiesOrText, replace } : { cookies: cookiesOrText ?? [] };
    return this.request("POST", `/profiles/${id}/cookies`, body);
  }

  /* ------------------------------------------------------------ library */

  async groups() {
    return (await this.request("GET", "/groups")).items;
  }

  createGroup(name, { color } = {}) {
    return this.request("POST", "/groups", { name, color });
  }

  async proxies() {
    return (await this.request("GET", "/proxies")).items;
  }

  /** Add a proxy to the library from one line ("socks5://user:pass@host:port", a vless:// or hysteria2:// link). */
  addProxy(line, { name } = {}) {
    return this.request("POST", "/proxies", { line, name });
  }

  /**
   * Check library proxies (all without `ids`): each item's `check` has ok,
   * ip, country, latencyMs, type, and udp / udpIp / udpError (whether it
   * carries UDP, and the address UDP leaves from).
   */
  checkProxies(ids, { lookup = true } = {}) {
    return this.request("POST", "/proxies/check", { ids, lookup });
  }

  async extensions() {
    return (await this.request("GET", "/extensions")).items;
  }

  /* ------------------------------------------------------------ recipes */

  async recipes() {
    return (await this.request("GET", "/recipes")).items;
  }

  /** A recipe with its steps, by id or name. */
  recipe(recipe) {
    return this.request("GET", `/recipes/${q(recipe)}`);
  }

  /** A recipe exported from the app (the parsed file), or { name, steps, variables }. */
  createRecipe(recipe) {
    return this.request("POST", "/recipes", recipe);
  }

  updateRecipe(recipe, patch) {
    return this.request("PATCH", `/recipes/${q(recipe)}`, patch);
  }

  deleteRecipe(recipe) {
    return this.request("DELETE", `/recipes/${q(recipe)}`);
  }

  /**
   * Runs a recipe in profiles (ids or names), groups and tags. Other options
   * are the run's: dataTable, dataMode, concurrency, headless, keepOpen,
   * retries, tab, stepDelayMin, stepDelayMax, stepTimeoutMs, outputTable.
   * Unless wait is false, resolves with the finished run.
   */
  async runRecipe(recipe, { profiles = [], groups = [], tags = [], vars = {}, wait = true, poll = 60, ...options } = {}) {
    const run = await this.request("POST", `/recipes/${q(recipe)}/run`, { profiles, groups, tags, vars, ...options });
    return wait ? this.waitRun(run.id, { poll }) : run;
  }

  async runs({ recipe, limit = 50 } = {}) {
    return (await this.request("GET", "/runs", undefined, { recipe, limit })).items;
  }

  /** One run; with wait (seconds) the answer comes when it ends or the time is up. */
  run(id, { wait } = {}) {
    return this.request("GET", `/runs/${q(id)}`, undefined, { wait });
  }

  async waitRun(id, { poll = 60 } = {}) {
    const step = Math.max(1, Math.min(poll, Math.floor(this.timeoutMs / 1000) - 5));
    for (;;) {
      const r = await this.run(id, { wait: step });
      if (r.state !== "running") return r;
    }
  }

  cancelRun(id) {
    return this.request("POST", `/runs/${q(id)}/cancel`);
  }

  /* ------------------------------------------------------------ tables */

  async tables() {
    return (await this.request("GET", "/tables")).items;
  }

  /** Rows of a table (by id or name). */
  async tableRows(table, { offset = 0, limit = 1000, search } = {}) {
    return (await this.request("GET", `/tables/${q(table)}/rows`, undefined, { offset, limit, search })).rows;
  }

  /** Adds rows to a table, made when no table has the name. */
  appendRows(table, rows) {
    return this.request("POST", `/tables/${q(table)}/rows`, { rows });
  }

  deleteTable(table) {
    return this.request("DELETE", `/tables/${q(table)}`);
  }

  /* ------------------------------------------------------------ schedules */

  async tasks() {
    return (await this.request("GET", "/tasks")).tasks;
  }

  runTask(id) {
    return this.request("POST", `/tasks/${q(id)}/run`);
  }

  /* ------------------------------------------------------------ the user in the AI agent's loop */

  /** { questions, holds, driving }: what the app's AI agent asks, the profiles the user has taken over. */
  agentHandoff() {
    return this.request("GET", "/agent/handoff");
  }

  /** Answers a question of the AI agent (an id from agentHandoff().questions). */
  answerQuestion(id, answer) {
    return this.request("POST", `/agent/questions/${q(id)}/answer`, { answer: String(answer) });
  }

  /** Closes a question without an answer: the agent goes on without it. */
  dismissQuestion(id) {
    return this.request("POST", `/agent/questions/${q(id)}/answer`, { dismiss: true });
  }

  /** Takes a running profile from the AI agent and MCP clients until returnControl. */
  takeControl(id, { reason } = {}) {
    return this.request("POST", `/profiles/${q(id)}/take-control`, reason ? { reason } : {});
  }

  /** Gives a profile back; the agent that waited reads the note and the page as it is now. */
  returnControl(id, { note } = {}) {
    return this.request("POST", `/profiles/${q(id)}/return-control`, note ? { note } : {});
  }

  /* ------------------------------------------------------------ drivers */

  /**
   * Open the profile and connect Playwright to it. `playwright` is the
   * module (or { chromium, firefox }). Resolves { browser, context }: the
   * context is the profile itself. browser.close() only disconnects.
   */
  async connect(playwright, id, startOptions = {}) {
    const s = await this.start(id, startOptions);
    const a = s.automation.playwright;
    const type = playwright[a.browserType];
    if (!type?.connect) throw new ApiError(0, "bad_request", `pass the playwright module: it has no ${a.browserType}`);
    const browser = await type.connect(a.wsEndpoint);
    return { browser, context: browser.contexts()[0], profile: s.profile };
  }

  /**
   * Open a Camouwolf profile with its DevTools port and connect Puppeteer.
   * browser.disconnect() leaves the profile open.
   */
  async connectPuppeteer(puppeteer, id, startOptions = {}) {
    const p = await this.profile(id);
    if (p.engine !== "camouwolf") throw new ApiError(400, "unsupported", "Puppeteer works with Camouwolf profiles; connect to Camoucat with Playwright (connect)");
    const s = await this.start(id, { ...startOptions, remoteDebugging: true });
    if (!s.automation.cdp) {
      throw new ApiError(409, "no_cdp", "the profile is open without its DevTools port: stop it first, or turn on the port in its settings");
    }
    return puppeteer.connect({ browserWSEndpoint: s.automation.cdp.wsEndpoint, defaultViewport: null });
  }
}
