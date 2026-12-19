/**
 * Recipes (78), their runs, data tables and scheduled tasks (79): types,
 * commands, and how a step reads to a person.
 */
import { invoke } from "@tauri-apps/api/core";
import type { TFunction } from "i18next";
import { type AgentTask, NEW_AGENT_TASK, NO_NOTIFY, type Notify } from "./agent";

/* ------------------------------------------------------------ recipes */

export interface Step {
  id?: string;
  action: Action;
  label?: string;
  optional?: boolean;
  disabled?: boolean;
  timeoutMs?: number;
  [key: string]: unknown;
}

export interface Variable {
  name: string;
  value: string;
  description: string;
  secret: boolean;
}

export interface Recipe {
  id: string;
  name: string;
  description: string;
  variables: Variable[];
  steps: Step[];
  createdAt: string | null;
  updatedAt: string | null;
  lastRunAt: string | null;
}

export const NEW_RECIPE: Recipe = { id: "", name: "", description: "", variables: [], steps: [], createdAt: null, updatedAt: null, lastRunAt: null };

export type FieldKind = "selector" | "text" | "number" | "bool" | "list" | "fields" | "code" | "choice";

export interface FieldSpec {
  key: string;
  kind: FieldKind;
  /** Left empty is fine. */
  optional?: boolean;
  choices?: string[];
  dflt?: unknown;
}

const sel = (optional = false): FieldSpec => ({ key: "selector", kind: "selector", optional });

/** Every action and what it asks for; the order of the add menu. */
export const ACTION_SPECS = {
  navigate: [{ key: "url", kind: "text" }],
  newTab: [{ key: "url", kind: "text", optional: true }],
  switchTab: [
    { key: "index", kind: "number", optional: true, dflt: 0 },
    { key: "urlContains", kind: "text", optional: true },
  ],
  closeTab: [],
  goBack: [],
  goForward: [],
  reload: [],
  click: [sel(), { key: "button", kind: "choice", choices: ["left", "right", "middle"], optional: true }, { key: "clickCount", kind: "number", optional: true, dflt: 1 }],
  fill: [sel(), { key: "value", kind: "text" }],
  type: [sel(), { key: "value", kind: "text" }, { key: "delayMs", kind: "number", optional: true, dflt: 90 }, { key: "clear", kind: "bool", dflt: true }],
  press: [sel(true), { key: "key", kind: "text" }],
  check: [sel()],
  uncheck: [sel()],
  select: [sel(), { key: "values", kind: "list" }],
  hover: [sel()],
  upload: [sel(), { key: "files", kind: "list" }],
  scroll: [sel(true), { key: "dy", kind: "number", optional: true, dflt: 600 }],
  dialog: [
    { key: "accept", kind: "bool", dflt: true },
    { key: "text", kind: "text", optional: true },
  ],
  wait: [
    { key: "ms", kind: "number", dflt: 1000 },
    { key: "maxMs", kind: "number", optional: true },
  ],
  waitFor: [sel(), { key: "state", kind: "choice", choices: ["visible", "hidden", "attached", "detached"], optional: true }],
  waitForUrl: [{ key: "url", kind: "text" }],
  assertVisible: [sel()],
  assertText: [sel(), { key: "text", kind: "text" }, { key: "exact", kind: "bool", dflt: false }],
  assertValue: [sel(), { key: "value", kind: "text" }],
  assertChecked: [sel(), { key: "checked", kind: "bool", dflt: true }],
  assertUrl: [{ key: "url", kind: "text" }],
  stopIf: [sel(true), { key: "urlContains", kind: "text", optional: true }],
  extract: [
    sel(true),
    { key: "multiple", kind: "bool", dflt: false },
    { key: "fields", kind: "fields" },
    { key: "table", kind: "text", optional: true },
    { key: "limit", kind: "number", optional: true, dflt: 500 },
  ],
  setVar: [
    { key: "name", kind: "text" },
    sel(true),
    { key: "attr", kind: "text", optional: true, dflt: "text" },
    { key: "value", kind: "text", optional: true },
  ],
  screenshot: [{ key: "name", kind: "text", optional: true }, sel(true), { key: "fullPage", kind: "bool", dflt: false }],
  evaluate: [
    { key: "script", kind: "code" },
    { key: "name", kind: "text", optional: true },
  ],
} satisfies Record<string, FieldSpec[]>;

export type Action = keyof typeof ACTION_SPECS;

export const ACTION_GROUPS: { id: string; actions: Action[] }[] = [
  { id: "page", actions: ["navigate", "newTab", "switchTab", "closeTab", "goBack", "goForward", "reload"] },
  { id: "input", actions: ["click", "fill", "type", "press", "check", "uncheck", "select", "hover", "upload", "scroll", "dialog"] },
  { id: "wait", actions: ["wait", "waitFor", "waitForUrl"] },
  { id: "check", actions: ["assertVisible", "assertText", "assertValue", "assertChecked", "assertUrl", "stopIf"] },
  { id: "data", actions: ["extract", "setVar", "screenshot", "evaluate"] },
];

/** A new step of this kind with its defaults filled in. */
export function newStep(action: Action): Step {
  const s: Step = { action };
  for (const f of ACTION_SPECS[action] as FieldSpec[]) {
    if (f.kind === "fields") s[f.key] = [{ name: "text", selector: "", attr: "text" }];
    else if (f.kind === "list") s[f.key] = [];
    else if (f.dflt !== undefined && !f.optional) s[f.key] = f.dflt;
    else if (!f.optional) s[f.key] = f.kind === "bool" ? false : "";
  }
  return s;
}

/* ------------------------------------------------------------ reading steps */

const unquote = (s: string) => s.replace(/^"|"[is]?$/g, "").replace(/\\"/g, '"');

/**
 * A locator as a person would say it: `internal:role=button[name="Đăng nhập"i]`
 * reads "button "Đăng nhập"". Plain CSS stays as written.
 */
export function describeSelector(selector: unknown, t: TFunction): string {
  const s = typeof selector === "string" ? selector.trim() : "";
  if (!s) return "";
  return s
    .split(/\s*>>\s*/)
    .map((part) => {
      let m = part.match(/^internal:role=([\w-]+)(?:\[name=(".*"[is]?)\])?/);
      if (m) {
        const role = t(`automation.roles.${m[1]}`, { defaultValue: m[1] });
        return m[2] ? `${role} “${unquote(m[2])}”` : role;
      }
      m = part.match(/^internal:(text|label)=(".*"[is]?)$/);
      if (m) return `${t(`automation.roles.by${m[1] === "text" ? "Text" : "Label"}`)} “${unquote(m[2])}”`;
      m = part.match(/^internal:attr=\[(placeholder|alt|title)=(".*"[is]?)\]$/);
      if (m) return `${t(`automation.roles.by_${m[1]}`)} “${unquote(m[2])}”`;
      m = part.match(/^internal:testid=\[[\w-]+=(".*"[is]?)\]$/);
      if (m) return `test id “${unquote(m[1])}”`;
      if (part === "internal:control=enter-frame") return t("automation.roles.frame");
      m = part.match(/^nth=(-?\d+)$/);
      if (m) return `#${Number(m[1]) + 1}`;
      return part.replace(/^css=/, "");
    })
    .join(" › ");
}

/** One line for a step: its label, or what it does to what. */
export function describeStep(step: Step, t: TFunction): string {
  if (step.label?.trim()) return step.label.trim();
  const target = describeSelector(step.selector, t);
  const v = (x: unknown) => (typeof x === "string" ? x : x == null ? "" : String(x));
  const values = {
    target,
    url: v(step.url),
    value: v(step.value),
    text: v(step.text),
    key: v(step.key),
    name: v(step.name),
    ms: Number(step.ms ?? 0) / 1000,
    maxMs: Number(step.maxMs ?? 0) / 1000,
    index: Number(step.index ?? 0) + 1,
    values: Array.isArray(step.values) ? step.values.join(", ") : "",
    files: Array.isArray(step.files) ? step.files.length : 0,
    fields: Array.isArray(step.fields) ? (step.fields as { name: string }[]).map((f) => f.name).join(", ") : "",
    table: v(step.table),
  };
  let key: string = step.action;
  if (step.action === "wait" && Number(step.maxMs ?? 0) > Number(step.ms ?? 0)) key = "waitRange";
  if (step.action === "switchTab" && step.urlContains) key = "switchTabUrl";
  if ((step.action === "press" || step.action === "scroll" || step.action === "setVar" || step.action === "stopIf") && !target) key = `${step.action}Page`;
  if (step.action === "extract" && step.multiple) key = "extractMany";
  return t(`automation.recipes.say.${key}`, values);
}

/** `{{name}}` occurring in a recipe's steps, so the variables list can offer them. */
export function usedVariables(steps: Step[]): string[] {
  const builtins = new Set(["totp", "now", "date", "time", "timestamp", "uuid", "random", "url", "title", "run.id", "row.index"]);
  const out = new Set<string>();
  const scan = (x: unknown) => {
    if (typeof x === "string") for (const m of x.matchAll(/\{\{\s*([^{}:]+?)\s*(?::[^{}]*)?\}\}/g)) out.add(m[1]);
    else if (Array.isArray(x)) x.forEach(scan);
    else if (x && typeof x === "object") Object.values(x).forEach(scan);
  };
  scan(steps);
  // Values set by steps are not asked of the person either.
  for (const s of steps) if ((s.action === "setVar" || s.action === "evaluate") && typeof s.name === "string") out.delete(s.name);
  for (const s of steps) if (s.action === "extract" && !s.multiple && Array.isArray(s.fields)) for (const f of s.fields as { name: string }[]) out.delete(f.name);
  return [...out].filter((n) => !builtins.has(n) && !n.startsWith("profile."));
}

/** Steps that do things a shared recipe should be looked at for before it runs. */
export function riskySteps(steps: Step[]): Action[] {
  return [...new Set(steps.filter((s) => s.action === "evaluate" || s.action === "upload").map((s) => s.action))];
}

/* ------------------------------------------------------------ runs */

export type DataMode = "byProfile" | "inOrder" | "eachRow";

export interface RunRequest {
  recipeId: string;
  profileIds: string[];
  groupIds: string[];
  tags: string[];
  vars: Record<string, string>;
  dataTable: string;
  dataMode: DataMode;
  concurrency: number;
  headless: boolean;
  keepOpen: boolean;
  retries: number;
  tab: "new" | "current";
  stepDelayMin: number;
  stepDelayMax: number;
  stepTimeoutMs: number;
  outputTable: string;
}

export const NEW_RUN: RunRequest = {
  recipeId: "",
  profileIds: [],
  groupIds: [],
  tags: [],
  vars: {},
  dataTable: "",
  dataMode: "byProfile",
  concurrency: 1,
  headless: false,
  keepOpen: false,
  retries: 0,
  tab: "new",
  stepDelayMin: 300,
  stepDelayMax: 900,
  stepTimeoutMs: 30000,
  outputTable: "",
};

export interface StepResult {
  index: number;
  action: string;
  ok: boolean;
  skipped?: boolean;
  ms: number;
  error?: string;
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
  steps: StepResult[];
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

export interface Progress {
  id: string;
  jobId: string;
  index: number;
  total: number;
  action: string;
  label: string;
}

/* ------------------------------------------------------------ tables */

export interface TableInfo {
  id: string;
  name: string;
  columns: string[];
  rows: number;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface TablePage {
  table: TableInfo;
  total: number;
  rows: [number, Record<string, string>][];
}

/* ------------------------------------------------------------ tasks */

export interface TaskSchedule {
  kind: "manual" | "interval" | "daily" | "once" | "cron" | "startup";
  everyMinutes: number;
  at: string;
  days: number[];
  onceAt: string | null;
  cron: string;
}

export interface Task {
  id: string;
  name: string;
  enabled: boolean;
  kind: "recipe" | "agent";
  run: RunRequest;
  agent: AgentTask;
  notify: Notify;
  schedule: TaskSchedule;
  catchUp: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
  /** runId: a run, or for an agent task its chat. */
  last: { runId: string; state: string; ok: number; failed: number; rows: number; finishedAt: string | null; text: string } | null;
  createdAt: string | null;
  runningRun?: string;
}

export const NEW_TASK: Task = {
  id: "",
  name: "",
  enabled: true,
  kind: "recipe",
  run: NEW_RUN,
  agent: NEW_AGENT_TASK,
  notify: NO_NOTIFY,
  schedule: { kind: "daily", everyMinutes: 60, at: "09:00", days: [], onceAt: null, cron: "0 9 * * 1-5" },
  catchUp: false,
  lastRunAt: null,
  nextRunAt: null,
  last: null,
  createdAt: null,
};

/* ------------------------------------------------------------ commands */

export const recipesApi = {
  list: () => invoke<Recipe[]>("recipes_list"),
  save: (recipe: Recipe) => invoke<Recipe>("recipe_save", { recipe }),
  remove: (id: string) => invoke<void>("recipe_delete", { id }),
  usedBy: (id: string) => invoke<string[]>("recipe_used_by", { id }),
  duplicate: (id: string, name: string) => invoke<Recipe>("recipe_duplicate", { id, name }),
  exportTo: (id: string, path: string) => invoke<void>("recipe_export", { id, path }),
  importFrom: (path: string) => invoke<Recipe>("recipe_import", { path }),
  recordStart: (profileId: string, url: string) => invoke<{ openedHere: boolean; engine: string }>("recipe_record_start", { profileId, url }),
  recordStop: (profileId: string) => invoke<{ steps: Step[]; closed: boolean; restartAdvised: boolean }>("recipe_record_stop", { profileId }),
  recording: () => invoke<string[]>("recipe_recording"),
  probe: (profileId: string, selector: string) => invoke<{ count: number; text: string; url: string }>("recipe_probe", { profileId, selector }),
  run: (request: RunRequest) => invoke<string>("recipe_run", { request }),
  runs: (limit = 100, recipeId?: string) => invoke<Run[]>("runs_list", { limit, recipeId: recipeId ?? null }),
  getRun: (id: string) => invoke<Run>("run_get", { id }),
  cancelRun: (id: string) => invoke<void>("run_cancel", { id }),
  clearRuns: () => invoke<void>("runs_clear"),
};

export const tablesApi = {
  list: () => invoke<TableInfo[]>("tables_list"),
  rows: (key: string, offset: number, limit: number, search = "") => invoke<TablePage>("table_rows", { key, offset, limit, search }),
  create: (name: string, columns: string[]) => invoke<TableInfo>("table_create", { name, columns }),
  rename: (key: string, name: string) => invoke<TableInfo>("table_rename", { key, name }),
  remove: (key: string) => invoke<void>("table_delete", { key }),
  clear: (key: string) => invoke<TableInfo>("table_clear", { key }),
  deleteRows: (key: string, positions: number[]) => invoke<TableInfo>("table_delete_rows", { key, positions }),
  addRow: (key: string) => invoke<TableInfo>("table_add_row", { key }),
  setCell: (key: string, position: number, column: string, value: string) => invoke<TableInfo>("table_set_cell", { key, position, column, value }),
  setColumns: (key: string, columns: string[]) => invoke<TableInfo>("table_set_columns", { key, columns }),
  importCsv: (path: string, name: string) => invoke<TableInfo>("table_import_csv", { path, name }),
  exportTo: (key: string, path: string, format: "csv" | "json" | "jsonl") => invoke<number>("table_export", { key, path, format }),
};

export const tasksApi = {
  list: () => invoke<{ tasks: Task[] }>("tasks_list"),
  save: (task: Task) => invoke<Task>("task_save", { task }),
  remove: (id: string) => invoke<void>("task_delete", { id }),
  setEnabled: (id: string, enabled: boolean) => invoke<void>("task_set_enabled", { id, enabled }),
  run: (id: string) => invoke<string>("task_run", { id }),
  stop: (id: string) => invoke<void>("task_stop", { id }),
  cronPreview: (line: string) => invoke<{ ok: boolean; times?: string[]; error?: string }>("cron_preview", { line }),
};
