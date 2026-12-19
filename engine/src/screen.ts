/**
 * The live picture of a running profile (48), for the app's viewer and for a
 * shared session (88), and the input sent back from them.
 *
 * One source per profile follows the tab the person sees: the visible tab of
 * the focused window, or the one a viewer picked. Camouwolf sends frames only
 * when the page changes (DevTools screencast); Camoucat's driver has no
 * screencast, so its tab is captured a few times a second and a frame equal
 * to the last one is not sent again.
 */
import { createHash, randomUUID } from "node:crypto";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { RpcError } from "./errors.js";
import * as launch from "./launch.js";
import { log, notify } from "./rpc.js";

export interface FrameMeta {
  /** The page's size in CSS pixels: input coordinates are fractions of it. */
  w: number;
  h: number;
  url: string;
  title: string;
  /** The tab shown, and every tab of the profile. */
  tab: number;
  tabs: { title: string; url: string }[];
  at: number;
}

export interface Frame {
  jpeg: Buffer;
  meta: FrameMeta;
}

export type Sink = (f: Frame) => void;

/** What a viewer sends: mouse positions are fractions (0–1) of the picture. */
export type Input =
  | { t: "move"; x: number; y: number }
  | { t: "down" | "up"; x: number; y: number; button?: string; count?: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number }
  | { t: "text"; text: string }
  | { t: "key"; key: string }
  | { t: "tab"; index: number }
  | { t: "nav"; action: "back" | "forward" | "reload" | "goto" | "newTab" | "closeTab"; url?: string };

const QUALITY = 60;
const MAX_W = 1600;
const MAX_H = 1200;
/** Most frames a second sent on; the last one is never dropped. */
const MAX_FPS = 12;
/** Camoucat: a capture at most this often. */
const POLL_MS = 300;
const FOLLOW_MS = 1500;

class Source {
  readonly sinks = new Map<string, Sink>();
  page: Page | null = null;
  last: Frame | null = null;
  private cdp: CDPSession | null = null;
  private poll: NodeJS.Timeout | null = null;
  private follow: NodeJS.Timeout | null = null;
  private stopped = false;
  private lastHash = "";
  private size = { w: 0, h: 0 };
  private tabs: { title: string; url: string }[] = [];
  private sentAt = 0;
  private pending: Frame | null = null;
  private flush: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** A viewer picked this tab: follow the person again only when it is hidden. */
  private picked = false;
  private onPage = (p: Page) => {
    if (!this.picked) void this.show(p);
  };

  constructor(
    readonly id: string,
    readonly engine: launch.EngineId,
    readonly context: BrowserContext,
  ) {}

  async start() {
    this.context.on("page", this.onPage);
    this.context.once("close", () => stopSource(this.id));
    const first = await visiblePage(this.context);
    if (first) await this.show(first);
    this.follow = setInterval(() => void this.checkFocus(), FOLLOW_MS);
  }

  stop() {
    this.stopped = true;
    this.context.off("page", this.onPage);
    if (this.follow) clearInterval(this.follow);
    if (this.flush) clearTimeout(this.flush);
    void this.detachPage();
  }

  /** Every viewer gets the picture now, not at the next change. */
  repeat() {
    if (this.last) for (const s of this.sinks.values()) s(this.last);
  }

  private async detachPage() {
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
    const cdp = this.cdp;
    this.cdp = null;
    if (cdp) {
      await cdp.send("Page.stopScreencast").catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
  }

  /** Shows this tab from now on. */
  async show(page: Page) {
    if (this.stopped || page.isClosed()) return;
    if (page === this.page && (this.cdp || this.poll)) return;
    await this.detachPage();
    this.page = page;
    this.lastHash = "";
    page.once("close", () => {
      if (this.page !== page || this.stopped) return;
      this.picked = false;
      void visiblePage(this.context).then((p) => (p ? this.show(p) : this.detachPage()));
    });
    await this.measure();
    if (this.engine === "camouwolf") await this.screencast(page);
    else this.capture(page);
  }

  private async measure() {
    const page = this.page;
    if (!page) return;
    const size = await withTimeout(page.evaluate(() => [window.innerWidth, window.innerHeight] as [number, number]), 1500).catch(() => null);
    if (size && size[0] > 0 && size[1] > 0) this.size = { w: size[0], h: size[1] };
    const pages = this.context.pages().filter((p) => !p.isClosed());
    this.tabs = await Promise.all(pages.map(async (p) => ({ url: p.url(), title: await withTimeout(p.title(), 800).catch(() => "") })));
  }

  private meta(w?: number, h?: number): FrameMeta {
    const pages = this.context.pages().filter((p) => !p.isClosed());
    const page = this.page;
    const tab = page ? pages.indexOf(page) : -1;
    return {
      w: Math.round(w || this.size.w || 1280),
      h: Math.round(h || this.size.h || 800),
      url: page?.url() ?? "",
      title: this.tabs[tab]?.title ?? "",
      tab,
      tabs: this.tabs,
      at: Date.now(),
    };
  }

  private async screencast(page: Page) {
    const cdp = await this.context.newCDPSession(page).catch(() => null);
    if (!cdp) return this.capture(page);
    this.cdp = cdp;
    cdp.on("Page.screencastFrame", (f: { data: string; sessionId: number; metadata: { deviceWidth?: number; deviceHeight?: number } }) => {
      void cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => undefined);
      if (this.cdp !== cdp) return;
      if (f.metadata.deviceWidth && f.metadata.deviceHeight) this.size = { w: f.metadata.deviceWidth, h: f.metadata.deviceHeight };
      this.emit({ jpeg: Buffer.from(f.data, "base64"), meta: this.meta(f.metadata.deviceWidth, f.metadata.deviceHeight) });
    });
    try {
      await cdp.send("Page.startScreencast", { format: "jpeg", quality: QUALITY, maxWidth: MAX_W, maxHeight: MAX_H, everyNthFrame: 1 });
    } catch (e) {
      log("warn", `screencast did not start, capturing instead: ${e instanceof Error ? e.message : e}`);
      this.cdp = null;
      await cdp.detach().catch(() => undefined);
      this.capture(page);
    }
  }

  private capture(page: Page) {
    const tick = async () => {
      if (this.stopped || this.page !== page || page.isClosed()) return;
      const started = Date.now();
      const jpeg = await page
        .screenshot({ type: "jpeg", quality: QUALITY - 5, scale: "css", timeout: 4000, animations: "allow", caret: "initial" })
        .catch(() => null);
      if (this.page !== page || this.stopped) return;
      if (jpeg) {
        const hash = createHash("sha1").update(jpeg).digest("hex");
        if (hash !== this.lastHash) {
          this.lastHash = hash;
          this.emit({ jpeg, meta: this.meta() });
        }
      }
      this.poll = setTimeout(() => void tick(), Math.max(POLL_MS, Date.now() - started));
    };
    this.poll = setTimeout(() => void tick(), 0);
  }

  /** Sends at most MAX_FPS frames a second; a frame held back goes out later. */
  private emit(f: Frame) {
    this.last = f;
    const gap = 1000 / MAX_FPS;
    const wait = this.sentAt + gap - Date.now();
    if (wait <= 0) {
      this.send(f);
      return;
    }
    this.pending = f;
    if (!this.flush)
      this.flush = setTimeout(() => {
        this.flush = null;
        const p = this.pending;
        this.pending = null;
        if (p) this.send(p);
      }, wait);
  }

  private send(f: Frame) {
    this.sentAt = Date.now();
    for (const s of this.sinks.values()) {
      try {
        s(f);
      } catch {
        /* one viewer's trouble is not the others' */
      }
    }
  }

  /** Follows the tab the person brings forward in the browser itself. */
  private async checkFocus() {
    if (this.stopped) return;
    await this.measure();
    const page = await visiblePage(this.context, this.picked ? this.page : null);
    if (page && page !== this.page) {
      this.picked = false;
      await this.show(page);
    } else if (this.last) {
      // Titles, addresses and tabs change without a repaint: say so.
      const meta = this.meta();
      const was = this.last.meta;
      if (meta.url !== was.url || meta.title !== was.title || meta.tab !== was.tab || JSON.stringify(meta.tabs) !== JSON.stringify(was.tabs)) {
        this.emit({ jpeg: this.last.jpeg, meta });
      }
    }
  }

  /** Input from a viewer, one at a time and in order. */
  input(ev: Input): Promise<unknown> {
    const run = this.queue.then(() => this.apply(ev)).catch((e) => log("debug", `screen input: ${e instanceof Error ? e.message : e}`));
    this.queue = run;
    return run;
  }

  private async apply(ev: Input) {
    if (ev.t === "tab") {
      const page = this.context.pages().filter((p) => !p.isClosed())[ev.index];
      if (!page) return;
      this.picked = true;
      await page.bringToFront().catch(() => undefined);
      await this.show(page);
      return;
    }
    if (ev.t === "nav") {
      if (ev.action === "newTab") {
        const page = await this.context.newPage();
        if (ev.url) await page.goto(launch.safeUrl(ev.url), { waitUntil: "commit", timeout: 30_000 }).catch(() => undefined);
        await page.bringToFront().catch(() => undefined);
        this.picked = true;
        await this.show(page);
        return;
      }
      const page = this.page;
      if (!page || page.isClosed()) return;
      if (ev.action === "back") await page.goBack({ waitUntil: "commit", timeout: 15_000 }).catch(() => undefined);
      else if (ev.action === "forward") await page.goForward({ waitUntil: "commit", timeout: 15_000 }).catch(() => undefined);
      else if (ev.action === "reload") await page.reload({ waitUntil: "commit", timeout: 15_000 }).catch(() => undefined);
      else if (ev.action === "closeTab") await page.close().catch(() => undefined);
      else if (ev.action === "goto" && ev.url) await page.goto(launch.safeUrl(ev.url), { waitUntil: "commit", timeout: 30_000 }).catch(() => undefined);
      return;
    }
    const page = this.page;
    if (!page || page.isClosed()) return;
    const at = (x: number, y: number) => [clamp01(x) * (this.size.w || 1280), clamp01(y) * (this.size.h || 800)] as const;
    switch (ev.t) {
      case "move": {
        const [x, y] = at(ev.x, ev.y);
        await page.mouse.move(x, y);
        break;
      }
      case "down":
      case "up": {
        const [x, y] = at(ev.x, ev.y);
        const button = ev.button === "right" || ev.button === "middle" ? ev.button : "left";
        const clickCount = Math.min(3, Math.max(1, Math.round(Number(ev.count) || 1)));
        await page.mouse.move(x, y);
        if (ev.t === "down") await page.mouse.down({ button, clickCount });
        else await page.mouse.up({ button, clickCount });
        break;
      }
      case "wheel": {
        const [x, y] = at(ev.x, ev.y);
        await page.mouse.move(x, y);
        await page.mouse.wheel(clampDelta(ev.dx), clampDelta(ev.dy));
        break;
      }
      case "text":
        if (typeof ev.text === "string" && ev.text) await page.keyboard.type(ev.text.slice(0, 10_000));
        break;
      case "key":
        if (typeof ev.key === "string" && /^[\w+ -]{1,40}$|^[^\s]$/u.test(ev.key)) await page.keyboard.press(ev.key).catch(() => undefined);
        break;
    }
  }
}

const clamp01 = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0);
const clampDelta = (n: number) => (Number.isFinite(n) ? Math.max(-5000, Math.min(5000, n)) : 0);

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timed out")), ms))]);
}

/**
 * The tab the person sees: a visible tab of the focused window, else any
 * visible tab, else the newest. `keep` stays while it is still visible.
 */
export async function visiblePage(context: BrowserContext, keep: Page | null = null): Promise<Page | null> {
  const pages = context.pages().filter((p) => !p.isClosed());
  if (!pages.length) return null;
  const states = await Promise.all(
    pages.map((p) =>
      withTimeout(
        p.evaluate(() => [document.visibilityState === "visible", document.hasFocus()] as [boolean, boolean]),
        800,
      ).catch(() => [false, false] as [boolean, boolean]),
    ),
  );
  if (keep && states[pages.indexOf(keep)]?.[0]) return keep;
  // Each window has a visible tab, and Firefox says each has focus: a page
  // with something on it beats the blank one a launch leaves behind.
  const blank = (p: Page) => p.url() === "about:blank";
  const pick = (list: Page[]) => list.filter((p) => !blank(p)).at(-1) ?? list.at(-1);
  const focused = pick(pages.filter((_, i) => states[i][0] && states[i][1]));
  if (focused) return focused;
  const visible = pages.filter((_, i) => states[i][0]);
  if (keep && visible.includes(keep)) return keep;
  return pick(visible) ?? pick(pages) ?? null;
}

const sources = new Map<string, Source>();

function stopSource(id: string) {
  const s = sources.get(id);
  if (!s) return;
  sources.delete(id);
  s.stop();
  for (const key of s.sinks.keys()) ended(key);
}

/** Starts (or joins) the picture of a running profile. */
export async function attach(id: string, key: string, sink: Sink): Promise<Source> {
  let s = sources.get(id);
  if (!s) {
    const live = launch.liveSession(id);
    if (!live) throw new RpcError("the profile is not running", "not_running");
    s = new Source(id, live.engine, live.context);
    sources.set(id, s);
    await s.start();
  }
  s.sinks.set(key, sink);
  if (s.last) sink(s.last);
  return s;
}

export function detach(id: string, key: string) {
  const s = sources.get(id);
  if (!s) return;
  s.sinks.delete(key);
  if (!s.sinks.size) stopSource(id);
}

export function source(id: string): Source | undefined {
  return sources.get(id);
}

/* ------------------------------------------------------------ the app's viewer */

/** What a view is: a profile on this machine, or a session someone shares. */
interface View {
  kind: "local" | "remote";
  profile?: string;
  close: () => void;
  input: (ev: Input) => void;
}

const views = new Map<string, View>();
/** Listeners for a sink's end (a profile closed under its viewers and shares). */
const endHooks = new Map<string, () => void>();

function ended(key: string) {
  const hook = endHooks.get(key);
  endHooks.delete(key);
  hook?.();
}

export function onEnded(key: string, hook: () => void) {
  endHooks.set(key, hook);
}

/** A frame as the app gets it. */
export function frameEvent(view: string, f: Frame) {
  notify({ type: "screen-frame", view, data: f.jpeg.toString("base64"), meta: f.meta });
}

export function stateEvent(view: string, state: string, extra: Record<string, unknown> = {}) {
  notify({ type: "screen-state", view, state, ...extra });
}

export function addView(view: string, v: View) {
  views.set(view, v);
}

export function dropView(view: string) {
  views.delete(view);
}

export async function open(p: { id?: unknown }) {
  const id = typeof p.id === "string" ? p.id : "";
  if (!launch.liveSession(id)) throw new RpcError("the profile is not running", "not_running");
  const view = randomUUID();
  const key = `view:${view}`;
  const src = await attach(id, key, (f) => frameEvent(view, f));
  views.set(view, { kind: "local", profile: id, close: () => detach(id, key), input: (ev) => void src.input(ev) });
  onEnded(key, () => {
    views.delete(view);
    stateEvent(view, "ended");
  });
  return { view };
}

export function close(p: { view?: unknown }) {
  const v = views.get(String(p.view));
  if (!v) return { closed: false };
  views.delete(String(p.view));
  endHooks.delete(`view:${String(p.view)}`);
  v.close();
  return { closed: true };
}

export function input(p: { view?: unknown; events?: unknown }) {
  const v = views.get(String(p.view));
  if (!v) throw new RpcError("the view is closed", "not_found");
  const list = Array.isArray(p.events) ? p.events : [];
  for (const ev of list.slice(0, 200)) if (ev && typeof ev === "object" && typeof (ev as Input).t === "string") v.input(ev as Input);
  return { ok: true };
}

/** Closes every view (the app reloaded). */
export function closeAll() {
  for (const view of [...views.keys()]) close({ view });
  return { closed: true };
}
