/**
 * Saved passwords (logins) from a browser on this machine into a new
 * profile (import, PLAN M2).
 *
 * They are read and written here, in one call, and never leave this process:
 * not to the app, not to the import queue file, not to a log. Each target
 * keeps them the way its browser does, encrypted with its own key:
 * - Camouwolf (Chromium): Default/Login Data, password_value encrypted as the
 *   build reads it with Playwright's --password-store=basic and
 *   --use-mock-keychain: v10 with the fixed key on Linux and macOS, v10
 *   AES-GCM with the key DPAPI protects in Local State on Windows.
 * - Camoucat (Firefox): logins.json, username and password encrypted with the
 *   key in key4.db (NSS, no primary password; nss.ts). A Firefox that keeps
 *   its logins in the newer Rust store (logins.db) moves them there itself at
 *   its first start.
 *
 * Sources: Chrome, Edge, Brave and Chromium (Login Data, keys as for their
 * cookies: keyring.ts, DPAPI, Keychain) and Firefox (logins.json or
 * logins.db, with key4.db). What cannot be read is counted by reason: Chrome's
 * app-bound encryption (v20, Windows), a keyring that is locked or has no key,
 * a Firefox primary password.
 */
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { DATA_DIR } from "./config.js";
import { RpcError } from "./errors.js";
import * as nss from "./nss.js";
import * as transfer from "./transfer.js";

export interface Login {
  /** The page the login belongs to (Chromium's origin_url): "https://example.com/" at least. */
  url: string;
  /** Where its form posts; "" when any form of the site may use it. */
  action: string;
  /** The HTTP authentication realm (a browser's own sign-in box); null for a login form. */
  realm: string | null;
  usernameField: string;
  passwordField: string;
  username: string;
  password: string;
  /** Milliseconds since 1970; 0 when unknown. */
  created: number;
  lastUsed: number;
  changed: number;
  timesUsed: number;
}

/** Why a saved password was not imported. */
export type Reason =
  /** Chrome 127+ on Windows: app-bound encryption, which only Chrome itself can open. */
  | "v20"
  /** The keyring (Linux), Keychain (macOS) or DPAPI (Windows) gave no key that opens it. */
  | "keyring"
  /** The Linux keyring is locked and was not unlocked. */
  | "keyring_locked"
  /** Firefox: a primary password protects the logins. */
  | "primary_password"
  /** Encrypted in a way this reader does not know, or damaged. */
  | "undecryptable"
  /** Not a web site's login (an Android app's, a federated sign-in without a password). */
  | "unsupported";

export interface Report {
  imported: number;
  skipped: number;
  reasons: Partial<Record<Reason, number>>;
}

function skip(r: Report, reason: Reason, n = 1) {
  if (n <= 0) return;
  r.skipped += n;
  r.reasons[reason] = (r.reasons[reason] ?? 0) + n;
}

/** "https://example.com" of a URL, or null for anything but a web page. */
export function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.origin;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------ Chromium */

/** Microseconds between 1601 (Chromium's epoch) and 1970. */
const EPOCH_DELTA_US = 11644473600n * 1_000_000n;
const EPOCH_DELTA_MS = 11644473600000;

function fromChromiumMs(v: unknown): number {
  const n = Number(v);
  return n > EPOCH_DELTA_MS ? Math.floor(n - EPOCH_DELTA_MS) : 0;
}

function chromiumTime(ms: number): bigint {
  return ms > 0 ? BigInt(Math.floor(ms)) * 1000n + EPOCH_DELTA_US : 0n;
}

function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((r) => r.name));
}

/** Chromium's PasswordForm::Scheme. */
const SCHEME = { html: 0, basic: 1, digest: 2 } as const;

/** A Chromium profile's saved passwords, decrypted; what cannot be read is counted in `report`. */
export async function readChromium(kind: transfer.ChromiumKind, userDataDir: string, profile: string, report: Report): Promise<Login[]> {
  const file = path.join(userDataDir, profile, "Login Data");
  if (!fs.existsSync(file)) return [];
  let snap: ReturnType<typeof transfer.snapshot>;
  try {
    snap = transfer.snapshot(file);
  } catch {
    // Windows: the browser holds the file while it runs.
    throw new RpcError("the browser's saved passwords are in use; close the browser and try again", "logins_locked");
  }
  try {
    const db = new DatabaseSync(snap.file, { readOnly: true });
    try {
      const cols = columns(db, "logins");
      const opt = (c: string, as = c) => (cols.has(c) ? `${c} AS ${as}` : `0 AS ${as}`);
      const rows = db
        .prepare(
          // Milliseconds in SQL: microseconds since 1601 do not fit a JavaScript number.
          `SELECT origin_url, action_url, username_element, username_value, password_element, password_value, signon_realm,
             date_created / 1000 AS created, ${cols.has("date_last_used") ? "date_last_used / 1000" : "0"} AS last_used,
             ${cols.has("date_password_modified") ? "date_password_modified / 1000" : "0"} AS changed,
             blacklisted_by_user, scheme, ${opt("times_used")}, ${cols.has("federation_url") ? "federation_url" : "'' AS federation_url"}
           FROM logins`,
        )
        .all() as Record<string, unknown>[];
      const live = rows.filter((r) => !Number(r.blacklisted_by_user)); // "never save" entries hold no password
      if (!live.length) return [];
      const keys = await transfer.keysFor(kind, userDataDir, []).catch(() => ({}) as transfer.Keys);
      const out: Login[] = [];
      for (const r of live) {
        const realm = String(r.signon_realm ?? "");
        const scheme = Number(r.scheme);
        const origin = originOf(realm);
        if (!origin || String(r.federation_url ?? "") || ![SCHEME.html, SCHEME.basic, SCHEME.digest].includes(scheme as 0 | 1 | 2)) {
          skip(report, "unsupported");
          continue;
        }
        const enc = r.password_value instanceof Uint8Array ? Buffer.from(r.password_value) : Buffer.alloc(0);
        let password = "";
        if (enc.length) {
          const tag = enc.subarray(0, 3).toString("latin1");
          if (tag !== "v10" && tag !== "v11" && tag !== "v20") {
            // Written before Chromium encrypted on Linux (no version tag): kept as it is.
            if (process.platform !== "linux") {
              skip(report, "undecryptable");
              continue;
            }
            password = enc.toString("utf8");
          } else {
            const d = transfer.decrypt(enc, keys, false);
            if (d === "v20") {
              skip(report, "v20");
              continue;
            }
            if (d === null) {
              const keyless = process.platform === "linux" ? tag === "v11" : !(keys.gcm || keys.v10);
              skip(report, keyless ? (keys.keyring === "locked" ? "keyring_locked" : "keyring") : "undecryptable");
              continue;
            }
            password = d;
          }
        }
        if (!password) {
          skip(report, "unsupported");
          continue;
        }
        out.push({
          url: String(r.origin_url ?? "") || `${origin}/`,
          action: String(r.action_url ?? ""),
          realm: scheme === SCHEME.html ? null : realm.slice(origin.length + 1),
          usernameField: String(r.username_element ?? ""),
          passwordField: String(r.password_element ?? ""),
          username: String(r.username_value ?? ""),
          password,
          created: fromChromiumMs(r.created),
          lastUsed: fromChromiumMs(r.last_used),
          changed: fromChromiumMs(r.changed) || fromChromiumMs(r.created),
          timesUsed: Number(r.times_used) || 0,
        });
      }
      return out;
    } finally {
      db.close();
    }
  } finally {
    snap.done();
  }
}

/** Chromium 158's Login Data (schema 43, readable by 40 and later), as LoginDatabase creates it. */
const LOGIN_DATA_SCHEMA = [
  "CREATE TABLE meta(key LONGVARCHAR NOT NULL UNIQUE PRIMARY KEY, value LONGVARCHAR)",
  `CREATE TABLE logins (origin_url VARCHAR NOT NULL, action_url VARCHAR, username_element VARCHAR, username_value VARCHAR, password_element VARCHAR, password_value BLOB, submit_element VARCHAR, signon_realm VARCHAR NOT NULL, date_created INTEGER NOT NULL, blacklisted_by_user INTEGER NOT NULL, scheme INTEGER NOT NULL, password_type INTEGER, times_used INTEGER, form_data BLOB, display_name VARCHAR, icon_url VARCHAR, federation_url VARCHAR, skip_zero_click INTEGER, generation_upload_status INTEGER, possible_username_pairs BLOB, id INTEGER PRIMARY KEY AUTOINCREMENT, date_last_used INTEGER NOT NULL DEFAULT 0, moving_blocked_for BLOB, date_password_modified INTEGER NOT NULL DEFAULT 0, sender_email VARCHAR, sender_name VARCHAR, date_received INTEGER, sharing_notification_displayed INTEGER NOT NULL DEFAULT 0, keychain_identifier BLOB, sender_profile_image_url VARCHAR, date_last_filled INTEGER NOT NULL DEFAULT 0, actor_login_approved INTEGER NOT NULL DEFAULT 0, UNIQUE (origin_url, username_element, username_value, password_element, signon_realm))`,
  "CREATE INDEX logins_signon ON logins (signon_realm)",
  "CREATE TABLE sync_entities_metadata (storage_key INTEGER PRIMARY KEY AUTOINCREMENT, metadata VARCHAR NOT NULL)",
  "CREATE TABLE sync_model_metadata (id INTEGER PRIMARY KEY AUTOINCREMENT, model_metadata VARCHAR NOT NULL)",
  "CREATE TABLE insecure_credentials (parent_id INTEGER REFERENCES logins ON UPDATE CASCADE ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED, insecurity_type INTEGER NOT NULL, create_time INTEGER NOT NULL, is_muted INTEGER NOT NULL DEFAULT 0, trigger_notification_from_backend INTEGER NOT NULL DEFAULT 0, UNIQUE (parent_id, insecurity_type))",
  "CREATE INDEX foreign_key_index ON insecure_credentials (parent_id)",
  "CREATE TABLE password_notes (id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER NOT NULL REFERENCES logins ON UPDATE CASCADE ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED, key VARCHAR NOT NULL, value BLOB, date_created INTEGER NOT NULL, confidential INTEGER, UNIQUE (parent_id, key))",
  "CREATE INDEX foreign_key_index_notes ON password_notes (parent_id)",
  "CREATE TABLE stats (origin_domain VARCHAR NOT NULL, username_value VARCHAR, dismissal_count INTEGER, update_time INTEGER NOT NULL, UNIQUE(origin_domain, username_value))",
  "CREATE INDEX stats_origin ON stats(origin_domain)",
  "INSERT INTO meta (key, value) VALUES ('version', '43'), ('last_compatible_version', '40')",
];

/**
 * Camouwolf's key for a profile folder. Windows: the AES key DPAPI protects in
 * Local State, made now when the browser has not made one yet (a profile
 * never opened), as Chromium makes it.
 */
async function camouwolfKey(userDataDir: string): Promise<transfer.Keys> {
  if (process.platform !== "win32") return transfer.keysFor("camouwolf", userDataDir, []);
  const file = path.join(userDataDir, "Local State");
  let state: Record<string, any> = {};
  try {
    state = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    /* new profile */
  }
  if (state?.os_crypt?.encrypted_key) {
    const keys = await transfer.keysFor("camouwolf", userDataDir, []);
    if (!keys.gcm) throw new RpcError("Windows could not open the browser's key (DPAPI)", "logins_target");
    return keys;
  }
  const gcm = randomBytes(32);
  const sealed = await transfer.dpapiProtect(gcm);
  state.os_crypt = { ...(state.os_crypt ?? {}), encrypted_key: Buffer.concat([Buffer.from("DPAPI"), sealed]).toString("base64") };
  fs.writeFileSync(file, JSON.stringify(state));
  return { gcm };
}

function encryptChromium(text: string, keys: transfer.Keys): Buffer {
  const plain = Buffer.from(text, "utf8");
  if (keys.gcm) {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", keys.gcm, nonce);
    const body = Buffer.concat([c.update(plain), c.final()]);
    return Buffer.concat([Buffer.from("v10"), nonce, body, c.getAuthTag()]);
  }
  if (!keys.v10) throw new RpcError("no key to encrypt the passwords with", "logins_target");
  const c = createCipheriv("aes-128-cbc", keys.v10, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from("v10"), c.update(plain), c.final()]);
}

/** Chromium's page URL and signon realm for a login. */
function chromiumForm(l: Login): { origin: string; url: string; realm: string; scheme: number } | null {
  const origin = originOf(l.url);
  if (!origin) return null;
  return {
    origin,
    url: l.url,
    realm: l.realm === null ? `${origin}/` : `${origin}/${l.realm}`,
    scheme: l.realm === null ? SCHEME.html : SCHEME.basic,
  };
}

/** Adds logins to a Camouwolf user data folder (the browser closed); returns how many it holds now of them. */
export async function writeChromium(userDataDir: string, logins: Login[]): Promise<number> {
  const keys = await camouwolfKey(userDataDir);
  const dir = path.join(userDataDir, "Default");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "Login Data");
  const fresh = !fs.existsSync(file);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 3000");
    if (fresh) for (const sql of LOGIN_DATA_SCHEMA) db.exec(sql);
    const cols = columns(db, "logins");
    const now = Date.now();
    let written = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const l of logins) {
        const form = chromiumForm(l);
        if (!form) continue;
        const row: Record<string, string | number | bigint | Uint8Array | null> = {
          origin_url: form.url,
          action_url: l.action,
          username_element: l.usernameField,
          username_value: l.username,
          password_element: l.passwordField,
          password_value: encryptChromium(l.password, keys),
          submit_element: "",
          signon_realm: form.realm,
          date_created: chromiumTime(l.created || now),
          blacklisted_by_user: 0,
          scheme: form.scheme,
          password_type: 0,
          times_used: l.timesUsed,
          form_data: Buffer.alloc(0),
          display_name: "",
          icon_url: "",
          federation_url: "",
          skip_zero_click: 0,
          generation_upload_status: 0,
          date_last_used: chromiumTime(l.lastUsed),
          date_password_modified: chromiumTime(l.changed || l.created || now),
        };
        const names = Object.keys(row).filter((k) => cols.has(k));
        // The same login again (same site, fields and username) takes the imported password.
        db.prepare(`INSERT OR REPLACE INTO logins (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...names.map((n) => row[n]));
        written++;
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    return written;
  } finally {
    db.close();
  }
}

/* ------------------------------------------------------------ Firefox */

interface JsonLogin {
  id?: number;
  hostname?: string;
  httpRealm?: string | null;
  formSubmitURL?: string | null;
  usernameField?: string;
  passwordField?: string;
  encryptedUsername?: string;
  encryptedPassword?: string;
  guid?: string;
  encType?: number;
  timeCreated?: number;
  timeLastUsed?: number;
  timePasswordChanged?: number;
  timesUsed?: number;
  deleted?: boolean;
  [k: string]: unknown;
}

/** Firefox keeps logins in the Rust store (logins.db) once it has moved them there. */
function rustStoreActive(profileDir: string): boolean {
  try {
    return /user_pref\("signon\.storage\.rust\.active",\s*true\)/.test(fs.readFileSync(path.join(profileDir, "prefs.js"), "utf8"));
  } catch {
    return false;
  }
}

function fromFirefox(origin: string, formAction: string | null | undefined, httpRealm: string | null | undefined, rest: Omit<Login, "url" | "action" | "realm">): Login | null {
  if (!originOf(origin)) return null;
  const realm = typeof httpRealm === "string" ? httpRealm : null;
  return {
    url: `${origin}/`,
    action: realm === null && formAction && originOf(formAction) ? `${formAction}/` : "",
    realm,
    ...rest,
  };
}

/** The label the Rust logins store gives its key in key4.db (application-services' NSS key manager). */
const RUST_KEY_LABEL = "as-logins-key";

/** Decrypts a Rust store's secFields: a JWE (dir, A256GCM) of {"u": username, "p": password}. */
function rustFields(jwe: string, key: Buffer): { username: string; password: string } {
  const [header, , iv, data, tag] = jwe.split(".");
  if (!header || !iv || !data || !tag) throw new Error("not a JWE");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  d.setAAD(Buffer.from(header, "ascii"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  const plain = JSON.parse(Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf8")) as Record<string, unknown>;
  return { username: String(plain.u ?? plain.username ?? ""), password: String(plain.p ?? plain.password ?? "") };
}

/** A Firefox profile's saved passwords, decrypted; what cannot be read is counted in `report`. */
export function readFirefox(profileDir: string, report: Report): Login[] {
  const jsonFile = path.join(profileDir, "logins.json");
  const dbFile = path.join(profileDir, "logins.db");
  const keyFile = path.join(profileDir, "key4.db");
  const useRust = fs.existsSync(dbFile) && (rustStoreActive(profileDir) || !fs.existsSync(jsonFile));

  if (useRust) {
    const snap = transfer.snapshot(dbFile);
    try {
      const db = new DatabaseSync(snap.file, { readOnly: true });
      try {
        const rows = db
          .prepare(
            `SELECT origin, httpRealm, formActionOrigin, usernameField, passwordField, timesUsed, timeCreated, timeLastUsed, timePasswordChanged, secFields
               FROM loginsL WHERE is_deleted = 0
             UNION ALL
             SELECT origin, httpRealm, formActionOrigin, usernameField, passwordField, timesUsed, timeCreated, timeLastUsed, timePasswordChanged, secFields
               FROM loginsM WHERE is_overridden = 0 AND guid NOT IN (SELECT guid FROM loginsL)`,
          )
          .all() as Record<string, unknown>[];
        if (!rows.length) return [];
        let key: Buffer | null = null;
        try {
          key = fs.existsSync(keyFile) ? nss.keyByLabel(keyFile, RUST_KEY_LABEL) : null;
        } catch (e) {
          skip(report, e instanceof nss.PrimaryPasswordError ? "primary_password" : "undecryptable", rows.length);
          return [];
        }
        if (!key) {
          skip(report, "undecryptable", rows.length);
          return [];
        }
        const out: Login[] = [];
        for (const r of rows) {
          let fields: { username: string; password: string };
          try {
            fields = rustFields(String(r.secFields ?? ""), key);
          } catch {
            skip(report, "undecryptable");
            continue;
          }
          const l = fromFirefox(String(r.origin ?? ""), r.formActionOrigin as string | null, r.httpRealm as string | null, {
            usernameField: String(r.usernameField ?? ""),
            passwordField: String(r.passwordField ?? ""),
            ...fields,
            created: Number(r.timeCreated) || 0,
            lastUsed: Number(r.timeLastUsed) || 0,
            changed: Number(r.timePasswordChanged) || 0,
            timesUsed: Number(r.timesUsed) || 0,
          });
          if (l && l.password) out.push(l);
          else skip(report, "unsupported");
        }
        return out;
      } finally {
        db.close();
      }
    } finally {
      snap.done();
    }
  }

  if (!fs.existsSync(jsonFile)) return [];
  let data: { logins?: JsonLogin[] };
  try {
    data = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
  } catch {
    throw new RpcError("Firefox's logins.json could not be read", "logins_source");
  }
  const entries = (Array.isArray(data.logins) ? data.logins : []).filter((l) => l && !l.deleted && l.encryptedPassword);
  if (!entries.length) return [];
  let keys: Map<string, Buffer>;
  try {
    keys = nss.openKeyDb(keyFile).keys;
  } catch (e) {
    skip(report, e instanceof nss.PrimaryPasswordError ? "primary_password" : "undecryptable", entries.length);
    return [];
  }
  const out: Login[] = [];
  for (const e of entries) {
    let username: string;
    let password: string;
    try {
      username = e.encryptedUsername ? nss.sdrDecrypt(e.encryptedUsername, keys) : "";
      password = nss.sdrDecrypt(String(e.encryptedPassword), keys);
    } catch {
      skip(report, "undecryptable");
      continue;
    }
    const l = fromFirefox(String(e.hostname ?? ""), e.formSubmitURL, e.httpRealm, {
      usernameField: String(e.usernameField ?? ""),
      passwordField: String(e.passwordField ?? ""),
      username,
      password,
      created: Number(e.timeCreated) || 0,
      lastUsed: Number(e.timeLastUsed) || 0,
      changed: Number(e.timePasswordChanged) || 0,
      timesUsed: Number(e.timesUsed) || 0,
    });
    if (l && password) out.push(l);
    else skip(report, "unsupported");
  }
  return out;
}

/**
 * Adds logins to a Camoucat profile folder (the browser closed): logins.json
 * encrypted with the profile's key4.db (made when the profile has none yet).
 */
export function writeFirefox(profileDir: string, logins: Login[]): number {
  if (rustStoreActive(profileDir)) {
    // Firefox has moved this profile's logins to logins.db and no longer reads logins.json.
    throw new RpcError("this profile has been opened before and keeps its passwords in Firefox's new store; import into a new profile", "logins_target");
  }
  fs.mkdirSync(profileDir, { recursive: true });
  let key: Buffer;
  try {
    key = nss.ensureSdrKey(profileDir);
  } catch (e) {
    if (e instanceof nss.PrimaryPasswordError) throw new RpcError("the profile's passwords are protected by a primary password", "logins_target");
    throw e;
  }
  const file = path.join(profileDir, "logins.json");
  let data: { nextId: number; logins: JsonLogin[]; [k: string]: unknown } = { nextId: 1, logins: [], potentiallyVulnerablePasswords: [], version: 3 };
  if (fs.existsSync(file)) {
    const old = JSON.parse(fs.readFileSync(file, "utf8"));
    data = { ...data, ...old, logins: Array.isArray(old.logins) ? old.logins : [] };
  }
  const keyOf = (host: string, action: string | null, realm: string | null, user: string) => JSON.stringify([host, action, realm, user]);
  const existing = new Map<string, JsonLogin>();
  for (const e of data.logins) {
    if (e.deleted) continue;
    let user = "";
    try {
      user = e.encryptedUsername ? nss.sdrDecrypt(e.encryptedUsername, new Map([[nss.SDR_KEY_ID.toString("hex"), key]])) : "";
    } catch {
      continue;
    }
    existing.set(keyOf(String(e.hostname), e.formSubmitURL ?? null, e.httpRealm ?? null, user), e);
  }
  const now = Date.now();
  let written = 0;
  for (const l of logins) {
    const host = originOf(l.url);
    if (!host) continue;
    const httpRealm = l.realm;
    const formSubmitURL = httpRealm === null ? (originOf(l.action) ?? "") : null;
    const k = keyOf(host, formSubmitURL, httpRealm, l.username);
    const prior = existing.get(k);
    const encryptedPassword = nss.sdrEncrypt(l.password, key);
    if (prior) {
      // The same login again: it takes the imported password.
      prior.encryptedPassword = encryptedPassword;
      prior.timePasswordChanged = l.changed || now;
      written++;
      continue;
    }
    const entry: JsonLogin = {
      id: data.nextId++,
      hostname: host,
      httpRealm,
      formSubmitURL,
      usernameField: l.usernameField,
      passwordField: l.passwordField,
      encryptedUsername: nss.sdrEncrypt(l.username, key),
      encryptedPassword,
      guid: `{${randomUUID()}}`,
      encType: 1,
      timeCreated: l.created || now,
      timeLastUsed: l.lastUsed || l.created || now,
      timePasswordChanged: l.changed || l.created || now,
      timesUsed: Math.max(1, l.timesUsed),
      syncCounter: 0,
      everSynced: false,
      encryptedUnknownFields: null,
    };
    data.logins.push(entry);
    existing.set(k, entry);
    written++;
  }
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return written;
}

/* ------------------------------------------------------------ the profile's password manager */

/** The profile has saved passwords its browser should fill (and keep). */
export function hasSaved(engine: "camouwolf" | "camoucat", userDataDir: string): boolean {
  try {
    if (engine === "camoucat") {
      const json = path.join(userDataDir, "logins.json");
      if (fs.existsSync(json) && (JSON.parse(fs.readFileSync(json, "utf8")).logins ?? []).some((l: JsonLogin) => !l.deleted)) return true;
      const dbFile = path.join(userDataDir, "logins.db");
      if (!fs.existsSync(dbFile)) return false;
      const db = new DatabaseSync(dbFile, { readOnly: true });
      try {
        const n = db.prepare("SELECT (SELECT count(*) FROM loginsL WHERE is_deleted = 0) + (SELECT count(*) FROM loginsM) AS n").get() as { n: number };
        return Number(n.n) > 0;
      } finally {
        db.close();
      }
    }
    const file = path.join(userDataDir, "Default", "Login Data");
    if (!fs.existsSync(file)) return false;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return !!db.prepare("SELECT 1 FROM logins WHERE blacklisted_by_user = 0 LIMIT 1").get();
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

/**
 * Browser preferences for a profile with saved passwords. The app turns the
 * password manager off (prefsFor) so a browser does not nag to save what it
 * cannot sync; a profile that was given passwords has to fill them. Camoucat
 * builds also ship with form filling off.
 */
export function managerPrefs(engine: "camouwolf" | "camoucat", userDataDir: string): Record<string, unknown> {
  if (engine !== "camoucat" || !hasSaved(engine, userDataDir)) return {};
  return { "signon.rememberSignons": true, "signon.autofillForms": true };
}

/* ------------------------------------------------------------ import */

function within(root: string, value: unknown, name: string): string {
  if (typeof value !== "string" || !path.isAbsolute(value)) throw new RpcError(`${name} must be an absolute path`, "bad_request");
  const resolved = path.resolve(value);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) throw new RpcError(`${name} is outside the app's folders`, "bad_request");
  return resolved;
}

/**
 * Reads one of transfer.sources()'s saved passwords and adds them to a new
 * profile's (closed) data folder `dir`. Returns counts only.
 */
export async function importSource(p: { key?: unknown; engine?: unknown; dir?: unknown }): Promise<Report> {
  const src = transfer.sources().find((s) => s.key === p.key);
  if (!src) throw new RpcError("that browser profile was not found", "not_found");
  if (p.engine !== "camouwolf" && p.engine !== "camoucat") throw new RpcError("unknown engine", "bad_request");
  const dir = within(DATA_DIR, p.dir, "dir");
  const report: Report = { imported: 0, skipped: 0, reasons: {} };
  const logins = src.family === "firefox" ? readFirefox(src.dir, report) : await readChromium(src.browser as transfer.ChromiumKind, src.dir, src.profile, report);
  if (!logins.length) return report;
  try {
    report.imported = p.engine === "camoucat" ? writeFirefox(dir, logins) : await writeChromium(dir, logins);
  } catch (e) {
    if (e instanceof RpcError) throw e;
    throw new RpcError(`the passwords could not be written: ${e instanceof Error ? e.message : String(e)}`, "logins_target");
  }
  // Logins the target cannot hold (a page that is not a web site) are counted, not lost silently.
  skip(report, "unsupported", logins.length - report.imported);
  return report;
}
