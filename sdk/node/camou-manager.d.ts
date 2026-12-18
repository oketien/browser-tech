/** Camou Manager SDK for Node.js: types. */

export declare const VERSION: string;

export declare class ApiError extends Error {
  status: number;
  code: string;
}

export declare function discover(): { url: string; token: string };

export type Engine = "camouwolf" | "camoucat";

/** A profile as the API returns it (the app's full profile; the main fields are typed). */
export interface Profile {
  id: string;
  name: string;
  engine: Engine;
  os: string;
  groupId: string | null;
  tags: string[];
  notes: string;
  running: boolean;
  proxy: { kind: string; host: string; port: number; username: string; password: string; [k: string]: unknown };
  [k: string]: unknown;
}

export interface Automation {
  id: string;
  engine: Engine;
  playwright: { wsEndpoint: string; browserType: "chromium" | "firefox"; version: string };
  cdp: { url: string; wsEndpoint: string } | null;
}

export interface StartResult {
  started: boolean;
  profile: Profile;
  automation: Automation;
}

export interface StartOptions {
  headless?: boolean;
  /** Camouwolf: open the DevTools port (for Puppeteer). */
  remoteDebugging?: boolean;
  /** A page to open once it runs. */
  url?: string;
}

/** Settings as in the app; `proxy` may be one line, `group` a name. */
export interface ProfileSettings {
  name?: string;
  engine?: Engine;
  os?: "auto" | "windows" | "macos" | "linux" | "android" | string;
  group?: string;
  groupId?: string | null;
  tags?: string[];
  notes?: string;
  proxy?: string | Record<string, unknown>;
  startUrls?: string[];
  [k: string]: unknown;
}

export interface Cookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  url?: string;
}

export declare class CamouManager {
  url: string;
  token: string;
  timeoutMs: number;
  constructor(options?: { url?: string; token?: string; timeoutMs?: number });
  request<T = unknown>(method: string, path: string, body?: unknown, query?: Record<string, unknown>): Promise<T>;
  status(): Promise<Record<string, unknown>>;

  profiles(filter?: { search?: string; group?: string; tag?: string; engine?: Engine; running?: boolean; trash?: boolean; limit?: number; offset?: number }): Promise<Profile[]>;
  profile(id: string): Promise<Profile>;
  find(name: string): Promise<Profile | null>;
  createProfiles(settings?: ProfileSettings & { count?: number; namePattern?: string }): Promise<Profile[]>;
  createProfile(settings?: ProfileSettings): Promise<Profile>;
  updateProfile(id: string, patch: ProfileSettings): Promise<Profile>;
  deleteProfile(id: string, options?: { permanent?: boolean }): Promise<{ id: string; deleted: string }>;
  restoreProfile(id: string): Promise<Profile>;
  regenerateFingerprint(id: string, options?: { os?: string }): Promise<Profile>;

  start(id: string, options?: StartOptions): Promise<StartResult>;
  stop(id: string): Promise<{ id: string; stopped: boolean }>;
  kill(id: string): Promise<{ id: string; killed: boolean }>;
  automation(id: string): Promise<Automation>;
  openUrl(id: string, url: string): Promise<unknown>;
  tabs(id: string): Promise<{ index: number; url: string; title: string }[]>;
  running(): Promise<{ id: string; name: string; engine: Engine; run: unknown }[]>;
  stopAll(): Promise<{ stopped: string[] }>;

  cookies(id: string, options?: { expired?: boolean }): Promise<{ cookies: Cookie[]; [k: string]: unknown }>;
  setCookies(id: string, cookies: Cookie[] | string, options?: { replace?: boolean }): Promise<unknown>;

  groups(): Promise<{ id: string; name: string; color: string; [k: string]: unknown }[]>;
  createGroup(name: string, options?: { color?: string }): Promise<{ id: string; name: string }>;
  proxies(): Promise<Record<string, unknown>[]>;
  addProxy(line: string, options?: { name?: string }): Promise<Record<string, unknown>>;
  extensions(): Promise<Record<string, unknown>[]>;

  /** Pass the playwright module (or { chromium, firefox }). */
  connect<B extends { contexts(): C[] }, C = unknown>(
    playwright: { chromium?: { connect(ws: string): Promise<B> }; firefox?: { connect(ws: string): Promise<B> } },
    id: string,
    options?: StartOptions,
  ): Promise<{ browser: B; context: C; profile: Profile }>;
  /** Camouwolf only: opens the profile with its DevTools port and connects. */
  connectPuppeteer<B>(puppeteer: { connect(o: { browserWSEndpoint: string; defaultViewport: null }): Promise<B> }, id: string, options?: StartOptions): Promise<B>;
}
