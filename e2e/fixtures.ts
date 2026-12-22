// The page every UI test gets: the built app, with the fake backend loaded
// before it. `fake` reads what the app asked for and sends events to it.

import { test as base, expect, type Page } from "@playwright/test";
import { buildSync } from "esbuild";
import { fileURLToPath } from "node:url";
import type { Call } from "./fake/backend";
import type { FakeOptions, State } from "./fake/state";

let bundle: string | null = null;

/** The fake backend as one script for the page (built once per worker). */
function backendScript(): string {
  if (bundle === null) {
    const out = buildSync({
      entryPoints: [fileURLToPath(new URL("./fake/backend.ts", import.meta.url))],
      bundle: true,
      format: "iife",
      target: "es2022",
      write: false,
      logLevel: "silent",
    });
    bundle = out.outputFiles[0].text;
  }
  return bundle;
}

export class FakeBackend {
  constructor(private page: Page) {}

  calls(cmd?: string): Promise<Call[]> {
    return this.page.evaluate((c) => window.__fake.calls.filter((x) => !c || x.cmd === c), cmd ?? null);
  }

  /** Engine calls by method ("browsers.installed"). */
  async engineCalls(method: string): Promise<Record<string, unknown>[]> {
    const calls = await this.calls("engine_call");
    return calls.filter((c) => c.args.method === method).map((c) => (c.args.params ?? {}) as Record<string, unknown>);
  }

  unhandled(): Promise<string[]> {
    return this.page.evaluate(() => window.__fake.unhandled);
  }

  state(): Promise<State> {
    return this.page.evaluate(() => JSON.parse(JSON.stringify(window.__fake.state)));
  }

  emit(event: string, payload: unknown): Promise<void> {
    return this.page.evaluate(([e, p]) => window.__fake.emit(e as string, p), [event, payload] as const);
  }

  failNext(cmd: string, message: string): Promise<void> {
    return this.page.evaluate(([c, m]) => window.__fake.failNext(c, m), [cmd, message] as const);
  }
}

interface Fixtures {
  /** Options for the fake, set with test.use({ fakeOptions }) before the page loads. */
  fakeOptions: FakeOptions;
  fake: FakeBackend;
  /** Errors the page threw or logged; checked after each test. */
  pageErrors: string[];
}

export const test = base.extend<Fixtures>({
  fakeOptions: [{}, { option: true }],
  pageErrors: async ({ page }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console: ${m.text()}`);
    });
    await use(errors);
  },
  page: async ({ page, fakeOptions }, use) => {
    await page.addInitScript((o) => {
      window.__FAKE_OPTIONS__ = o;
    }, fakeOptions);
    await page.addInitScript({ content: backendScript() });
    await use(page);
  },
  fake: async ({ page, pageErrors }, use) => {
    const fake = new FakeBackend(page);
    await use(fake);
    // Every test also checks the app neither crashed nor asked for a
    // command the fake has no answer for (which the real app may lack too).
    expect(pageErrors, "errors in the page").toEqual([]);
    expect(await fake.unhandled(), "commands the fake does not answer").toEqual([]);
  },
});

export { expect };

/** Open the app and wait until the first page has rendered. */
export async function openApp(page: Page, path = "/"): Promise<void> {
  await page.goto(path);
  await expect(page.locator("#root > *").first()).toBeVisible();
}

/** A row of the profile list. */
export function profileRow(page: Page, name: string) {
  return page.locator("[data-profile]").filter({ hasText: name });
}

/** Go to a page from the sidebar. */
export async function goTo(page: Page, label: string): Promise<void> {
  await page.getByRole("navigation").getByRole("button", { name: label, exact: true }).click();
}
