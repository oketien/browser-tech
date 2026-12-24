/**
 * A profile's own browser switches and preferences (Profile › Advanced).
 * What would undo the app's proxy, WebRTC guard, data folder or DevTools
 * port is dropped, and the launch logs what it dropped.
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
  return !BLOCKED_PREF.some((re) => re.test(k));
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
