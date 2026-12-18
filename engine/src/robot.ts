/**
 * The cookie robot: browses sites in a running profile like a person would
 * (reads for a while, scrolls, follows a link or two inside the site), so
 * the profile builds up the cookies and history of a real one.
 */
import type { Page } from "playwright-core";
import { RpcError } from "./errors.js";
import * as launch from "./launch.js";
import { notify } from "./rpc.js";

interface Job {
  cancelled: boolean;
  page: Page | null;
}

const jobs = new Map<string, Job>();

export interface BrowseParams {
  id?: unknown;
  jobId?: unknown;
  urls?: unknown;
  /** Sites visited this run (picked at random from urls). */
  pages?: unknown;
  /** Seconds on each site, picked between the two. */
  dwellMin?: unknown;
  dwellMax?: unknown;
  scroll?: unknown;
  /** Follow links within the site. */
  clickLinks?: unknown;
}

export interface BrowseResult {
  visited: number;
  failed: { url: string; error: string }[];
  cancelled: boolean;
}

const rand = (min: number, max: number) => min + Math.random() * (max - min);
const num = (v: unknown, min: number, max: number, dflt: number) => (typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : dflt);

function shuffle<T>(list: T[]): T[] {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function urlsOf(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const raw of v) {
    let s = String(raw).trim();
    if (!s || s.startsWith("#")) continue;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
    try {
      const u = new URL(s);
      if (u.protocol === "http:" || u.protocol === "https:") out.push(u.href);
    } catch {
      /* skipped */
    }
  }
  return [...new Set(out)].slice(0, 1000);
}

/** Waits `ms`, scrolling now and then; stops early when the job is cancelled. */
async function read(page: Page, job: Job, ms: number, scroll: boolean) {
  const end = Date.now() + ms;
  while (Date.now() < end && !job.cancelled) {
    const step = Math.min(end - Date.now(), rand(1200, 4500));
    await page.waitForTimeout(Math.max(0, step)).catch(() => undefined);
    if (!scroll || job.cancelled || page.isClosed()) continue;
    // Mostly down, sometimes back up a little, like reading.
    const dy = Math.random() < 0.8 ? rand(250, 900) : -rand(100, 400);
    await page.mouse.move(rand(200, 900), rand(200, 600), { steps: 5 }).catch(() => undefined);
    await page.mouse.wheel(0, dy).catch(() => undefined);
  }
}

/** A link on the page to another page of the same site, if there is one worth following. */
async function pickLink(page: Page): Promise<string | null> {
  const here = new URL(page.url());
  const hrefs = await page
    .$$eval("a[href]", (as) =>
      as
        .filter((a) => {
          const r = a.getBoundingClientRect();
          return r.width > 20 && r.height > 8 && getComputedStyle(a).visibility !== "hidden";
        })
        .map((a) => (a as HTMLAnchorElement).href),
    )
    .catch(() => [] as string[]);
  const site = (h: string) => h.split(".").slice(-2).join(".");
  const good = hrefs.filter((h) => {
    try {
      const u = new URL(h);
      if (u.protocol !== here.protocol || site(u.hostname) !== site(here.hostname)) return false;
      if (u.pathname === here.pathname && u.search === here.search) return false;
      // Never sign out, delete or buy anything.
      return !/log-?out|sign-?out|logoff|delete|remove|unsubscribe|checkout|cart|pay|account|settings|\.(pdf|zip|exe|dmg|apk|mp4|mp3)$/i.test(u.pathname + u.search);
    } catch {
      return false;
    }
  });
  return good.length ? good[Math.floor(Math.random() * good.length)] : null;
}

async function follow(page: Page, href: string) {
  // Clicked like a person would; target=_blank taken off so no stray tab stays open.
  const handle = await page.evaluateHandle((h) => {
    const a = [...document.querySelectorAll("a[href]")].find((x) => (x as HTMLAnchorElement).href === h) ?? null;
    a?.removeAttribute("target");
    return a;
  }, href);
  const el = handle.asElement();
  if (el) {
    try {
      await el.scrollIntoViewIfNeeded({ timeout: 3000 });
      await el.click({ timeout: 5000 });
      await page.waitForLoadState("domcontentloaded", { timeout: 30_000 }).catch(() => undefined);
      return;
    } catch {
      /* covered or moved: go there directly */
    } finally {
      await handle.dispose().catch(() => undefined);
    }
  }
  await page.goto(href, { waitUntil: "domcontentloaded", timeout: 30_000 });
}

export async function browse(p: BrowseParams): Promise<BrowseResult> {
  const s = launch.liveSession(p.id);
  if (!s) throw new RpcError("the profile is not running", "not_running");
  const jobId = typeof p.jobId === "string" && p.jobId ? p.jobId : `${String(p.id)}:${Date.now()}`;
  if (jobs.has(jobId)) throw new RpcError("this job is already running", "busy");
  const urls = urlsOf(p.urls);
  if (!urls.length) throw new RpcError("no sites to visit", "bad_request");
  const pages = Math.round(num(p.pages, 1, 100, 5));
  const dwellMin = num(p.dwellMin, 3, 3600, 20);
  const dwellMax = Math.max(dwellMin, num(p.dwellMax, 3, 3600, 60));
  const scroll = p.scroll !== false;
  const clickLinks = p.clickLinks !== false;

  const pick: string[] = [];
  while (pick.length < pages) pick.push(...shuffle(urls));
  pick.length = pages;

  const job: Job = { cancelled: false, page: null };
  jobs.set(jobId, job);
  const result: BrowseResult = { visited: 0, failed: [], cancelled: false };
  const progress = (url: string) =>
    notify({ type: "robot-progress", id: p.id, jobId, done: result.visited + result.failed.length, total: pages, url });
  try {
    job.page = await s.context.newPage();
    const page = job.page;
    for (const url of pick) {
      if (job.cancelled) break;
      progress(url);
      try {
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
        const dwell = rand(dwellMin, dwellMax) * 1000;
        // Part of the time on the page itself, the rest on a page or two it links to.
        const hops = clickLinks ? (Math.random() < 0.7 ? 1 : 0) + (Math.random() < 0.3 ? 1 : 0) : 0;
        await read(page, job, hops ? dwell * 0.5 : dwell, scroll);
        for (let h = 0; h < hops && !job.cancelled; h++) {
          const href = await pickLink(page);
          if (!href) break;
          await follow(page, href).catch(() => undefined);
          await read(page, job, (dwell * 0.5) / hops, scroll);
        }
        result.visited++;
      } catch (e) {
        if (job.cancelled || page.isClosed()) break;
        result.failed.push({ url, error: (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 300) });
      }
    }
  } finally {
    result.cancelled = job.cancelled;
    await job.page?.close().catch(() => undefined);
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
