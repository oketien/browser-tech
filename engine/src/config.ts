/**
 * Folders the app hands the engine through the environment. Everything the
 * engine writes goes under them, so a portable install carries it all.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// What the engine and the browsers it starts create is this user's alone
// (the app sets the same; this covers the engine run on its own). First,
// before any folder below is made.
process.umask(0o077);

function dir(name: string, fallback: string): string {
  const value = process.env[name];
  const resolved = value && path.isAbsolute(value) ? value : fallback;
  fs.mkdirSync(resolved, { recursive: true });
  return resolved;
}

const fallbackRoot = path.join(os.tmpdir(), "camou-manager-engine");

export const DATA_DIR = dir("CAMOU_DATA_DIR", fallbackRoot);
export const BROWSERS_DIR = dir("CAMOU_BROWSERS_DIR", path.join(DATA_DIR, "browsers"));
export const GEOIP_DIR = dir("CAMOU_GEOIP_DIR", path.join(DATA_DIR, "geoip"));
export const TMP_DIR = dir("CAMOU_TMP_DIR", path.join(DATA_DIR, "tmp"));
export const CACHE_DIR = dir("CAMOU_CACHE_DIR", path.join(DATA_DIR, "cache"));

// The browsers' fontconfig makes its cache folder (under XDG_CACHE_HOME, which
// the app points into the data folder) 0755 whatever the umask. Made here
// first, it stays private: fontconfig takes a folder it can write to as it is.
if (process.platform === "linux" && process.env.XDG_CACHE_HOME && path.isAbsolute(process.env.XDG_CACHE_HOME)) {
  fs.mkdirSync(path.join(process.env.XDG_CACHE_HOME, "fontconfig"), { recursive: true });
}

/**
 * Take the group's and others' access away from everything under `root`
 * (folders end up 0700, files keep only the owner's bits). For files made by
 * code that sets modes of its own and so gets around the umask: camoucore's
 * unzip gives each file the mode stored in the archive (0666 for uBlock
 * Origin's). Symlinks are left alone. Returns how many entries changed.
 */
export function makePrivate(root: string): number {
  if (process.platform === "win32") return 0;
  let changed = 0;
  const visit = (p: string) => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if ((st.mode & 0o077) !== 0) {
      try {
        fs.chmodSync(p, st.mode & 0o700);
        changed++;
      } catch {
        /* not ours to change: left as it is */
      }
    }
    if (st.isDirectory()) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(p);
      } catch {
        return;
      }
      for (const name of names) visit(path.join(p, name));
    }
  };
  visit(root);
  return changed;
}

/** IBus's address, from the file IBus writes under the user's config folder
 * (the newest one: there is one per display). */
function ibusAddress(configHome: string): string | null {
  const dir = path.join(configHome, "ibus", "bus");
  let newest: { file: string; mtime: number } | null = null;
  try {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const mtime = fs.statSync(file).mtimeMs;
      if (!newest || mtime > newest.mtime) newest = { file, mtime };
    }
    if (!newest) return null;
    return /^IBUS_ADDRESS=(.+)$/m.exec(fs.readFileSync(newest.file, "utf8"))?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Portable mode (the app sets CAMOU_BROWSER_HOME, Linux): the environment a
 * browser starts with, its home inside the data folder. What Firefox and
 * Chromium keep under HOME and the XDG folders then stays in the portable
 * folder instead of on the host: Camoucat's ~/.camoucat, Chromium's
 * ~/.config/<name> folders with their crash dumps, its NSS certificate
 * store, the Downloads folder. The display and the input method are still
 * the user's: they are found through files in the real home, so those are
 * passed on. Null when not portable: the browser keeps the engine's
 * environment.
 */
export function portableBrowserEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv | null {
  const home = process.env.CAMOU_BROWSER_HOME;
  if (!home || !path.isAbsolute(home) || process.platform !== "linux") return null;
  const realHome = base.HOME && path.isAbsolute(base.HOME) ? base.HOME : os.homedir();
  const realConfig = base.XDG_CONFIG_HOME && path.isAbsolute(base.XDG_CONFIG_HOME) ? base.XDG_CONFIG_HOME : path.join(realHome, ".config");
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
  };
  for (const d of [env.XDG_CONFIG_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME] as string[]) fs.mkdirSync(d, { recursive: true });
  // X11 looks for ~/.Xauthority when XAUTHORITY is not set.
  const xauthority = path.join(realHome, ".Xauthority");
  if (!base.XAUTHORITY && fs.existsSync(xauthority)) env.XAUTHORITY = xauthority;
  // IBus (how many type Vietnamese) is found through a file under ~/.config.
  const ibus = base.IBUS_ADDRESS ? null : ibusAddress(realConfig);
  if (ibus) env.IBUS_ADDRESS = ibus;
  return env;
}
