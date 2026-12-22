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
  /** Answers once every profile is down; `failed` lists those that did not close. */
  stopAll(): Promise<{ stopped: string[]; failed: { id: string; error: string }[] }>;

  cookies(id: string, options?: { expired?: boolean }): Promise<{ cookies: Cookie[]; [k: string]: unknown }>;
  setCookies(id: string, cookies: Cookie[] | string, options?: { replace?: boolean }): Promise<unknown>;

  groups(): Promise<{ id: string; name: string; color: string; [k: string]: unknown }[]>;
  createGroup(name: string, options?: { color?: string }): Promise<{ id: string; name: string }>;
  proxies(): Promise<Record<string, unknown>[]>;
  addProxy(line: string, options?: { name?: string }): Promise<Record<string, unknown>>;
  extensions(): Promise<Record<string, unknown>[]>;

  recipes(): Promise<RecipeSummary[]>;
  recipe(recipe: string): Promise<Recipe>;
  createRecipe(recipe: Partial<Recipe> | { format: "camou-recipe"; version: number; recipe: Partial<Recipe> }): Promise<Recipe>;
  updateRecipe(recipe: string, patch: Partial<Pick<Recipe, "name" | "description" | "variables" | "steps">>): Promise<Recipe>;
  deleteRecipe(recipe: string): Promise<{ deleted: string }>;
  runRecipe(recipe: string, options?: RunOptions & { wait?: boolean; poll?: number }): Promise<Run>;
  runs(options?: { recipe?: string; limit?: number }): Promise<Run[]>;
  run(id: string, options?: { wait?: number }): Promise<Run>;
  waitRun(id: string, options?: { poll?: number }): Promise<Run>;
  cancelRun(id: string): Promise<{ cancelled: string }>;

  tables(): Promise<TableInfo[]>;
  tableRows(table: string, options?: { offset?: number; limit?: number; search?: string }): Promise<Record<string, string>[]>;
  appendRows(table: string, rows: Record<string, unknown>[]): Promise<{ table: TableInfo; added: number }>;
  deleteTable(table: string): Promise<{ deleted: string }>;

  tasks(): Promise<Record<string, unknown>[]>;
  /** A recipe task: its run. An AI agent task: the chat it started. */
  runTask(id: string): Promise<Run | { started: true; kind: "agent"; taskId: string; chatId: string }>;

  /** Pass the playwright module (or { chromium, firefox }). */
  connect<B extends { contexts(): C[] }, C = unknown>(
    playwright: { chromium?: { connect(ws: string): Promise<B> }; firefox?: { connect(ws: string): Promise<B> } },
    id: string,
    options?: StartOptions,
  ): Promise<{ browser: B; context: C; profile: Profile }>;
  /** Camouwolf only: opens the profile with its DevTools port and connects. */
  connectPuppeteer<B>(puppeteer: { connect(o: { browserWSEndpoint: string; defaultViewport: null }): Promise<B> }, id: string, options?: StartOptions): Promise<B>;
}

export interface RecipeStep {
  action: string;
  [key: string]: unknown;
}

export interface RecipeVariable {
  name: string;
  value: string;
  description: string;
  secret: boolean;
}

export interface Recipe {
  id: string;
  name: string;
  description: string;
  variables: RecipeVariable[];
  steps: RecipeStep[];
  createdAt: string | null;
  updatedAt: string | null;
  lastRunAt: string | null;
}

export interface RecipeSummary extends Omit<Recipe, "steps" | "createdAt"> {
  steps: number;
}

export interface RunOptions {
  /** Profile ids or names. */
  profiles?: string[];
  /** Group ids or names. */
  groups?: string[];
  tags?: string[];
  vars?: Record<string, string>;
  dataTable?: string;
  dataMode?: "byProfile" | "inOrder" | "eachRow";
  concurrency?: number;
  headless?: boolean;
  keepOpen?: boolean;
  retries?: number;
  tab?: "new" | "current";
  stepDelayMin?: number;
  stepDelayMax?: number;
  stepTimeoutMs?: number;
  outputTable?: string;
}

export interface ProfileRun {
  profileId: string;
  profileName: string;
  state: "waiting" | "opening" | "running" | "closing" | "done";
  ok: boolean | null;
  error: string | null;
  failedStep: number | null;
  stoppedAt: number | null;
  passes: number;
  attempts: number;
  rows: number;
  steps: { index: number; action: string; ok: boolean; skipped?: boolean; ms: number; error?: string }[];
  screenshots: string[];
  url: string;
  cancelled: boolean;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface Run {
  id: string;
  recipeId: string;
  recipeName: string;
  source: "manual" | "schedule" | "startup" | "api";
  taskId: string | null;
  taskName: string;
  state: "running" | "done" | "cancelled";
  profiles: ProfileRun[];
  ok: number;
  failed: number;
  rows: number;
  tables: string[];
  startedAt: string | null;
  finishedAt: string | null;
}

export interface TableInfo {
  id: string;
  name: string;
  columns: string[];
  rows: number;
  createdAt: string | null;
  updatedAt: string | null;
}

