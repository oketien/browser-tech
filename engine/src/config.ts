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
