// A small W3C WebDriver client: enough to drive the real app through
// tauri-driver (Linux: WebKitWebDriver, Windows: msedgedriver).

const ELEMENT = "element-6066-11e4-a52e-4f735466cecf";
const SCRIPT_TIMEOUT = 900_000;

export class Session {
  constructor(base, id) {
    this.base = base;
    this.id = id;
  }

  static async start(base, capabilities, timeoutMs = 60_000) {
    const r = await call(base, "POST", "/session", { capabilities: { alwaysMatch: capabilities } }, timeoutMs);
    const s = new Session(base, r.sessionId);
    // Commands such as a browser download run for minutes: let scripts wait.
    await s.cmd("POST", "/timeouts", { script: SCRIPT_TIMEOUT });
    return s;
  }

  cmd(method, path, body, timeoutMs) {
    return call(this.base, method, `/session/${this.id}${path}`, body, timeoutMs);
  }

  async end() {
    await this.cmd("DELETE", "").catch(() => {});
  }

  /** Run a script in the page; `args` arrive as arguments[0..]. */
  run(script, ...args) {
    return this.cmd("POST", "/execute/sync", { script, args });
  }

  /** Run an async script: it gets a `done` callback as its last argument. */
  runAsync(script, ...args) {
    return this.cmd("POST", "/execute/async", { script, args }, SCRIPT_TIMEOUT + 10_000);
  }

  /** The app's own IPC, as the window calls it. */
  invoke(command, args = {}) {
    return this.runAsync(
      `const done = arguments[arguments.length - 1];
       window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1])
         .then((v) => done({ ok: v }), (e) => done({ err: String(e) }));`,
      command,
      args,
    ).then((r) => {
      if ("err" in r) throw new Error(`${command}: ${r.err}`);
      return r.ok;
    });
  }

  async find(using, value) {
    const r = await this.cmd("POST", "/elements", { using, value });
    return r.map((e) => new Element(this, e[ELEMENT]));
  }

  /** Visible elements by CSS, optionally only those whose text has `text`. */
  async findAll(css, text) {
    const found = await this.run(
      `const want = arguments[1] == null ? null : arguments[1].normalize("NFC");
       return [...document.querySelectorAll(arguments[0])].filter((e) =>
         e.getClientRects().length > 0 && (want === null || e.innerText.normalize("NFC").includes(want)));`,
      css,
      text ?? null,
    );
    return found.map((e) => new Element(this, e[ELEMENT]));
  }

  /** Wait for an element (CSS, with text) and return the first one. */
  async waitFor(css, text, timeoutMs = 30_000) {
    let found = [];
    await waitUntil(async () => (found = await this.findAll(css, text)).length > 0, `${css} "${text ?? ""}"`, timeoutMs);
    return found[0];
  }

  /** A button whose whole text (trimmed) or aria-label is `label`. */
  async button(label, timeoutMs = 30_000) {
    let hit = null;
    await waitUntil(
      async () => {
        hit = await this.run(
          `return [...document.querySelectorAll("button")].find((b) =>
             !b.disabled && b.offsetParent !== null &&
             (b.innerText.trim() === arguments[0] || b.getAttribute("aria-label") === arguments[0])) ?? null;`,
          label,
        );
        return hit !== null;
      },
      `button "${label}"`,
      timeoutMs,
    );
    return new Element(this, hit[ELEMENT]);
  }

  screenshot() {
    return this.cmd("GET", "/screenshot");
  }
}

export class Element {
  constructor(session, id) {
    this.session = session;
    this.id = id;
  }
  click() {
    return this.session.cmd("POST", `/element/${this.id}/click`, {});
  }
  async type(text) {
    await this.session.cmd("POST", `/element/${this.id}/clear`, {});
    return this.session.cmd("POST", `/element/${this.id}/value`, { text });
  }
  text() {
    return this.session.cmd("GET", `/element/${this.id}/text`);
  }
}

async function call(base, method, path, body, timeoutMs = 30_000) {
  const res = await fetch(base + path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.value?.error) {
    throw new Error(`${method} ${path}: ${json.value?.error ?? res.status} ${json.value?.message ?? ""}`.trim());
  }
  return json.value;
}

/** Poll `check` until it gives a truthy value, and return that value. */
export async function waitUntil(check, what, timeoutMs = 30_000, everyMs = 250) {
  const end = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}
