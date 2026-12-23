/**
 * A Chromium browser's "Safe Storage" password from the Linux desktop's
 * keyring. Chrome, Edge, Brave and Chromium keep the secret their v11 values
 * (cookies, saved passwords) are encrypted with in the Secret Service (GNOME
 * Keyring and others: an item labelled "<Brand> Safe Storage") or, on KDE, in
 * KWallet (folder "<Brand> Keys", entry "<Brand> Safe Storage").
 *
 * A locked keyring is asked to unlock, which shows the desktop's own prompt;
 * the user may refuse, and then the values stay unreadable ("locked").
 */
import { Bus, type Variant } from "./dbus.js";

export type Brand = "chrome" | "chromium" | "edge" | "brave";

export interface Lookup {
  /** The password as the keyring holds it. */
  password?: Buffer;
  /** found; missing: no such item (the browser ran without a keyring); locked: the user did not unlock it; unavailable: no keyring service. */
  state: "found" | "missing" | "locked" | "unavailable";
}

/** The names each browser stores its secret under, most specific first. */
const NAMES: Record<Brand, { labels: string[]; apps: string[]; wallet: string[] }> = {
  chrome: { labels: ["Chrome Safe Storage"], apps: ["chrome"], wallet: ["Chrome"] },
  chromium: { labels: ["Chromium Safe Storage"], apps: ["chromium"], wallet: ["Chromium"] },
  edge: { labels: ["Microsoft Edge Safe Storage"], apps: ["microsoft-edge", "msedge"], wallet: ["Microsoft Edge"] },
  brave: { labels: ["Brave Safe Storage", "Brave Browser Safe Storage"], apps: ["brave", "brave-browser"], wallet: ["Brave", "Brave Browser"] },
};

const SS = "org.freedesktop.secrets";
const SS_PATH = "/org/freedesktop/secrets";
const SERVICE = "org.freedesktop.Secret.Service";
const PROPS = "org.freedesktop.DBus.Properties";
/** Chromium's libsecret schemas (os_crypt), newest first. */
const SCHEMAS = ["chrome_libsecret_os_crypt_password_v2", "chrome_libsecret_os_crypt_password"];

function missingService(e: unknown): boolean {
  const name = (e as { name?: string })?.name ?? "";
  return /ServiceUnknown|NameHasNoOwner|Spawn\.|NoReply|Timeout/.test(name);
}

async function secretService(bus: Bus, brand: Brand, timeoutMs: number): Promise<Lookup> {
  const { labels, apps } = NAMES[brand];
  let session: string;
  try {
    // "plain": the secret crosses the private session bus as it is, as libsecret's fallback does.
    [, session] = (await bus.call(SS, SS_PATH, SERVICE, "OpenSession", "sv", ["plain", ["s", ""] as Variant], timeoutMs)) as [Variant, string];
  } catch (e) {
    if (missingService(e)) return { state: "unavailable" };
    throw e;
  }
  try {
    const found = new Map<string, boolean>(); // item path → locked
    const searches: Record<string, string>[] = [...SCHEMAS.flatMap((s) => apps.map((application) => ({ "xdg:schema": s, application }))), ...apps.map((application) => ({ application }))];
    for (const attrs of searches) {
      const [unlocked, locked] = (await bus.call(SS, SS_PATH, SERVICE, "SearchItems", "a{ss}", [attrs], timeoutMs)) as [string[], string[]];
      for (const p of unlocked) found.set(p, false);
      for (const p of locked) if (!found.has(p)) found.set(p, true);
    }
    // Some forks store no application attribute: their item is known by its label.
    for (const s of SCHEMAS) {
      const [unlocked, locked] = (await bus.call(SS, SS_PATH, SERVICE, "SearchItems", "a{ss}", [{ "xdg:schema": s }], timeoutMs)) as [string[], string[]];
      for (const p of [...unlocked, ...locked]) {
        if (found.has(p)) continue;
        const [[, label]] = (await bus.call(SS, p, PROPS, "Get", "ss", ["org.freedesktop.Secret.Item", "Label"], timeoutMs)) as [Variant];
        if (labels.includes(String(label))) found.set(p, locked.includes(p));
      }
    }
    if (!found.size) return { state: "missing" };
    // The best match first: a label of this brand, then the rest.
    const items = await Promise.all(
      [...found.entries()].map(async ([p, locked]) => {
        const [[, label]] = (await bus.call(SS, p, PROPS, "Get", "ss", ["org.freedesktop.Secret.Item", "Label"], timeoutMs).catch(() => [["s", ""]])) as [Variant];
        const rank = labels.indexOf(String(label));
        return { p, locked, rank: rank < 0 ? labels.length : rank };
      }),
    );
    items.sort((a, b) => a.rank - b.rank);
    const best = items[0];
    if (best.locked && !(await unlock(bus, best.p, timeoutMs))) return { state: "locked" };
    const [secrets] = (await bus.call(SS, SS_PATH, SERVICE, "GetSecrets", "aoo", [[best.p], session], timeoutMs)) as [[string, [string, Buffer, Buffer, string]][]];
    const secret = secrets.find(([p]) => p === best.p)?.[1];
    if (!secret) return { state: "locked" };
    return { state: "found", password: secret[2] };
  } finally {
    await bus.call(SS, session, "org.freedesktop.Secret.Session", "Close", "", [], timeoutMs).catch(() => undefined);
  }
}

/** Asks the keyring to unlock an item; it may show its prompt. True when it is unlocked. */
async function unlock(bus: Bus, item: string, timeoutMs: number): Promise<boolean> {
  const [unlocked, prompt] = (await bus.call(SS, SS_PATH, SERVICE, "Unlock", "ao", [[item]], timeoutMs)) as [string[], string];
  if (unlocked.includes(item)) return true;
  if (!prompt || prompt === "/") return false;
  try {
    const [dismissed] = (await bus.signal(
      prompt,
      "org.freedesktop.Secret.Prompt",
      "Completed",
      () => bus.call(SS, prompt, "org.freedesktop.Secret.Prompt", "Prompt", "s", [""], timeoutMs),
      // The person types the keyring's password: give them time.
      Math.max(timeoutMs, 60_000),
    )) as [boolean, Variant];
    return !dismissed;
  } catch {
    await bus.call(SS, prompt, "org.freedesktop.Secret.Prompt", "Dismiss", "", [], timeoutMs).catch(() => undefined);
    return false;
  }
}

async function kwallet(bus: Bus, brand: Brand, timeoutMs: number): Promise<Lookup> {
  const app = "Camou Manager";
  for (const [service, objectPath] of [
    ["org.kde.kwalletd6", "/modules/kwalletd6"],
    ["org.kde.kwalletd5", "/modules/kwalletd5"],
  ]) {
    const call = (member: string, sig: string, body: unknown[], ms = timeoutMs) => bus.call(service, objectPath, "org.kde.KWallet", member, sig, body, ms);
    let wallet: string;
    try {
      [wallet] = (await call("networkWallet", "", [])) as [string];
    } catch {
      continue;
    }
    // Opening asks the user to allow this app the first time.
    const [handle] = (await call("open", "sxs", [wallet, 0n, app], Math.max(timeoutMs, 60_000)).catch(() => [-1])) as [number];
    if (handle < 0) return { state: "locked" };
    try {
      for (const name of NAMES[brand].wallet) {
        const [has] = (await call("hasEntry", "isss", [handle, `${name} Keys`, `${name} Safe Storage`, app])) as [boolean];
        if (!has) continue;
        const [password] = (await call("readPassword", "isss", [handle, `${name} Keys`, `${name} Safe Storage`, app])) as [string];
        if (password) return { state: "found", password: Buffer.from(password, "utf8") };
      }
      return { state: "missing" };
    } finally {
      await call("close", "ibs", [handle, false, app]).catch(() => undefined);
    }
  }
  return { state: "unavailable" };
}

/**
 * The browser's Safe Storage password from the Secret Service or KWallet,
 * KWallet first on KDE (where Chromium uses it). Never throws.
 */
export async function safeStorage(brand: Brand, opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<Lookup> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  let bus: Bus;
  try {
    bus = await Bus.session(Math.min(timeoutMs, 5000));
  } catch {
    return { state: "unavailable" };
  }
  try {
    const kde = /kde/i.test((opts.env ?? process.env).XDG_CURRENT_DESKTOP ?? "");
    const order = kde ? [kwallet, secretService] : [secretService, kwallet];
    let worst: Lookup = { state: "unavailable" };
    for (const lookup of order) {
      const r = await lookup(bus, brand, timeoutMs).catch((): Lookup => ({ state: "unavailable" }));
      if (r.state === "found") return r;
      // A keyring the user would not open says more than one that is not there.
      if (r.state === "locked" || (r.state === "missing" && worst.state === "unavailable")) worst = r;
    }
    return worst;
  } finally {
    bus.close();
  }
}
