/**
 * A profile's own browser switches and preferences (Profile › Advanced).
 * What would undo the app's proxy, WebRTC guard, data folder or DevTools
 * port, and the prefs the app sets from its own settings, are dropped: the
 * form lists them and the launch logs them.
 */

/** Switches the app sets itself, or that would send traffic around the proxy. */
const BLOCKED_ARG = [
  /proxy/i,
  /user-data-dir/i,
  /^-{1,2}profile\b/i,
  /^-{1,2}(p|P)$/,
  /remote-debugging/i,
  /^-{1,2}headless/i,
  /marionette/i,
  /^-{1,2}no-remote$/i,
  /webrtc/i,
  /host-resolver-rules/i,
  /^-{1,2}load-extension/i,
  /^-{1,2}disable-extensions-except/i,
];

/** Preferences the app sets from its own settings at every launch
 * (launch.prefsFor, logins.managerPrefs), which would override the profile's:
 * the download folder and prompt, blocked location, the password manager,
 * and Camoucat's canvas randomization (PLAN 37). */
const APP_PREFS = new Set([
  "credentials_enable_service",
  "profile.password_manager_enabled",
  "download.default_directory",
  "savefile.default_directory",
  "download.prompt_for_download",
  "profile.default_content_setting_values.geolocation",
  "signon.rememberSignons",
  "signon.autofillForms",
  "browser.download.useDownloadDir",
  "browser.download.always_ask_before_handling_new_types",
  "browser.download.dir",
  "browser.download.folderList",
  "permissions.default.geo",
  "privacy.baselineFingerprintingProtection.overrides",
  "privacy.fingerprintingProtection.overrides",
]);

/** Preferences that steer the proxy, DNS or WebRTC: the app's own. */
const BLOCKED_PREF = [
  /^network\.proxy\./,
  /^network\.trr\./,
  /^media\.peerconnection\./,
  /^proxy(\.|$)/,
  /^webrtc(\.|$)/,
  /^dns_over_https(\.|$)/,
  /^extensions\.webextensions\.remote$/,
];

export interface Extras {
  args: string[];
  prefs: Record<string, unknown>;
  dropped: string[];
}

function argOk(a: string): boolean {
  return !BLOCKED_ARG.some((re) => re.test(a.split("=")[0]));
}

function prefOk(k: string): boolean {
  return !APP_PREFS.has(k) && !BLOCKED_PREF.some((re) => re.test(k));
}

/** The switches and preferences a launch may add, and what it leaves out. */
export function extrasOf(argsIn: unknown, prefsIn: unknown): Extras {
  const dropped: string[] = [];
  const args: string[] = [];
  for (const raw of Array.isArray(argsIn) ? argsIn : []) {
    if (typeof raw !== "string") continue;
    const a = raw.trim();
    if (!a) continue;
    if (!a.startsWith("-")) {
      dropped.push(a);
      continue;
    }
    if (argOk(a)) args.push(a);
    else dropped.push(a);
  }
  const prefs: Record<string, unknown> = {};
  if (prefsIn && typeof prefsIn === "object" && !Array.isArray(prefsIn)) {
    for (const [k, v] of Object.entries(prefsIn as Record<string, unknown>)) {
      const ok = v === null || ["string", "number", "boolean"].includes(typeof v) || (typeof v === "object" && engineObject(v));
      if (ok && prefOk(k)) prefs[k] = v;
      else dropped.push(k);
    }
  }
  return { args, prefs, dropped };
}

/** Chromium preferences nest (a JSON object); Firefox's never do. */
function engineObject(v: unknown): boolean {
  try {
    JSON.stringify(v);
    return true;
  } catch {
    return false;
  }
}

/** Firefox preferences are flat: string, number or boolean. */
export function firefoxPrefs(prefs: Record<string, unknown>): { prefs: Record<string, unknown>; dropped: string[] } {
  const out: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(prefs)) {
    if (["string", "number", "boolean"].includes(typeof v)) out[k] = v;
    else dropped.push(k);
  }
  return { prefs: out, dropped };
}

/* ------------------------------------------------------------ fonts, ICC */

export interface FontChoice {
  /** Families added to the identity's list (or, with `only`, the whole list). */
  list: string[];
  /** Report only `list`, without the identity's own. */
  only: boolean;
}

/** launcher.rs's `fonts`: {list, only}, or null when none were added. */
export function fontsOf(v: unknown): FontChoice | null {
  if (!v || typeof v !== "object") return null;
  const o = v as { list?: unknown; only?: unknown };
  const seen = new Set<string>();
  const list: string[] = [];
  for (const f of Array.isArray(o.list) ? o.list : []) {
    if (typeof f !== "string") continue;
    const name = f.trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    list.push(name);
  }
  return list.length ? { list, only: o.only === true } : null;
}

/**
 * Put the profile's fonts in Camoucat's launch config. Its config `fonts` is
 * the list a page can find (of the fonts the build ships for the identity's
 * OS): the added ones join the list kept for the profile, or, with `only`,
 * are the list. Not camoucore's own options: its `fonts` replaces the drawn
 * list, and its custom_fonts_only turns the bundled fonts off, which leaves a
 * page no font at all. Camouwolf draws what it ships whatever the list says,
 * so it takes none. Returns a warning for the log, or null.
 */
export function applyFonts(engine: string, opts: Record<string, unknown>, choice: FontChoice | null): string | null {
  if (!choice || engine !== "camoucat") return null;
  const config = (opts.config ?? {}) as Record<string, unknown>;
  if (choice.only) {
    opts.config = { ...config, fonts: [...choice.list] };
    return null;
  }
  const base = Array.isArray(config.fonts) ? (config.fonts as unknown[]).filter((f): f is string => typeof f === "string") : null;
  // fingerprint.ensureIdentity gives every Camoucat identity its list; a
  // guard, should camoucore ever draw none.
  if (!base) return "the profile has no font list of its own; the added fonts are left out";
  const have = new Set(base);
  opts.config = { ...config, fonts: [...base, ...choice.list.filter((f) => !have.has(f))] };
  return null;
}

/** The largest ICC profile launched (launcher.rs keeps the same bound). */
export const MAX_ICC_BYTES = 512 * 1024;

/** The ICC profile bytes in `b64`, if they are one (its declared size fits,
 * "acsp" at 36). The form checks a picked file with it too, hence atob. */
export function iccOf(b64: unknown): Uint8Array | null {
  if (typeof b64 !== "string" || !b64 || b64.length > (MAX_ICC_BYTES * 4) / 3 + 4) return null;
  let bytes: Uint8Array;
  try {
    bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
  return iccBytes(bytes);
}

/** `bytes` cut to the ICC profile's declared size, if they are one. */
export function iccBytes(bytes: Uint8Array): Uint8Array | null {
  if (bytes.length < 128 || bytes.length > MAX_ICC_BYTES) return null;
  if (String.fromCharCode(...bytes.subarray(36, 40)) !== "acsp") return null;
  const declared = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  if (declared < 128 || declared > bytes.length) return null;
  return bytes.subarray(0, declared);
}
