/**
 * Recipes (78): record what a person does in a profile, edit the steps, try
 * them on a test profile, and run them in many profiles.
 */
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Circle,
  Copy,
  Download,
  FileUp,
  ListPlus,
  Loader2,
  MoreHorizontal,
  Play,
  Plus,
  Save,
  Search,
  Square,
  Trash2,
  Wand2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm, askText } from "@/components/Prompt";
import { useProfileList } from "@/components/cookies/ProfilePickers";
import { Badge, Button, Card, Checkbox, cx, EmptyState, IconButton, Input, MenuButton, type MenuItem, Select, Textarea } from "@/components/ui";
import { on } from "@/lib/ipc";
import { closeProfiles, errorText, formatDateTime } from "@/lib/profiles";
import {
  ACTION_GROUPS,
  type Action,
  describeSelector,
  describeStep,
  NEW_RECIPE,
  NEW_RUN,
  newStep,
  type Progress,
  type Recipe,
  recipesApi,
  riskySteps,
  type Run,
  type RunRequest,
  type Step,
  type StepResult,
  usedVariables,
} from "@/lib/recipes";
import { useApp } from "@/lib/store";
import { RunDialog } from "./RunOptions";
import { StepEditor } from "./StepEditor";

const BUILTINS = ["profile.name", "profile.id", "profile.notes", "profile.group", "profile.tags", "totp", "date", "time", "now", "timestamp", "random:1-100", "uuid", "url", "title", "row.index"];
const GROUP_COLOR: Record<string, string> = { page: "#0ea5e9", input: "#6d5efc", wait: "#64748b", check: "#f59e0b", data: "#10b981" };
const groupOf = (a: string) => ACTION_GROUPS.find((g) => (g.actions as string[]).includes(a))?.id ?? "page";

/** Survives leaving the page: a recording goes on in the browser meanwhile. */
let recordingState: { profileId: string; recipeId: string; base: number } | null = null;
let lastRecipe: string | null = null;
let testProfileMemo: string | null = localStorage.getItem("recipes.testProfile");

const fold = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D");

/** A variable name from what a value was typed into: "Mật khẩu" → mat_khau. */
function varName(step: Step, key: string, taken: string[], t: (k: string) => string): string {
  const said = describeSelector(step.selector, t as never).match(/“([^”]+)”/)?.[1] ?? (key === "url" ? "url" : "value");
  const base =
    fold(said)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 30) || "value";
  let name = /^[0-9]/.test(base) ? `v_${base}` : base;
  let n = 2;
  while (taken.includes(name)) name = `${base}_${n++}`;
  return name;
}

export function RecipesView({ onShowRuns, onSchedule }: { onShowRuns: () => void; onSchedule: (r: RunRequest) => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const profiles = useProfileList();
  const [list, setList] = useState<Recipe[] | null>(null);
  const [q, setQ] = useState("");
  const [draft, setDraft] = useState<Recipe | null>(null);
  const [dirty, setDirty] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [testProfile, setTestProfileState] = useState<string | null>(testProfileMemo);
  const [recording, setRecording] = useState(recordingState);
  const [testRun, setTestRun] = useState<{ runId: string; profileId: string } | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [results, setResults] = useState<StepResult[] | null>(null);
  const [runFor, setRunFor] = useState<Recipe | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const setTestProfile = (id: string | null) => {
    testProfileMemo = id;
    if (id) localStorage.setItem("recipes.testProfile", id);
    setTestProfileState(id);
  };

  const load = useCallback(async () => {
    try {
      const all = await recipesApi.list();
      setList(all);
      return all;
    } catch (e) {
      toast("error", errorText(e));
      return [];
    }
  }, [toast]);

  const pick = useCallback((r: Recipe | null) => {
    setDraft(r ? structuredClone(r) : null);
    lastRecipe = r?.id ?? null;
    setDirty(false);
    setOpen(null);
    setResults(null);
    setProgress(null);
  }, []);

  useEffect(() => {
    void load().then((all) => {
      const want = recordingState?.recipeId ?? lastRecipe;
      pick(all.find((r) => r.id === want) ?? all[0] ?? null);
    });
    const sub = on("recipes://changed", () => void load());
    return () => void sub.then((f) => f());
  }, [load, pick]);

  const edit = (f: (r: Recipe) => Recipe) => {
    setDraft((d) => (d ? f(d) : d));
    setDirty(true);
  };
  const setSteps = (f: (s: Step[]) => Step[]) => edit((r) => ({ ...r, steps: f(r.steps) }));

  /* ---------------------------------------------- live events */

  useEffect(() => {
    const subs = [
      on<{ type?: string; id?: string; op?: string; index?: number; step?: Step } & Partial<Progress>>("engine://event", (e) => {
        if (e.type === "recipe-record" && recordingState && e.id === recordingState.profileId) {
          const at = recordingState.base + (e.index ?? 0);
          if (e.op === "add" && e.step) setSteps((s) => [...s.slice(0, at), e.step as Step, ...s.slice(at)]);
          else if (e.op === "update" && e.step) setSteps((s) => s.map((x, i) => (i === at ? (e.step as Step) : x)));
          else if (e.op === "ended") void stopRecording();
        }
        if (e.type === "recipe-progress" && testRunRef.current && e.jobId === `run:${testRunRef.current.runId}:${testRunRef.current.profileId}`) setProgress(e.index ?? null);
      }),
      on<{ id: string }>("runs://changed", (e) => {
        const tr = testRunRef.current;
        if (!tr || e.id !== tr.runId) return;
        void recipesApi.getRun(tr.runId).then((run: Run) => {
          if (run.state === "running") return;
          const p = run.profiles[0];
          setResults(p?.steps ?? []);
          setProgress(null);
          setTestRun(null);
          if (p?.ok) toast("success", t("automation.recipes.testOk"));
          else if (p && !p.cancelled) toast("error", errorText(p.error ?? "failed"));
        });
      }),
    ];
    return () => subs.forEach((s) => void s.then((f) => f()));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const testRunRef = useRef(testRun);
  testRunRef.current = testRun;

  /* ---------------------------------------------- actions */

  const saveDraft = async (): Promise<Recipe | null> => {
    const d = draftRef.current;
    if (!d) return null;
    try {
      const saved = await recipesApi.save(d);
      setDraft(saved);
      lastRecipe = saved.id;
      setDirty(false);
      await load();
      return saved;
    } catch (e) {
      toast("error", errorText(e));
      return null;
    }
  };

  const switchTo = async (r: Recipe | null) => {
    if (dirty && !(await askConfirm(t("automation.recipes.discardTitle"), t("automation.recipes.discardBody"), { confirmLabel: t("automation.recipes.discard"), danger: true }))) return;
    pick(r);
  };

  const create = async () => {
    const name = await askText(t("automation.recipes.newTitle"), { placeholder: t("automation.recipes.namePlaceholder") });
    if (!name?.trim()) return;
    try {
      const r = await recipesApi.save({ ...NEW_RECIPE, name: name.trim() });
      await load();
      pick(r);
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const importFile = async () => {
    const path = await openDialog({ multiple: false, filters: [{ name: "Recipe", extensions: ["json"] }] });
    if (typeof path !== "string") return;
    try {
      const r = await recipesApi.importFrom(path);
      await load();
      pick(r);
      const risky = riskySteps(r.steps);
      if (risky.length) toast("info", t("automation.recipes.importRisky", { actions: risky.map((a) => t(`automation.recipes.action.${a}`)).join(", ") }));
      else toast("success", t("automation.recipes.imported", { name: r.name }));
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const exportFile = async (r: Recipe) => {
    const path = await saveDialog({ defaultPath: `${fold(r.name).replace(/[^\w-]+/g, "-")}.recipe.json`, filters: [{ name: "Recipe", extensions: ["json"] }] });
    if (!path) return;
    try {
      await recipesApi.exportTo(r.id, path);
      toast("success", t("automation.recipes.exported"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const remove = async (r: Recipe) => {
    const used = await recipesApi.usedBy(r.id).catch(() => [] as string[]);
    const body = used.length ? t("automation.recipes.deleteUsed", { tasks: used.join(", ") }) : undefined;
    if (!(await askConfirm(t("automation.recipes.deleteTitle", { name: r.name }), body, { danger: true, confirmLabel: t("common.delete") }))) return;
    try {
      await recipesApi.remove(r.id);
      const all = await load();
      pick(all[0] ?? null);
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const startRecording = async () => {
    if (!draft || !testProfile) return;
    let url = "";
    if (!draft.steps.length) {
      const typed = await askText(t("automation.recipes.recordUrlTitle"), { placeholder: "https://", body: t("automation.recipes.recordUrlBody"), allowEmpty: true });
      if (typed === null) return;
      url = typed.trim();
    }
    try {
      const r = await recipesApi.recordStart(testProfile, url);
      recordingState = { profileId: testProfile, recipeId: draft.id, base: draft.steps.length };
      setRecording(recordingState);
      toast("info", r.engine === "camouwolf" ? t("automation.recipes.recordingWolf") : t("automation.recipes.recording"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  async function stopRecording() {
    const rec = recordingState;
    if (!rec) return;
    recordingState = null;
    setRecording(null);
    try {
      const r = await recipesApi.recordStop(rec.profileId);
      // The engine's list is the whole recording: it replaces what came live.
      setSteps((s) => [...s.slice(0, rec.base), ...r.steps]);
      toast("success", t("automation.recipes.recorded", { count: r.steps.length }));
      if (r.restartAdvised && (await askConfirm(t("automation.recipes.restartTitle"), t("automation.recipes.restartBody"), { confirmLabel: t("automation.recipes.closeNow") })))
        await closeProfiles([rec.profileId]);
    } catch (e) {
      toast("error", errorText(e));
    }
  }

  const testNow = async () => {
    if (!testProfile) return;
    const saved = dirty ? await saveDraft() : draft;
    if (!saved) return;
    setResults(null);
    try {
      const req: RunRequest = { ...NEW_RUN, recipeId: saved.id, profileIds: [testProfile], keepOpen: true, tab: "current", stepDelayMin: 150, stepDelayMax: 400 };
      const runId = await recipesApi.run(req);
      setTestRun({ runId, profileId: testProfile });
      setProgress(0);
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const makeVariable = async (index: number, key: string, value: string) => {
    if (!draft) return;
    const step = draft.steps[index];
    const suggested = varName(
      step,
      key,
      draft.variables.map((v) => v.name),
      t,
    );
    const name = await askText(t("automation.recipes.makeVarTitle"), { initial: suggested, body: t("automation.recipes.makeVarBody", { value }) });
    if (!name?.trim()) return;
    const n = name.trim();
    const secret = /pass|mat_khau|pw|otp|token|secret/i.test(n) || /password|mật khẩu/i.test(String(step.selector ?? ""));
    edit((r) => ({
      ...r,
      steps: r.steps.map((s, i) => (i === index ? { ...s, [key]: `{{${n}}}` } : s)),
      variables: r.variables.some((v) => v.name === n) ? r.variables : [...r.variables, { name: n, value, description: "", secret }],
    }));
  };

  const addStep = (action: Action) => {
    const step = newStep(action);
    const at = open ? (draft?.steps.findIndex((s) => s.id === open) ?? -1) + 1 : (draft?.steps.length ?? 0);
    const id = crypto.randomUUID();
    setSteps((s) => [...s.slice(0, at), { ...step, id }, ...s.slice(at)]);
    setOpen(id);
  };

  const addMenu: MenuItem[] = ACTION_GROUPS.map((g) => ({
    label: t(`automation.recipes.group.${g.id}`),
    icon: <Circle size={9} fill={GROUP_COLOR[g.id]} stroke="none" />,
    items: g.actions.map((a) => ({ label: t(`automation.recipes.action.${a}`), onSelect: () => addStep(a) })),
  }));

  const shown = useMemo(() => {
    const f = fold(q.trim().toLowerCase());
    return (list ?? []).filter((r) => !f || fold(r.name.toLowerCase()).includes(f));
  }, [list, q]);

  const missingVars = draft ? usedVariables(draft.steps).filter((n) => !draft.variables.some((v) => v.name === n)) : [];
  const testable = profiles.find((p) => p.id === testProfile);
  const isRecording = !!recording && recording.recipeId === draft?.id;

  /* ---------------------------------------------- render */

  if (list && !list.length) {
    return (
      <div className="flex min-w-0 flex-1 flex-col">
        <EmptyState
          icon={<Wand2 size={26} />}
          title={t("automation.recipes.emptyTitle")}
          body={t("automation.recipes.emptyBody")}
          action={
            <div className="flex gap-2">
              <Button variant="primary" onClick={() => void create()}>
                <Plus size={14} />
                {t("automation.recipes.new")}
              </Button>
              <Button onClick={() => void importFile()}>
                <FileUp size={14} />
                {t("automation.recipes.import")}
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <aside className="flex w-64 shrink-0 flex-col border-r border-line">
        <div className="flex items-center gap-1 p-3">
          <div className="relative min-w-0 flex-1">
            <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
            <Input className="h-8 w-full pl-7" value={q} placeholder={t("automation.recipes.search")} onChange={(e) => setQ(e.target.value)} />
          </div>
          <IconButton label={t("automation.recipes.new")} onClick={() => void create()}>
            <Plus size={15} />
          </IconButton>
          <IconButton label={t("automation.recipes.import")} onClick={() => void importFile()}>
            <FileUp size={15} />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {shown.map((r) => (
            <button
              key={r.id}
              type="button"
              onClick={() => r.id !== draft?.id && void switchTo(r)}
              className={cx("mb-0.5 w-full rounded-lg px-3 py-2 text-left", r.id === draft?.id ? "bg-accent/10" : "hover:bg-panel-2")}
            >
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-sm font-medium">{r.name}</span>
                {recording?.recipeId === r.id && <span className="h-2 w-2 animate-pulse rounded-full bg-danger" />}
              </div>
              <div className="truncate text-xs text-muted">
                {t("automation.recipes.stepCount", { count: r.steps.length })}
                {r.lastRunAt ? ` · ${formatDateTime(r.lastRunAt)}` : ""}
              </div>
            </button>
          ))}
        </div>
      </aside>

      {draft ? (
        <div className="min-w-0 flex-1 overflow-y-auto">
          <div className="sticky top-0 z-10 border-b border-line bg-bg/95 px-6 py-3 backdrop-blur">
            <div className="flex flex-wrap items-center gap-2">
              <Input className="h-9 min-w-48 flex-1 text-base font-semibold" value={draft.name} onChange={(e) => edit((r) => ({ ...r, name: e.target.value }))} />
              <Button variant={dirty ? "primary" : "secondary"} disabled={!dirty} onClick={() => void saveDraft()}>
                <Save size={14} />
                {t("common.save")}
              </Button>
              <Button
                disabled={!draft.id || !draft.steps.length || isRecording}
                onClick={async () => {
                  const saved = dirty ? await saveDraft() : draft;
                  if (saved) setRunFor(saved);
                }}
              >
                <Play size={14} />
                {t("automation.recipes.runMany")}
              </Button>
              <MenuButton
                label={t("common.more")}
                items={[
                  {
                    label: t("automation.recipes.duplicate"),
                    icon: <Copy size={14} />,
                    disabled: !draft.id,
                    onSelect: () =>
                      void recipesApi.duplicate(draft.id, "").then(
                        async (r) => {
                          await load();
                          pick(r);
                        },
                        (e) => toast("error", errorText(e)),
                      ),
                  },
                  { label: t("automation.recipes.export"), icon: <Download size={14} />, disabled: !draft.id, onSelect: () => void exportFile(draft) },
                  { label: t("automation.recipes.history"), icon: <ListPlus size={14} />, onSelect: onShowRuns },
                  { separator: true },
                  { label: t("common.delete"), icon: <Trash2 size={14} />, danger: true, onSelect: () => void remove(draft) },
                ]}
              >
                <MoreHorizontal size={16} />
              </MenuButton>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
              <span className="text-xs text-muted">{t("automation.recipes.testProfile")}</span>
              <Select
                className="h-8 w-56"
                value={testProfile ?? ""}
                onChange={(v) => setTestProfile(v || null)}
                options={[
                  { value: "", label: t("automation.recipes.pickProfile") },
                  ...profiles.map((p) => ({ value: p.id, label: `${p.run?.state === "running" ? "● " : ""}${p.name}` })),
                ]}
              />
              {isRecording ? (
                <Button size="sm" variant="danger" onClick={() => void stopRecording()}>
                  <Square size={12} />
                  {t("automation.recipes.stopRecording")}
                </Button>
              ) : (
                <Button size="sm" disabled={!testProfile || !draft.id || !!recording || !!testRun} onClick={() => void startRecording()}>
                  <Circle size={11} className="text-danger" fill="currentColor" />
                  {t("automation.recipes.record")}
                </Button>
              )}
              {testRun ? (
                <Button size="sm" variant="danger" onClick={() => void recipesApi.cancelRun(testRun.runId).catch((e) => toast("error", errorText(e)))}>
                  <Square size={12} />
                  {t("automation.recipes.stopTest")}
                </Button>
              ) : (
                <Button size="sm" disabled={!testProfile || !draft.steps.length || !!recording} onClick={() => void testNow()}>
                  <Play size={12} />
                  {t("automation.recipes.test")}
                </Button>
              )}
              {testable?.engine === "camouwolf" && !isRecording && <span className="text-xs text-muted">{t("automation.recipes.wolfNote")}</span>}
            </div>
            {isRecording && (
              <div className="mt-2 flex items-center gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-xs">
                <span className="h-2 w-2 animate-pulse rounded-full bg-danger" />
                {t("automation.recipes.recordingBanner", { name: profiles.find((p) => p.id === recording?.profileId)?.name ?? "" })}
              </div>
            )}
          </div>

          <div className="space-y-4 px-6 py-4">
            <Textarea
              className="h-14 w-full text-sm"
              value={draft.description}
              placeholder={t("automation.recipes.descriptionHint")}
              onChange={(e) => edit((r) => ({ ...r, description: e.target.value }))}
            />

            <Card className="p-4">
              <div className="mb-2 flex items-center gap-2">
                <h2 className="mr-auto text-sm font-semibold">{t("automation.recipes.variables")}</h2>
                <Button size="sm" variant="ghost" onClick={() => edit((r) => ({ ...r, variables: [...r.variables, { name: `var${r.variables.length + 1}`, value: "", description: "", secret: false }] }))}>
                  <Plus size={12} />
                  {t("automation.recipes.addVariable")}
                </Button>
              </div>
              {draft.variables.length ? (
                <div className="space-y-1.5">
                  {draft.variables.map((v, i) => {
                    const patch = (p: Partial<typeof v>) => edit((r) => ({ ...r, variables: r.variables.map((x, k) => (k === i ? { ...x, ...p } : x)) }));
                    return (
                      <div key={i} className="flex items-center gap-2">
                        <Input className="w-36 font-mono text-xs" value={v.name} onChange={(e) => patch({ name: e.target.value })} />
                        <Input
                          type={v.secret ? "password" : "text"}
                          className="w-48"
                          value={v.value}
                          placeholder={t("automation.recipes.varDefault")}
                          onChange={(e) => patch({ value: e.target.value })}
                        />
                        <Input className="min-w-0 flex-1" value={v.description} placeholder={t("automation.recipes.varDescription")} onChange={(e) => patch({ description: e.target.value })} />
                        <Checkbox checked={v.secret} onChange={(secret) => patch({ secret })} label={t("automation.recipes.varSecret")} />
                        <IconButton label={t("common.delete")} onClick={() => edit((r) => ({ ...r, variables: r.variables.filter((_, k) => k !== i) }))}>
                          <Trash2 size={14} />
                        </IconButton>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-xs text-muted">{t("automation.recipes.noVariables")}</p>
              )}
              {missingVars.length > 0 && (
                <div className="mt-2 flex flex-wrap items-center gap-1 text-xs text-warning">
                  {t("automation.recipes.missingVars")}
                  {missingVars.map((n) => (
                    <Button key={n} size="sm" variant="ghost" onClick={() => edit((r) => ({ ...r, variables: [...r.variables, { name: n, value: "", description: "", secret: false }] }))}>
                      <Plus size={11} />
                      {`{{${n}}}`}
                    </Button>
                  ))}
                </div>
              )}
              <div className="mt-2 flex flex-wrap items-center gap-1 text-xs text-muted">
                {t("automation.recipes.builtins")}
                {BUILTINS.map((b) => (
                  <code key={b} className="rounded bg-panel-2 px-1 py-0.5 select-text">{`{{${b}}}`}</code>
                ))}
                <span className="w-full">{t("automation.recipes.builtinsTail", { totp: "{{totp}}", totpLabel: "{{totp:…}}" })}</span>
              </div>
            </Card>

            <div>
              <div className="mb-2 flex items-center gap-2">
                <h2 className="mr-auto text-sm font-semibold">{t("automation.recipes.steps", { count: draft.steps.length })}</h2>
                <MenuButton label={t("automation.recipes.addStep")} items={addMenu}>
                  <span className="inline-flex h-7 items-center gap-1 rounded-lg border border-line bg-panel px-2.5 text-xs hover:bg-panel-2">
                    <Plus size={13} />
                    {t("automation.recipes.addStep")}
                  </span>
                </MenuButton>
              </div>
              {draft.steps.length ? (
                <div className="divide-y divide-line rounded-lg border border-line">
                  {draft.steps.map((s, i) => {
                    const id = s.id ?? String(i);
                    const expanded = open === id;
                    const res = results?.find((r) => r.index === i);
                    const live = progress === i && !!testRun;
                    return (
                      <div key={id} className={cx(s.disabled && "opacity-50", live && "bg-accent/5")}>
                        <div className="flex items-center gap-2 px-3 py-1.5">
                          <span className="w-6 shrink-0 text-right text-xs text-muted tabular-nums">{i + 1}</span>
                          <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: GROUP_COLOR[groupOf(s.action)] }} />
                          <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => setOpen(expanded ? null : id)}>
                            <ChevronRight size={13} className={cx("shrink-0 text-muted transition-transform", expanded && "rotate-90")} />
                            <span className="min-w-0 truncate text-sm">{describeStep(s, t)}</span>
                          </button>
                          {s.optional && <Badge>{t("automation.recipes.optionalBadge")}</Badge>}
                          {live && <Loader2 size={14} className="animate-spin text-accent" />}
                          {res && !live && (res.skipped ? <span className="text-xs text-muted">—</span> : res.ok ? <Check size={14} className="text-success" /> : <X size={14} className="text-danger" />)}
                          <IconButton label={t("automation.recipes.up")} disabled={i === 0} onClick={() => setSteps((l) => l.map((x, k) => (k === i - 1 ? l[i] : k === i ? l[i - 1] : x)))}>
                            <ArrowUp size={13} />
                          </IconButton>
                          <IconButton
                            label={t("automation.recipes.down")}
                            disabled={i === draft.steps.length - 1}
                            onClick={() => setSteps((l) => l.map((x, k) => (k === i + 1 ? l[i] : k === i ? l[i + 1] : x)))}
                          >
                            <ArrowDown size={13} />
                          </IconButton>
                          <IconButton label={t("automation.recipes.duplicateStep")} onClick={() => setSteps((l) => [...l.slice(0, i + 1), { ...structuredClone(s), id: crypto.randomUUID() }, ...l.slice(i + 1)])}>
                            <Copy size={13} />
                          </IconButton>
                          <IconButton label={t("common.delete")} onClick={() => setSteps((l) => l.filter((_, k) => k !== i))}>
                            <Trash2 size={13} />
                          </IconButton>
                        </div>
                        {res && !res.ok && !res.skipped && res.error && <div className="px-12 pb-1.5 text-xs text-danger">{res.error}</div>}
                        {expanded && (
                          <div className="border-t border-line bg-panel-2/40 px-12 py-3">
                            <div className="mb-2 text-xs font-medium text-muted">{t(`automation.recipes.action.${s.action}`)}</div>
                            <StepEditor
                              step={s}
                              testProfile={testable?.run?.state === "running" ? testProfile : null}
                              onChange={(n) => setSteps((l) => l.map((x, k) => (k === i ? n : x)))}
                              onMakeVariable={(key, value) => void makeVariable(i, key, value)}
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-line p-6 text-center text-sm text-muted">{t("automation.recipes.noSteps")}</div>
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1" />
      )}
      {runFor && (
        <RunDialog
          recipe={runFor}
          onClose={() => setRunFor(null)}
          onStarted={() => onShowRuns()}
          onSchedule={(r) => {
            setRunFor(null);
            onSchedule(r);
          }}
        />
      )}
    </div>
  );
}
