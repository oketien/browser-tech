/**
 * Browser tools for AI agents (the app's own agent and MCP clients): read a
 * page as an accessibility snapshot whose elements carry refs ("e12"), then
 * act on an element by its ref. Refs come from Playwright's AI snapshot
 * (page.ariaSnapshot({ mode: "ai" })) and are good until the page changes.
 *
 * Each profile has a current tab the tools work on; it follows the tab the
 * agent opened or picked last.
 */
import type { BrowserContext, Locator, Page } from "playwright-core";
import * as launch from "./launch.js";
import { RpcError } from "./rpc.js";

/** Longest snapshot handed back; a page past it is cut with a note. */
const SNAPSHOT_MAX = 40_000;
const TEXT_MAX = 20_000;
const ACTION_TIMEOUT = 10_000;
const NAV_TIMEOUT = 30_000;

const current = new Map<string, Page>();

function contextOf(id: unknown): { id: string; context: BrowserContext } {
  const s = launch.liveSession(id);
  if (!s) throw new RpcError("the profile is not running: start it first", "not_running");
  return { id: id as string, context: s.context };
}

/** The tab the tools work on: the one picked last, else the last open one, else a new one. */
async function pageOf(id: unknown): Promise<Page> {
  const s = contextOf(id);
  const picked = current.get(s.id);
  if (picked && !picked.isClosed()) return picked;
  const open = s.context.pages().filter((p) => !p.isClosed());
  const page = open.at(-1) ?? (await s.context.newPage());
  current.set(s.id, page);
  return page;
}

function str(v: unknown, name: string): string {
  if (typeof v !== "string" || !v.trim()) throw new RpcError(`${name} is required`, "bad_request");
  return v;
}

function ref(v: unknown): string {
  const r = str(v, "ref").trim().replace(/^\[?ref=/, "").replace(/\]$/, "");
  if (!/^[a-z]?\d+(?:[a-z]\d+)*$/i.test(r)) throw new RpcError(`"${r}" is not a ref from the snapshot (like e12)`, "bad_request");
  return r;
}

function element(page: Page, r: string): Locator {
  return page.locator(`aria-ref=${r}`);
}

/** Turns Playwright's errors about refs into advice the model can follow. */
function explain(err: unknown, r?: string): never {
  const message = err instanceof Error ? err.message : String(err);
  if (r && /aria-ref|not found|did not match|No element/i.test(message)) {
    throw new RpcError(`the element ${r} is not on the page any more: take a new snapshot`, "stale_ref");
  }
  if (/Timeout/i.test(message)) throw new RpcError(`${message.split("\n")[0]} (the element may be hidden or covered; take a new snapshot)`, "timeout");
  throw new RpcError(message.split("\n")[0], "error");
}

/** Lets the page react: a navigation it started, or a short pause. */
async function settle(page: Page) {
  await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => undefined);
  await page.waitForTimeout(400).catch(() => undefined);
}

async function title(page: Page): Promise<string> {
  return Promise.race([page.title().catch(() => ""), new Promise<string>((r) => setTimeout(() => r(""), 1500))]);
}

async function snapshotOf(page: Page): Promise<string> {
  let text: string;
  try {
    text = await page.ariaSnapshot({ mode: "ai", timeout: 15_000 });
  } catch (err) {
    explain(err);
  }
  if (text.length > SNAPSHOT_MAX) {
    text = `${text.slice(0, SNAPSHOT_MAX)}\n… (snapshot cut at ${SNAPSHOT_MAX} characters: the page is long; use browser_get_text or scroll)`;
  }
  return text;
}

/** What a tool answers after acting: where the tab is now and, unless asked not to, its new snapshot. */
async function state(page: Page, withSnapshot: unknown) {
  const out: Record<string, unknown> = { url: page.url(), title: await title(page) };
  if (withSnapshot !== false) out.snapshot = await snapshotOf(page);
  return out;
}

/* ------------------------------------------------------------ tools */

export async function tabs(p: { id?: unknown; action?: unknown; index?: unknown; url?: unknown }) {
  const s = contextOf(p.id);
  const action = typeof p.action === "string" ? p.action : "list";
  const pages = s.context.pages().filter((x) => !x.isClosed());
  if (action === "new") {
    const page = await s.context.newPage();
    current.set(s.id, page);
    if (typeof p.url === "string" && p.url.trim()) {
      await page.goto(launch.safeUrl(p.url), { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT }).catch((e) => explain(e));
    }
    return { opened: true, ...(await state(page, true)) };
  }
  if (action === "select" || action === "close") {
    const page = pages[Number(p.index)];
    if (!page) throw new RpcError(`there is no tab ${String(p.index)}; list the tabs first`, "not_found");
    if (action === "close") {
      await page.close();
      if (current.get(s.id) === page) current.delete(s.id);
      return { closed: true, tabs: await list(s.context, s.id) };
    }
    current.set(s.id, page);
    await page.bringToFront().catch(() => undefined);
    return { selected: Number(p.index), ...(await state(page, true)) };
  }
  return { tabs: await list(s.context, s.id) };
}

async function list(context: BrowserContext, id: string) {
  const picked = current.get(id);
  const pages = context.pages().filter((x) => !x.isClosed());
  const fallback = pages.at(-1);
  return Promise.all(pages.map(async (pg, index) => ({ index, url: pg.url(), title: await title(pg), current: pg === (picked && !picked.isClosed() ? picked : fallback) })));
}

export async function navigate(p: { id?: unknown; url?: unknown; action?: unknown; snapshot?: unknown }) {
  const page = await pageOf(p.id);
  const action = typeof p.action === "string" && p.action ? p.action : "go";
  try {
    if (action === "back") await page.goBack({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
    else if (action === "forward") await page.goForward({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
    else if (action === "reload") await page.reload({ waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
    else await page.goto(launch.safeUrl(str(p.url, "url")), { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
  } catch (err) {
    explain(err);
  }
  await settle(page);
  return state(page, p.snapshot);
}

export async function snapshot(p: { id?: unknown }) {
  const page = await pageOf(p.id);
  return state(page, true);
}

export async function click(p: { id?: unknown; ref?: unknown; button?: unknown; double?: unknown; modifiers?: unknown; snapshot?: unknown }) {
  const page = await pageOf(p.id);
  const r = ref(p.ref);
  const button = p.button === "right" || p.button === "middle" ? p.button : "left";
  const modifiers = Array.isArray(p.modifiers) ? (p.modifiers.filter((m) => ["Alt", "Control", "ControlOrMeta", "Meta", "Shift"].includes(m as string)) as ("Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift")[]) : undefined;
  try {
    const el = element(page, r);
    if (p.double === true) await el.dblclick({ button, modifiers, timeout: ACTION_TIMEOUT });
    else await el.click({ button, modifiers, timeout: ACTION_TIMEOUT });
  } catch (err) {
    explain(err, r);
  }
  await settle(page);
  return state(page, p.snapshot);
}

export async function type(p: { id?: unknown; ref?: unknown; text?: unknown; submit?: unknown; slowly?: unknown; snapshot?: unknown }) {
  const page = await pageOf(p.id);
  const r = ref(p.ref);
  const text = typeof p.text === "string" ? p.text : "";
  try {
    const el = element(page, r);
    if (p.slowly === true) {
      await el.click({ timeout: ACTION_TIMEOUT });
      await el.fill("", { timeout: ACTION_TIMEOUT }).catch(() => undefined);
      await el.pressSequentially(text, { delay: 60 + Math.round(Math.random() * 60), timeout: ACTION_TIMEOUT + text.length * 200 });
    } else {
      await el.fill(text, { timeout: ACTION_TIMEOUT });
    }
    if (p.submit === true) await el.press("Enter", { timeout: ACTION_TIMEOUT });
  } catch (err) {
    explain(err, r);
  }
  await settle(page);
  return state(page, p.snapshot);
}

export async function select(p: { id?: unknown; ref?: unknown; values?: unknown; snapshot?: unknown }) {
  const page = await pageOf(p.id);
  const r = ref(p.ref);
  const values = (Array.isArray(p.values) ? p.values : [p.values]).filter((v): v is string => typeof v === "string");
  if (!values.length) throw new RpcError("values: give the option labels or values to pick", "bad_request");
  try {
    const el = element(page, r);
    // An option's label first (what the snapshot shows), then its value.
    await el.selectOption(values.map((label) => ({ label })), { timeout: ACTION_TIMEOUT }).catch(() => el.selectOption(values, { timeout: ACTION_TIMEOUT }));
  } catch (err) {
    explain(err, r);
  }
  await settle(page);
  return state(page, p.snapshot);
}

export async function hover(p: { id?: unknown; ref?: unknown; snapshot?: unknown }) {
  const page = await pageOf(p.id);
  const r = ref(p.ref);
  try {
    await element(page, r).hover({ timeout: ACTION_TIMEOUT });
  } catch (err) {
    explain(err, r);
  }
  await settle(page);
  return state(page, p.snapshot);
}

export async function press(p: { id?: unknown; key?: unknown; snapshot?: unknown }) {
  const page = await pageOf(p.id);
  const key = str(p.key, "key");
  try {
    await page.keyboard.press(key);
  } catch (err) {
    explain(err);
  }
  await settle(page);
  return state(page, p.snapshot);
}

export async function scroll(p: { id?: unknown; direction?: unknown; pages?: unknown; snapshot?: unknown }) {
  const page = await pageOf(p.id);
  const pages = Math.min(Math.max(Number(p.pages) || 1, 0.1), 20);
  const height = page.viewportSize()?.height ?? 800;
  const dy = Math.round(height * 0.85 * pages) * (p.direction === "up" ? -1 : 1);
  await page.mouse.wheel(0, dy).catch((e) => explain(e));
  await page.waitForTimeout(500).catch(() => undefined);
  return state(page, p.snapshot);
}

export async function wait(p: { id?: unknown; text?: unknown; textGone?: unknown; seconds?: unknown; snapshot?: unknown }) {
  const page = await pageOf(p.id);
  const seconds = Math.min(Math.max(Number(p.seconds) || 0, 0), 60);
  try {
    if (typeof p.text === "string" && p.text) {
      await page.getByText(p.text).first().waitFor({ state: "visible", timeout: (seconds || 30) * 1000 });
    } else if (typeof p.textGone === "string" && p.textGone) {
      await page.getByText(p.textGone).first().waitFor({ state: "hidden", timeout: (seconds || 30) * 1000 });
    } else {
      await page.waitForTimeout((seconds || 1) * 1000);
    }
  } catch (err) {
    explain(err);
  }
  return state(page, p.snapshot);
}

export async function screenshot(p: { id?: unknown; fullPage?: unknown; ref?: unknown }) {
  const page = await pageOf(p.id);
  let buffer: Buffer;
  try {
    if (typeof p.ref === "string" && p.ref) {
      buffer = await element(page, ref(p.ref)).screenshot({ type: "jpeg", quality: 75, timeout: ACTION_TIMEOUT });
    } else if (p.fullPage === true) {
      // A long page is cut: the model's image limit would shrink it to nothing.
      const size = page.viewportSize() ?? { width: 1280, height: 800 };
      const height = await page.evaluate(() => document.documentElement.scrollHeight).catch(() => size.height);
      buffer = await page.screenshot({ type: "jpeg", quality: 70, fullPage: true, clip: { x: 0, y: 0, width: size.width, height: Math.min(height, size.width * 3) } });
    } else {
      buffer = await page.screenshot({ type: "jpeg", quality: 75 });
    }
  } catch (err) {
    explain(err, typeof p.ref === "string" ? p.ref : undefined);
  }
  return { url: page.url(), title: await title(page), mimeType: "image/jpeg", data: buffer.toString("base64") };
}

export async function getText(p: { id?: unknown; ref?: unknown }) {
  const page = await pageOf(p.id);
  let text: string;
  try {
    text = typeof p.ref === "string" && p.ref ? await element(page, ref(p.ref)).innerText({ timeout: ACTION_TIMEOUT }) : await page.locator("body").innerText({ timeout: ACTION_TIMEOUT });
  } catch (err) {
    explain(err, typeof p.ref === "string" ? p.ref : undefined);
  }
  const clean = text.replace(/\n{3,}/g, "\n\n").trim();
  return { url: page.url(), title: await title(page), text: clean.length > TEXT_MAX ? `${clean.slice(0, TEXT_MAX)}\n… (cut at ${TEXT_MAX} characters)` : clean };
}

/**
 * Puts the tab the agent works on in front, for the user taking control of
 * the profile (a captcha, a login): on Camouwolf this raises its window too.
 */
export async function focus(p: { id?: unknown }) {
  const page = await pageOf(p.id);
  await page.bringToFront().catch(() => undefined);
  return { url: page.url(), title: await title(page) };
}

/** A profile closed: forget its tab. */
export function forget(id: string) {
  current.delete(id);
}
