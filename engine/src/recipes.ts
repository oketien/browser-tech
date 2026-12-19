/**
 * Recipes (78): steps recorded from what a person does in a profile, then
 * played back in any profile.
 *
 * Recording uses Playwright's own recorder in its programmatic mode: it
 * names elements the way a person sees them (role and label, text, test id)
 * rather than by page structure, so a recipe survives small page changes.
 * Playback drives the same locators through real input events.
 */
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { BrowserContext, Locator, Page } from "playwright-core";
import { RpcError } from "./errors.js";
import * as launch from "./launch.js";
import * as mirror from "./mirror.js";
import { notify } from "./rpc.js";

/* ------------------------------------------------------------ steps */

export interface Step {
  id?: string;
  action: string;
  /** What the person calls this step; shown instead of the generated text. */
  label?: string;
  /** A failure is noted and the recipe goes on. */
  optional?: boolean;
  /** Skipped, kept in the recipe. */
  disabled?: boolean;
  timeoutMs?: number;
  [key: string]: unknown;
}

export const ACTIONS = [
  "navigate",
  "click",
  "fill",
  "type",
  "press",
  "check",
  "uncheck",
  "select",
  "hover",
  "upload",
  "scroll",
  "wait",
  "waitFor",
  "waitForUrl",
  "assertVisible",
  "assertText",
  "assertValue",
  "assertChecked",
  "assertUrl",
  "extract",
  "setVar",
  "screenshot",
  "evaluate",
  "newTab",
  "switchTab",
  "closeTab",
  "goBack",
  "goForward",
  "reload",
  "dialog",
  "stopIf",
] as const;

const KNOWN = new Set<string>(ACTIONS);

/** Playwright's recorder keeps modifier keys as a bit mask. */
function modifiersOf(mask: unknown): string[] {
  const m = typeof mask === "number" ? mask : 0;
  const out: string[] = [];
  if (m & 1) out.push("Alt");
  if (m & 2 || m & 4) out.push("ControlOrMeta");
  if (m & 8) out.push("Shift");
  return out;
}

const pageLike = (u: unknown) => typeof u === "string" && /^https?:/i.test(u);

/**
 * One action of Playwright's recorder as a recipe step, or null for those a
 * recipe has no use for (a snapshot assertion, a blank new tab's address).
 */
export function fromRecorder(a: Record<string, unknown>): Step | null {
  const selector = typeof a.selector === "string" ? a.selector : "";
  switch (a.name) {
    case "navigate":
      return pageLike(a.url) ? { action: "navigate", url: a.url } : null;
    case "openPage":
      return { action: "newTab", ...(pageLike(a.url) ? { url: a.url } : {}) };
    case "closePage":
      return { action: "closeTab" };
    case "click": {
      const step: Step = { action: "click", selector };
      if (a.button && a.button !== "left") step.button = a.button;
      if (typeof a.clickCount === "number" && a.clickCount > 1) step.clickCount = a.clickCount;
      const mods = modifiersOf(a.modifiers);
      if (mods.length) step.modifiers = mods;
      return step;
    }
    case "hover":
      return { action: "hover", selector };
    case "fill":
      return { action: "fill", selector, value: String(a.text ?? "") };
    case "press":
      return { action: "press", selector, key: [...modifiersOf(a.modifiers), String(a.key ?? "")].join("+") };
    case "check":
    case "uncheck":
      return { action: a.name, selector };
    case "select":
      return { action: "select", selector, values: Array.isArray(a.options) ? a.options.map(String) : [] };
    case "setInputFiles":
      return { action: "upload", selector, files: Array.isArray(a.files) ? a.files.map(String) : [] };
    case "assertText":
      return { action: "assertText", selector, text: String(a.text ?? ""), exact: !a.substring };
    case "assertValue":
      return { action: "assertValue", selector, value: String(a.value ?? "") };
    case "assertChecked":
      return { action: "assertChecked", selector, checked: a.checked !== false };
    case "assertVisible":
      return { action: "assertVisible", selector };
    default:
      return null;
  }
}

/** Whether a step, as stored, is one this engine can play. */
export function checkSteps(v: unknown): Step[] {
  if (!Array.isArray(v)) throw new RpcError("the recipe has no steps", "bad_request");
  if (v.length > 2000) throw new RpcError("a recipe holds at most 2000 steps", "bad_request");
  return v.map((s, i) => {
    if (!s || typeof s !== "object" || typeof (s as Step).action !== "string") throw new RpcError(`step ${i + 1} is not a step`, "bad_request");
    if (!KNOWN.has((s as Step).action)) throw new RpcError(`step ${i + 1}: unknown action "${(s as Step).action}"`, "bad_request");
    return s as Step;
  });
}

/* ------------------------------------------------------------ templates */

export interface TotpWindow {
  label: string;
  code: string;
  /** Unix seconds the code is valid from and until. */
  from: number;
  to: number;
}

export interface TemplateContext {
  vars: Record<string, string>;
  totp: TotpWindow[];
  page?: Page | null;
  now?: () => number;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The code a profile's authenticator shows now, for `{{totp}}` or `{{totp:label}}`. */
export function totpNow(list: TotpWindow[], label: string, nowSecs: number): string {
  const mine = list.filter((w) => !label || w.label.toLowerCase() === label.toLowerCase());
  if (!mine.length) throw new RpcError(label ? `the profile has no 2FA code named "${label}"` : "the profile has no 2FA code", "bad_request");
  const w = mine.find((x) => x.from <= nowSecs && nowSecs < x.to);
  if (!w) throw new RpcError("the 2FA codes given to this run have run out; run the recipe again", "expired");
  return w.code;
}

/**
 * Fills `{{name}}` in a step's text from the run's variables and a few
 * built-ins. An unknown name is an error rather than an empty string, so a
 * typo does not quietly type nothing into a form.
 */
export async function render(text: unknown, ctx: TemplateContext): Promise<string> {
  const s = typeof text === "string" ? text : text == null ? "" : String(text);
  if (!s.includes("{{")) return s;
  const now = ctx.now ? ctx.now() : Date.now();
  const parts: string[] = [];
  let last = 0;
  for (const m of s.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g)) {
    parts.push(s.slice(last, m.index));
    last = (m.index ?? 0) + m[0].length;
    const [name, ...restParts] = m[1].split(":");
    const arg = restParts.join(":").trim();
    const key = name.trim();
    let value: string;
    if (Object.hasOwn(ctx.vars, m[1])) value = ctx.vars[m[1]];
    else if (key === "totp") {
      // A code about to expire may be rejected by the time it is sent: take the next one.
      let secs = Math.floor(now / 1000);
      const cur = ctx.totp.find((w) => (!arg || w.label.toLowerCase() === arg.toLowerCase()) && w.from <= secs && secs < w.to);
      if (cur && cur.to - secs < 3) {
        await new Promise((r) => setTimeout(r, (cur.to - secs) * 1000 + 200));
        secs = cur.to;
      }
      value = totpNow(ctx.totp, arg, secs);
    } else if (key === "now") value = new Date(now).toISOString();
    else if (key === "date" || key === "time") {
      const d = new Date(now);
      value = key === "date" ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    } else if (key === "timestamp") value = String(Math.floor(now / 1000));
    else if (key === "uuid") value = randomUUID();
    else if (key === "random") {
      const [a, b] = (arg || "0-100").split("-").map((x) => Number.parseInt(x, 10));
      const lo = Number.isFinite(a) ? a : 0;
      const hi = Number.isFinite(b) ? Math.max(lo, b) : lo + 100;
      value = String(lo + Math.floor(Math.random() * (hi - lo + 1)));
    } else if (key === "url") value = ctx.page?.url() ?? "";
    else if (key === "title") value = ctx.page ? await ctx.page.title().catch(() => "") : "";
    else if (Object.hasOwn(ctx.vars, key)) value = ctx.vars[key];
    else throw new RpcError(`unknown variable {{${m[1]}}}`, "bad_request");
    parts.push(value);
  }
  parts.push(s.slice(last));
  return parts.join("");
}

/* ------------------------------------------------------------ recording */

interface Recording {
  context: BrowserContext;
  steps: Step[];
  /** Pages in the order the recipe first used them; a step's tab is its place here. */
  pages: Page[];
  current: number;
  /** The last step came from the recorder and may still be updated (typing goes on). */
  open: boolean;
}

const recordings = new Map<string, Recording>();

/** Whether the profile's recorder is in use by a recording. */
export function recorderBusy(id: string): boolean {
  return recordings.has(id);
}

/** Playwright's recorder hooks: internal, but kept for its own VS Code extension. */
interface RecorderSink {
  actionAdded?: (page: Page, data: { action: Record<string, unknown> }) => void;
  actionUpdated?: (page: Page, data: { action: Record<string, unknown> }) => void;
}
interface RecorderContext {
  _enableRecorder(params: Record<string, unknown>, sink?: RecorderSink): Promise<void>;
  _disableRecorder(): Promise<void>;
}

function pushStep(id: string, r: Recording, step: Step, replace: boolean) {
  if (replace && r.open && r.steps.length) {
    const prev = r.steps[r.steps.length - 1];
    step.id = prev.id;
    r.steps[r.steps.length - 1] = step;
    notify({ type: "recipe-record", id, op: "update", index: r.steps.length - 1, step });
    return;
  }
  step.id = randomUUID();
  r.steps.push(step);
  notify({ type: "recipe-record", id, op: "add", index: r.steps.length - 1, step });
}

function onRecorded(id: string, r: Recording, page: Page, action: Record<string, unknown>, update: boolean) {
  let index = r.pages.indexOf(page);
  if (index < 0) {
    r.pages.push(page);
    index = r.pages.length - 1;
  }
  const step = fromRecorder(action);
  if (!step) return;
  if (index !== r.current && !(step.action === "newTab")) {
    pushStep(id, r, { action: "switchTab", index }, false);
    r.open = false;
  }
  if (step.action === "newTab") index = r.pages.length - 1;
  r.current = index;
  // Clicking into a box before typing in it is one step, not two.
  const prev = r.steps[r.steps.length - 1];
  if (!update && step.action === "fill" && prev?.action === "click" && prev.selector === step.selector && !prev.modifiers && !prev.button) {
    pushStep(id, r, step, true);
    r.open = true;
    return;
  }
  pushStep(id, r, step, update);
  r.open = true;
}

export async function recordStart(p: { id?: unknown; url?: unknown }) {
  const s = launch.liveSession(p.id);
  if (!s) throw new RpcError("the profile is not running", "not_running");
  const id = String(p.id);
  if (recordings.has(id)) throw new RpcError("this profile is already recording", "busy");
  if (mirror.leading(id)) throw new RpcError("this profile leads a mirror; stop it first", "busy");
  const first = s.context.pages()[0] ?? (await s.context.newPage());
  const r: Recording = { context: s.context, steps: [], pages: [first], current: 0, open: false };
  recordings.set(id, r);
  const sink: RecorderSink = {
    actionAdded: (page: Page, data: { action: Record<string, unknown> }) => onRecorded(id, r, page, data.action, false),
    actionUpdated: (page: Page, data: { action: Record<string, unknown> }) => onRecorded(id, r, page, data.action, true),
  };
  try {
    await (s.context as unknown as RecorderContext)._enableRecorder({ mode: "recording", recorderMode: "api", language: "javascript" }, sink);
  } catch (e) {
    recordings.delete(id);
    throw new RpcError(`the recorder did not start: ${e instanceof Error ? e.message.split("\n")[0] : e}`, "record_failed");
  }
  s.context.once("close", () => {
    if (recordings.get(id) === r) notify({ type: "recipe-record", id, op: "ended" });
  });
  const url = typeof p.url === "string" && p.url.trim() ? launch.safeUrl(p.url.trim()) : "";
  if (url) {
    await first.bringToFront().catch(() => undefined);
    await first.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => undefined);
  }
  return { recording: true };
}

/** Ends a recording and hands back its steps; also after the browser closed under it. */
export async function recordStop(p: { id?: unknown }) {
  const id = String(p.id);
  const r = recordings.get(id);
  if (!r) throw new RpcError("this profile is not recording", "not_found");
  recordings.delete(id);
  await (r.context as unknown as RecorderContext)._disableRecorder().catch(() => undefined);
  return { steps: r.steps };
}

export function recording(p: { id?: unknown }) {
  const r = recordings.get(String(p.id));
  return r ? { recording: true, steps: r.steps } : { recording: false, steps: [] };
}

/* ------------------------------------------------------------ playback */

interface Job {
  cancelled: boolean;
  page: Page | null;
  opened: Page[];
}

const jobs = new Map<string, Job>();

export interface StepResult {
  index: number;
  action: string;
  ok: boolean;
  skipped?: boolean;
  ms: number;
  error?: string;
}

export interface RunResult {
  ok: boolean;
  cancelled: boolean;
  /** A stopIf step matched: the recipe ended early, as it was told to. */
  stoppedAt: number | null;
  error: string | null;
  failedStep: number | null;
  steps: StepResult[];
  rows: { table: string; row: Record<string, string> }[];
  vars: Record<string, string>;
  screenshots: string[];
  url: string;
}

const num = (v: unknown, min: number, max: number, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : dflt);
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).split("\n")[0].replace(/^locator\.\w+: /, "").slice(0, 400);

async function sleep(ms: number, job: Job) {
  const end = Date.now() + ms;
  while (Date.now() < end && !job.cancelled) await new Promise((r) => setTimeout(r, Math.min(200, end - Date.now())));
}

/** Reads one thing off an element: its text, inner HTML, form value or an attribute. */
async function readOf(loc: Locator, attr: string, timeout: number): Promise<string> {
  const a = attr || "text";
  let v: string | null;
  if (a === "text") v = await loc.innerText({ timeout });
  else if (a === "html") v = await loc.innerHTML({ timeout });
  else if (a === "value") v = await loc.inputValue({ timeout });
  else if (a === "href" || a === "src") v = await loc.evaluate((el, n) => ((el as unknown as Record<string, unknown>)[n] as string) ?? el.getAttribute(n), a, { timeout });
  else v = await loc.getAttribute(a, { timeout });
  return (v ?? "").trim().slice(0, 10_000);
}

interface Field {
  name: string;
  selector?: string;
  attr?: string;
}

function fieldsOf(v: unknown): Field[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((f) => f && typeof f === "object" && typeof (f as Field).name === "string" && (f as Field).name.trim())
    .map((f) => ({ name: (f as Field).name.trim(), selector: typeof (f as Field).selector === "string" ? (f as Field).selector : "", attr: typeof (f as Field).attr === "string" ? (f as Field).attr : "text" }))
    .slice(0, 50);
}

function fileSlug(s: string) {
  return (
    s
      .normalize("NFD")
      .replace(/\p{M}+/gu, "")
      .replace(/đ/g, "d")
      .replace(/Đ/g, "D")
      .replace(/[^\w.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "shot"
  );
}

export interface RunParams {
  id?: unknown;
  jobId?: unknown;
  steps?: unknown;
  vars?: unknown;
  totp?: unknown;
  /** Where screenshots go; none taken when missing. */
  shotsDir?: unknown;
  /** "new": a tab of its own, closed at the end; "current": the tab in front. */
  tab?: unknown;
  /** Keep the tabs the recipe opened when it ends. */
  keepTabs?: unknown;
  /** A pause between steps, picked between the two (ms), like a person. */
  stepDelayMin?: unknown;
  stepDelayMax?: unknown;
  /** Default per step (ms). */
  timeoutMs?: unknown;
}

export async function run(p: RunParams): Promise<RunResult> {
  const s = launch.liveSession(p.id);
  if (!s) throw new RpcError("the profile is not running", "not_running");
  const id = String(p.id);
  if (recordings.has(id)) throw new RpcError("the profile is recording", "busy");
  const steps = checkSteps(p.steps);
  const jobId = typeof p.jobId === "string" && p.jobId ? p.jobId : `${id}:${Date.now()}`;
  if (jobs.has(jobId)) throw new RpcError("this job is already running", "busy");
  const vars: Record<string, string> = {};
  if (p.vars && typeof p.vars === "object")
    for (const [k, v] of Object.entries(p.vars as Record<string, unknown>)) if (v != null) vars[k] = typeof v === "string" ? v : JSON.stringify(v);
  const totp = Array.isArray(p.totp) ? (p.totp as TotpWindow[]) : [];
  const shotsDir = typeof p.shotsDir === "string" && p.shotsDir ? p.shotsDir : "";
  const delayMin = num(p.stepDelayMin, 0, 60_000, 300);
  const delayMax = Math.max(delayMin, num(p.stepDelayMax, 0, 120_000, 900));
  const stepTimeout = num(p.timeoutMs, 1000, 600_000, 30_000);

  const job: Job = { cancelled: false, page: null, opened: [] };
  jobs.set(jobId, job);
  const result: RunResult = { ok: false, cancelled: false, stoppedAt: null, error: null, failedStep: null, steps: [], rows: [], vars, screenshots: [], url: "" };
  const context = s.context;
  // The run's own tabs: the first, then each that opens while it runs.
  const tabs: Page[] = [];
  const onPage = (pg: Page) => tabs.push(pg);
  let acceptDialogs = false;
  let promptText: string | undefined;
  const onDialog = (d: import("playwright-core").Dialog) => void (acceptDialogs ? d.accept(promptText) : d.dismiss()).catch(() => undefined);
  const watched = new Set<Page>();
  const watch = (pg: Page) => {
    if (watched.has(pg)) return;
    watched.add(pg);
    pg.on("dialog", onDialog);
  };

  try {
    let page: Page;
    if (p.tab === "current") {
      const open = context.pages().filter((x) => !x.isClosed());
      page = open[open.length - 1] ?? (await context.newPage());
    } else {
      page = await context.newPage();
      job.opened.push(page);
    }
    tabs.push(page);
    context.on("page", onPage);
    job.page = page;
    watch(page);
    const ctx: TemplateContext = { vars, totp, page };
    const at = (sel: unknown) => {
      const selector = typeof sel === "string" ? sel.trim() : "";
      if (!selector) throw new RpcError("the step has no element", "bad_request");
      return page.locator(selector).first();
    };

    for (let i = 0; i < steps.length; i++) {
      if (job.cancelled) break;
      const step = steps[i];
      const started = Date.now();
      if (step.disabled) {
        result.steps.push({ index: i, action: step.action, ok: true, skipped: true, ms: 0 });
        continue;
      }
      notify({ type: "recipe-progress", id, jobId, index: i, total: steps.length, action: step.action, label: step.label ?? "" });
      const timeout = num(step.timeoutMs, 500, 600_000, stepTimeout);
      ctx.page = page;
      try {
        const T = (x: unknown) => render(x, ctx);
        switch (step.action) {
          case "navigate":
            await page.goto(launch.safeUrl(await T(step.url)), { waitUntil: "domcontentloaded", timeout: Math.max(timeout, 60_000) });
            break;
          case "click":
            await at(await T(step.selector)).click({
              timeout,
              button: step.button === "right" || step.button === "middle" ? step.button : "left",
              clickCount: num(step.clickCount, 1, 3, 1),
              modifiers: Array.isArray(step.modifiers) ? (step.modifiers as ("Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift")[]) : undefined,
            });
            break;
          case "fill":
            await at(await T(step.selector)).fill(await T(step.value), { timeout });
            break;
          case "type": {
            // Key by key with a person's uneven rhythm.
            const loc = at(await T(step.selector));
            const text = await T(step.value);
            await loc.click({ timeout });
            if (step.clear !== false) await loc.fill("", { timeout }).catch(() => undefined);
            const base = num(step.delayMs, 0, 2000, 90);
            for (const ch of text) {
              if (job.cancelled) break;
              await page.keyboard.type(ch);
              await sleep(base * (0.5 + Math.random()), job);
            }
            break;
          }
          case "press": {
            const key = await T(step.key);
            if (!key) throw new RpcError("the step has no key", "bad_request");
            if (typeof step.selector === "string" && step.selector.trim()) await at(await T(step.selector)).press(key, { timeout });
            else await page.keyboard.press(key);
            break;
          }
          case "check":
            await at(await T(step.selector)).check({ timeout });
            break;
          case "uncheck":
            await at(await T(step.selector)).uncheck({ timeout });
            break;
          case "select": {
            const values = Array.isArray(step.values) ? await Promise.all(step.values.map(T)) : [await T(step.value)];
            await at(await T(step.selector)).selectOption(values, { timeout });
            break;
          }
          case "hover":
            await at(await T(step.selector)).hover({ timeout });
            break;
          case "upload": {
            const files = await Promise.all((Array.isArray(step.files) ? step.files : []).map(T));
            for (const f of files) if (!fs.existsSync(f)) throw new RpcError(`no such file: ${f}`, "not_found");
            await at(await T(step.selector)).setInputFiles(files, { timeout });
            break;
          }
          case "scroll":
            if (typeof step.selector === "string" && step.selector.trim()) await at(await T(step.selector)).scrollIntoViewIfNeeded({ timeout });
            else {
              const dy = num(step.dy, -100_000, 100_000, 600);
              // In a few wheel turns, as a hand would.
              const turns = Math.max(1, Math.min(10, Math.round(Math.abs(dy) / 300)));
              for (let k = 0; k < turns && !job.cancelled; k++) {
                await page.mouse.wheel(0, dy / turns);
                await sleep(80 + Math.random() * 120, job);
              }
            }
            break;
          case "wait": {
            const ms = num(step.ms, 0, 3_600_000, 1000);
            const max = Math.max(ms, num(step.maxMs, 0, 3_600_000, ms));
            await sleep(ms + Math.random() * (max - ms), job);
            break;
          }
          case "waitFor": {
            const state = ["visible", "hidden", "attached", "detached"].includes(step.state as string) ? (step.state as "visible") : "visible";
            await at(await T(step.selector)).waitFor({ state, timeout });
            break;
          }
          case "waitForUrl": {
            const want = await T(step.url);
            await page.waitForURL((u) => u.href.includes(want), { timeout, waitUntil: "domcontentloaded" });
            break;
          }
          case "assertVisible":
            if (!(await at(await T(step.selector)).isVisible().catch(() => false))) {
              await at(await T(step.selector)).waitFor({ state: "visible", timeout });
            }
            break;
          case "assertText": {
            const want = await T(step.text);
            const loc = at(await T(step.selector));
            const deadline = Date.now() + timeout;
            let got = "";
            for (;;) {
              got = (await loc.innerText({ timeout: Math.max(500, deadline - Date.now()) })).trim();
              const hit = step.exact ? got === want.trim() : got.includes(want);
              if (hit) break;
              if (Date.now() > deadline || job.cancelled) throw new RpcError(`expected "${want}", found "${got.slice(0, 200)}"`, "assert_failed");
              await sleep(250, job);
            }
            break;
          }
          case "assertValue": {
            const want = await T(step.value);
            const got = await at(await T(step.selector)).inputValue({ timeout });
            if (got !== want) throw new RpcError(`expected the value "${want}", found "${got.slice(0, 200)}"`, "assert_failed");
            break;
          }
          case "assertChecked": {
            const got = await at(await T(step.selector)).isChecked({ timeout });
            if (got !== (step.checked !== false)) throw new RpcError(got ? "the box is checked" : "the box is not checked", "assert_failed");
            break;
          }
          case "assertUrl": {
            const want = await T(step.url);
            if (!page.url().includes(want)) throw new RpcError(`the page is ${page.url()}, not one with "${want}"`, "assert_failed");
            break;
          }
          case "extract": {
            const fields = fieldsOf(step.fields);
            if (!fields.length) throw new RpcError("the step has no fields to read", "bad_request");
            const table = typeof step.table === "string" ? step.table : "";
            const sel = typeof step.selector === "string" ? (await T(step.selector)).trim() : "";
            const roots = sel ? page.locator(sel) : null;
            const limit = num(step.limit, 1, 10_000, 500);
            if (roots && step.multiple) {
              await roots.first().waitFor({ state: "attached", timeout }).catch(() => undefined);
              const n = Math.min(limit, await roots.count());
              for (let k = 0; k < n; k++) {
                const root = roots.nth(k);
                const row: Record<string, string> = {};
                for (const f of fields) row[f.name] = await readOf(f.selector ? root.locator(f.selector).first() : root, f.attr ?? "text", 2000).catch(() => "");
                result.rows.push({ table, row });
              }
            } else {
              const base = roots ? roots.first() : page.locator("html");
              const row: Record<string, string> = {};
              for (const f of fields) {
                const loc = f.selector ? (roots ? base.locator(f.selector).first() : page.locator(f.selector).first()) : base;
                row[f.name] = await readOf(loc, f.attr ?? "text", timeout);
              }
              result.rows.push({ table, row });
              // A single row's values are also variables for the steps after.
              Object.assign(vars, row);
            }
            break;
          }
          case "setVar": {
            const name = typeof step.name === "string" ? step.name.trim() : "";
            if (!name) throw new RpcError("the step has no variable name", "bad_request");
            vars[name] = typeof step.selector === "string" && step.selector.trim() ? await readOf(at(await T(step.selector)), String(step.attr ?? "text"), timeout) : await T(step.value);
            break;
          }
          case "screenshot": {
            if (!shotsDir) break;
            fs.mkdirSync(shotsDir, { recursive: true });
            const file = path.join(shotsDir, `${String(i + 1).padStart(3, "0")}-${fileSlug(await T(step.name ?? "shot"))}.png`);
            if (typeof step.selector === "string" && step.selector.trim()) await at(await T(step.selector)).screenshot({ path: file, timeout });
            else await page.screenshot({ path: file, fullPage: step.fullPage === true, timeout });
            result.screenshots.push(file);
            break;
          }
          case "evaluate": {
            const script = String(step.script ?? "");
            const body = /\breturn\b|;|\n/.test(script) ? script : `return (${script});`;
            const out = await page.evaluate(`(async () => { ${body} })()`);
            if (typeof step.name === "string" && step.name.trim()) vars[step.name.trim()] = typeof out === "string" ? out : JSON.stringify(out ?? null);
            break;
          }
          case "newTab": {
            page = await context.newPage();
            job.opened.push(page);
            job.page = page;
            watch(page);
            const url = await T(step.url);
            if (url) await page.goto(launch.safeUrl(url), { waitUntil: "domcontentloaded", timeout: Math.max(timeout, 60_000) });
            break;
          }
          case "switchTab": {
            const deadline = Date.now() + timeout;
            const want = typeof step.urlContains === "string" ? await T(step.urlContains) : "";
            const index = num(step.index, 0, 100, 0);
            let found: Page | undefined;
            while (!found) {
              found = want ? tabs.find((x) => !x.isClosed() && x.url().includes(want)) : tabs[index];
              if (found?.isClosed()) found = undefined;
              if (found) break;
              if (Date.now() > deadline || job.cancelled) throw new RpcError(want ? `no tab with "${want}"` : `there is no tab ${index + 1}`, "not_found");
              await sleep(200, job);
            }
            page = found;
            job.page = page;
            watch(page);
            await page.bringToFront().catch(() => undefined);
            await page.waitForLoadState("domcontentloaded", { timeout }).catch(() => undefined);
            break;
          }
          case "closeTab": {
            await page.close().catch(() => undefined);
            const rest = tabs.filter((x) => !x.isClosed());
            page = rest[rest.length - 1] ?? (await context.newPage());
            job.page = page;
            break;
          }
          case "goBack":
            await page.goBack({ timeout, waitUntil: "domcontentloaded" });
            break;
          case "goForward":
            await page.goForward({ timeout, waitUntil: "domcontentloaded" });
            break;
          case "reload":
            await page.reload({ timeout, waitUntil: "domcontentloaded" });
            break;
          case "dialog":
            acceptDialogs = step.accept !== false;
            promptText = typeof step.text === "string" ? await T(step.text) : undefined;
            break;
          case "stopIf": {
            const sel = typeof step.selector === "string" ? (await T(step.selector)).trim() : "";
            const want = typeof step.urlContains === "string" ? await T(step.urlContains) : "";
            const hit = (sel ? await page.locator(sel).first().isVisible().catch(() => false) : true) && (want ? page.url().includes(want) : true) && Boolean(sel || want);
            if (hit) result.stoppedAt = i;
            break;
          }
        }
        result.steps.push({ index: i, action: step.action, ok: true, ms: Date.now() - started });
      } catch (e) {
        if (job.cancelled) break;
        const message = short(e);
        result.steps.push({ index: i, action: step.action, ok: false, ms: Date.now() - started, error: message });
        if (!step.optional) {
          result.error = message;
          result.failedStep = i;
          // A picture of where it went wrong, when there is somewhere to put it.
          if (shotsDir && !page.isClosed()) {
            fs.mkdirSync(shotsDir, { recursive: true });
            const file = path.join(shotsDir, `${String(i + 1).padStart(3, "0")}-error.png`);
            if (await page.screenshot({ path: file, timeout: 5000 }).then(() => true, () => false)) result.screenshots.push(file);
          }
          break;
        }
      }
      if (result.stoppedAt !== null) break;
      if (i < steps.length - 1 && delayMax > 0) await sleep(delayMin + Math.random() * (delayMax - delayMin), job);
    }
    result.url = page.isClosed() ? "" : page.url();
    result.cancelled = job.cancelled;
    result.ok = !result.error && !job.cancelled;
  } finally {
    context.off("page", onPage);
    for (const pg of watched) pg.off("dialog", onDialog);
    if (p.keepTabs !== true) for (const pg of job.opened) await pg.close().catch(() => undefined);
    jobs.delete(jobId);
  }
  return result;
}

export function cancel(p: { jobId?: unknown }) {
  const job = typeof p.jobId === "string" ? jobs.get(p.jobId) : undefined;
  if (!job) return { cancelled: false };
  job.cancelled = true;
  return { cancelled: true };
}

/** How many elements a selector finds in the profile's front tab, and the first one's text. */
export async function probe(p: { id?: unknown; selector?: unknown; highlight?: unknown }) {
  const s = launch.liveSession(p.id);
  if (!s) throw new RpcError("the profile is not running", "not_running");
  const selector = typeof p.selector === "string" ? p.selector.trim() : "";
  if (!selector) throw new RpcError("give an element to look for", "bad_request");
  const pages = s.context.pages().filter((x) => !x.isClosed());
  const page = pages[pages.length - 1];
  if (!page) return { count: 0, text: "", url: "" };
  try {
    const loc = page.locator(selector);
    const count = await loc.count();
    const text = count ? (await loc.first().innerText({ timeout: 2000 }).catch(() => "")).trim().slice(0, 300) : "";
    if (count && p.highlight !== false) await loc.first().highlight().catch(() => undefined);
    return { count, text, url: page.url() };
  } catch (e) {
    throw new RpcError(`the element description is not valid: ${short(e)}`, "bad_request");
  }
}
