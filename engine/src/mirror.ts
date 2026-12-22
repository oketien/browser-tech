/**
 * Doing the same in many profiles at once (47): what the person does in the
 * main profile is done again in the others.
 *
 * The main profile is watched by Playwright's recorder, as recipes are; it
 * names what was clicked or typed into by role, label and text, so the other
 * profiles find the same element even with another window size or layout.
 * Each follower has its own queue: a slow profile does not hold the rest
 * back, and typing still going on in a box replaces what was not typed yet.
 * Scrolling is followed as a share of the page, read from the main profile a
 * few times a second.
 */
import type { BrowserContext, Page } from "playwright-core";
import { RpcError } from "./errors.js";
import * as launch from "./launch.js";
import { fromRecorder, recorderBusy, type Step } from "./recipes.js";
import { log, notify } from "./rpc.js";
import { visiblePage } from "./screen.js";

interface RecorderContext {
  _enableRecorder(params: Record<string, unknown>, sink?: Record<string, unknown>): Promise<void>;
  _disableRecorder(): Promise<void>;
}

interface Follower {
  id: string;
  context: BrowserContext;
  /** The follower's tab for each of the main profile's tabs, by place. */
  pages: (Page | null)[];
  queue: Task[];
  busy: boolean;
  done: number;
  missed: number;
  lastError: string;
}

interface Task {
  tab: number;
  step: Step;
}

interface Mirror {
  leader: string;
  context: BrowserContext;
  pages: Page[];
  current: number;
  followers: Map<string, Follower>;
  scroll: boolean;
  delay: [number, number];
  timer: NodeJS.Timeout | null;
  lastScroll: string;
  stopped: boolean;
  /** Undoes the hiding of the recorder's marks in the main profile. */
  unhide: () => void;
  /** Stops watching the main profile's tabs close. */
  unwatch: () => void;
}

let mirror: Mirror | null = null;

/** The recorder draws a toolbar and outlines in the page it watches. They are
 *  for recording recipes; while mirroring they would only be in the way (and
 *  their buttons change what is recorded), so the main profile does not show
 *  them. */
const HIDE_ID = "__camou_mirror";
const hideMarks = (page: Page) =>
  page
    .evaluate((id) => {
      if (document.getElementById(id)) return;
      const s = document.createElement("style");
      s.id = id;
      s.textContent = "x-pw-glass{display:none!important}";
      (document.head ?? document.documentElement).appendChild(s);
    }, HIDE_ID)
    .catch(() => undefined);

function hideRecorderMarks(context: BrowserContext): () => void {
  const watched = new Set<Page>();
  const onLoad = (page: Page) => () => void hideMarks(page);
  const handlers = new Map<Page, () => void>();
  const watch = (page: Page) => {
    if (watched.has(page)) return;
    watched.add(page);
    const h = onLoad(page);
    handlers.set(page, h);
    page.on("domcontentloaded", h);
    void hideMarks(page);
  };
  context.pages().forEach(watch);
  context.on("page", watch);
  return () => {
    context.off("page", watch);
    for (const [page, h] of handlers) {
      page.off("domcontentloaded", h);
      void page.evaluate((id) => document.getElementById(id)?.remove(), HIDE_ID).catch(() => undefined);
    }
  };
}

/** The profile the recorder watches for a mirror, if any. */
export function leading(id: string): boolean {
  return mirror?.leader === id;
}

function event(op: string, extra: Record<string, unknown> = {}) {
  notify({ type: "mirror", op, ...extra });
}

function status() {
  if (!mirror) return { on: false };
  return {
    on: true,
    leader: mirror.leader,
    scroll: mirror.scroll,
    delay: mirror.delay,
    followers: [...mirror.followers.values()].map((f) => ({ id: f.id, done: f.done, missed: f.missed, waiting: f.queue.length, lastError: f.lastError })),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function tabOf(m: Mirror, page: Page): number {
  let i = m.pages.indexOf(page);
  if (i < 0) {
    m.pages.push(page);
    i = m.pages.length - 1;
  }
  return i;
}

/** The follower's tab for a tab the main profile just opened. */
async function newFollowerPage(f: Follower, tab: number): Promise<Page> {
  const have = f.pages[tab];
  if (have && !have.isClosed()) return have;
  const page = await f.context.newPage();
  f.pages[tab] = page;
  return page;
}

/** A follower without the main profile's tab gets one, at the same address. */
async function followerTab(m: Mirror, f: Follower, tab: number): Promise<Page | null> {
  const have = f.pages[tab];
  if (have && !have.isClosed()) return have;
  const lead = m.pages[tab];
  if (!lead || lead.isClosed()) return null;
  const page = await f.context.newPage();
  f.pages[tab] = page;
  const url = lead.url();
  if (/^https?:/i.test(url)) await page.goto(launch.safeUrl(url), { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
  return page;
}

function enqueue(m: Mirror, task: Task) {
  for (const f of m.followers.values()) {
    const last = f.queue[f.queue.length - 1];
    // Typing goes on in the same box: only the newest text matters.
    if (last && task.step.action === "fill" && last.step.action === "fill" && last.step.selector === task.step.selector && last.tab === task.tab) {
      f.queue[f.queue.length - 1] = task;
    } else {
      f.queue.push(task);
    }
    void drain(m, f);
  }
}

async function drain(m: Mirror, f: Follower) {
  if (f.busy) return;
  f.busy = true;
  try {
    while (f.queue.length && !m.stopped && m.followers.has(f.id)) {
      const task = f.queue.shift() as Task;
      const [lo, hi] = m.delay;
      if (hi > 0) await sleep(lo + Math.random() * (hi - lo));
      try {
        await play(m, f, task);
        f.done++;
      } catch (e) {
        f.missed++;
        f.lastError = e instanceof Error ? e.message.split("\n")[0].slice(0, 200) : String(e);
        event("missed", { follower: f.id, action: task.step.action, message: f.lastError });
      }
    }
  } finally {
    f.busy = false;
  }
}

const TIMEOUT = 8000;

async function play(m: Mirror, f: Follower, { tab, step }: Task) {
  if (step.action === "closeTab") {
    // A tab the follower never opened is not opened just to be closed.
    const have = f.pages[tab];
    f.pages[tab] = null;
    if (have && !have.isClosed()) await have.close();
    return;
  }
  const create = step.action === "newTab";
  const page = create ? await newFollowerPage(f, tab) : await followerTab(m, f, tab);
  if (!page) throw new Error("the follower has no such tab");
  const sel = typeof step.selector === "string" ? step.selector : "";
  const loc = () => page.locator(sel).first();
  switch (step.action) {
    case "newTab":
    case "navigate":
      if (typeof step.url === "string" && step.url) await page.goto(launch.safeUrl(step.url), { waitUntil: "commit", timeout: 30_000 });
      break;
    case "switchTab":
      // Not brought forward: each follower's window would jump over the
      // one being worked in. The actions go to the right tab all the same.
      break;
    case "click":
      await loc().click({
        timeout: TIMEOUT,
        button: step.button === "right" || step.button === "middle" ? step.button : "left",
        clickCount: typeof step.clickCount === "number" ? step.clickCount : 1,
        modifiers: Array.isArray(step.modifiers) ? (step.modifiers as ("Alt" | "ControlOrMeta" | "Shift")[]) : undefined,
      });
      break;
    case "fill":
      await loc().fill(String(step.value ?? ""), { timeout: TIMEOUT });
      break;
    case "press":
      await loc().press(String(step.key ?? ""), { timeout: TIMEOUT });
      break;
    case "check":
      await loc().check({ timeout: TIMEOUT });
      break;
    case "uncheck":
      await loc().uncheck({ timeout: TIMEOUT });
      break;
    case "select":
      await loc().selectOption(Array.isArray(step.values) ? (step.values as string[]) : [], { timeout: TIMEOUT });
      break;
    case "scroll": {
      const fx = Number(step.fx) || 0;
      const fy = Number(step.fy) || 0;
      await page.evaluate(
        ([x, y]) => window.scrollTo((document.documentElement.scrollWidth - window.innerWidth) * x, (document.documentElement.scrollHeight - window.innerHeight) * y),
        [fx, fy] as [number, number],
      );
      break;
    }
    default:
      break;
  }
}

function onAction(m: Mirror, page: Page, action: Record<string, unknown>, update: boolean) {
  if (m.stopped) return;
  const step = fromRecorder(action);
  if (!step || step.action.startsWith("assert") || step.action === "hover" || step.action === "upload") return;
  // Closed tabs are watched directly (watchClosedTabs): the recorder loses
  // them, and one it did pass on would close a second tab.
  if (step.action === "closeTab") return;
  // A click updated in place is the same click counted again (a double
  // click) or a click becoming typing: the followers already clicked.
  if (update && step.action === "click") return;
  const tab = tabOf(m, page);
  if (tab !== m.current && step.action !== "newTab") enqueue(m, { tab, step: { action: "switchTab" } });
  m.current = tab;
  enqueue(m, { tab, step });
  event("step", { action: step.action, tab });
}

/** How long a closed tab waits before the followers close theirs: when the
 *  whole main profile is closing, its tabs close one by one before the
 *  profile itself does, and the followers keep theirs. */
const CLOSE_SETTLE_MS = 1000;

/** A tab closed in the main profile closes in the followers. The recorder
 *  would say so, but Playwright drops its "closePage": it looks the page up
 *  among the context's pages, which no longer hold it once it closed. */
function watchClosedTabs(m: Mirror): () => void {
  const handlers = new Map<Page, () => void>();
  const watch = (page: Page) => {
    if (handlers.has(page)) return;
    const onClose = () => {
      setTimeout(() => {
        // The profile itself is closing (or closed its last tab).
        if (m.stopped || !launch.liveSession(m.leader) || !m.context.pages().some((p) => !p.isClosed())) return;
        const tab = m.pages.indexOf(page);
        // A tab never acted in has no follower tab.
        if (tab < 0) return;
        enqueue(m, { tab, step: { action: "closeTab" } });
        event("step", { action: "closeTab", tab });
        if (tab === m.current) {
          void visiblePage(m.context).then((shown) => {
            if (shown && !m.stopped) m.current = tabOf(m, shown);
          });
        }
      }, CLOSE_SETTLE_MS);
    };
    handlers.set(page, onClose);
    page.once("close", onClose);
  };
  m.context.pages().forEach(watch);
  m.context.on("page", watch);
  return () => {
    m.context.off("page", watch);
    for (const [page, h] of handlers) page.off("close", h);
  };
}

/** Reads the main profile's scroll a few times a second and passes changes on. */
async function followScroll(m: Mirror) {
  if (m.stopped || !m.scroll) return;
  const page = m.pages[m.current];
  if (page && !page.isClosed()) {
    const at = await Promise.race([
      page
        .evaluate(() => {
          const d = document.documentElement;
          const w = d.scrollWidth - window.innerWidth;
          const h = d.scrollHeight - window.innerHeight;
          return [w > 0 ? window.scrollX / w : 0, h > 0 ? window.scrollY / h : 0] as [number, number];
        })
        .catch(() => null),
      sleep(600).then(() => null),
    ]);
    if (at) {
      const key = `${at[0].toFixed(3)},${at[1].toFixed(3)}`;
      if (key !== m.lastScroll) {
        const first = m.lastScroll === "";
        m.lastScroll = key;
        if (!first) {
          // Only the newest place counts: drop a scroll still waiting.
          for (const f of m.followers.values()) f.queue = f.queue.filter((t) => t.step.action !== "scroll");
          enqueue(m, { tab: m.current, step: { action: "scroll", fx: at[0], fy: at[1] } });
        }
      }
    }
  }
  if (!m.stopped) m.timer = setTimeout(() => void followScroll(m), 400);
}

async function end(m: Mirror, reason: string) {
  if (m.stopped) return;
  m.stopped = true;
  if (m.timer) clearTimeout(m.timer);
  if (mirror === m) mirror = null;
  await (m.context as unknown as RecorderContext)._disableRecorder().catch(() => undefined);
  m.unhide();
  m.unwatch();
  event("ended", { reason, leader: m.leader });
}

export async function start(p: { leader?: unknown; followers?: unknown; scroll?: unknown; delayMs?: unknown }) {
  if (mirror) throw new RpcError("profiles are already being mirrored; stop that first", "busy");
  const leaderId = typeof p.leader === "string" ? p.leader : "";
  const lead = launch.liveSession(leaderId);
  if (!lead) throw new RpcError("the main profile is not running", "not_running");
  if (recorderBusy(leaderId)) throw new RpcError("the main profile is recording a recipe", "busy");
  const ids = (Array.isArray(p.followers) ? p.followers : []).filter((x): x is string => typeof x === "string" && x !== leaderId);
  if (!ids.length) throw new RpcError("choose at least one other running profile", "bad_request");
  if (ids.length > 100) throw new RpcError("at most 100 profiles follow one", "bad_request");
  const followers = new Map<string, Follower>();
  for (const id of ids) {
    const s = launch.liveSession(id);
    if (!s) throw new RpcError("a chosen profile is not running", "not_running");
    followers.set(id, { id, context: s.context, pages: [], queue: [], busy: false, done: 0, missed: 0, lastError: "" });
  }
  const d = Array.isArray(p.delayMs) ? p.delayMs.map(Number) : [0, 0];
  const lo = Math.max(0, Math.min(10_000, d[0] || 0));
  const delay: [number, number] = [lo, Math.max(lo, Math.min(10_000, d[1] || 0))];
  const open = lead.context.pages().filter((pg) => !pg.isClosed());
  const pages = open.length ? open : [await lead.context.newPage()];
  const shown = await visiblePage(lead.context);
  const current = Math.max(0, shown ? pages.indexOf(shown) : 0);
  const m: Mirror = { leader: leaderId, context: lead.context, pages, current, followers, scroll: p.scroll !== false, delay, timer: null, lastScroll: "", stopped: false, unhide: () => undefined, unwatch: () => undefined };
  // Each tab of the main profile stands for the follower's tab at the same
  // address, else the one in the same place; a missing one opens when needed.
  for (const f of followers.values()) {
    const theirs = f.context.pages().filter((pg) => !pg.isClosed());
    const free = new Set(theirs);
    f.pages = pages.map((pg) => {
      const same = theirs.find((t) => free.has(t) && t.url() === pg.url());
      if (same) free.delete(same);
      return same ?? null;
    });
    f.pages = f.pages.map((have, i) => {
      if (have) return have;
      const there = theirs[i];
      if (there && free.has(there)) {
        free.delete(there);
        return there;
      }
      return null;
    });
    f.context.once("close", () => {
      if (!m.followers.delete(f.id)) return;
      event("left", { follower: f.id });
      if (!m.followers.size) void end(m, "followers_closed");
    });
  }
  const sink = {
    actionAdded: (page: Page, data: { action: Record<string, unknown> }) => onAction(m, page, data.action, false),
    actionUpdated: (page: Page, data: { action: Record<string, unknown> }) => onAction(m, page, data.action, true),
  };
  mirror = m;
  m.unhide = hideRecorderMarks(lead.context);
  try {
    await (lead.context as unknown as RecorderContext)._enableRecorder({ mode: "recording", recorderMode: "api", language: "javascript" }, sink);
  } catch (e) {
    mirror = null;
    m.unhide();
    throw new RpcError(`could not watch the main profile: ${e instanceof Error ? e.message.split("\n")[0] : e}`, "record_failed");
  }
  lead.context.once("close", () => void end(m, "leader_closed"));
  m.unwatch = watchClosedTabs(m);
  m.timer = setTimeout(() => void followScroll(m), 400);
  log("info", `mirroring one profile to ${followers.size}`);
  event("started", status());
  return status();
}

export async function stop() {
  if (!mirror) return { stopped: false };
  await end(mirror, "stopped");
  return { stopped: true };
}

export function state() {
  return status();
}

/** Drops a follower (the app closed it, or the person took it out). */
export function remove(p: { id?: unknown }) {
  const m = mirror;
  if (!m || !m.followers.delete(String(p.id))) return { removed: false };
  event("left", { follower: String(p.id) });
  if (!m.followers.size) void end(m, "followers_closed");
  return { removed: true };
}
