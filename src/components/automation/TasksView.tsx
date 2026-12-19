/**
 * Scheduled tasks (79): a recipe run that starts by itself — every so often,
 * at set times, once, on a cron line, or when the app opens.
 */
import { CalendarClock, Pencil, Play, Plus, Square, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm } from "@/components/Prompt";
import { Badge, Button, Card, Checkbox, cx, Dialog, EmptyState, IconButton, Input, Segmented, Select, Switch } from "@/components/ui";
import { on } from "@/lib/ipc";
import { errorText, formatDateTime } from "@/lib/profiles";
import { NEW_TASK, type Recipe, recipesApi, type RunRequest, type Task, type TaskSchedule, tasksApi } from "@/lib/recipes";
import { useApp } from "@/lib/store";
import { RunOptions } from "./RunOptions";

const pad = (n: number) => String(n).padStart(2, "0");
/** An ISO time as the value of a datetime-local field, and back. */
const toLocalInput = (iso: string | null) => {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export function TasksView({ prefill, onPrefillUsed, onShowRuns }: { prefill: RunRequest | null; onPrefillUsed: () => void; onShowRuns: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [recipes, setRecipes] = useState<Recipe[]>([]);
  const [editing, setEditing] = useState<Task | null>(null);

  const load = useCallback(async () => {
    try {
      const [l, r] = await Promise.all([tasksApi.list(), recipesApi.list()]);
      setTasks(l.tasks);
      setRecipes(r);
    } catch (e) {
      toast("error", errorText(e));
    }
  }, [toast]);

  useEffect(() => {
    void load();
    const subs = [on("tasks://changed", () => void load()), on("recipes://changed", () => void load())];
    return () => subs.forEach((s) => void s.then((f) => f()));
  }, [load]);

  useEffect(() => {
    if (!prefill) return;
    const recipe = recipes.find((r) => r.id === prefill.recipeId);
    if (!recipe && recipes.length === 0) return;
    setEditing({ ...NEW_TASK, name: recipe?.name ?? "", run: prefill });
    onPrefillUsed();
  }, [prefill, recipes, onPrefillUsed]);

  const act = async (run: () => Promise<unknown>) => {
    try {
      await run();
      await load();
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const schedText = (s: TaskSchedule) => {
    switch (s.kind) {
      case "interval":
        return s.everyMinutes % 60 === 0 ? t("cookies.robot.everyHours", { count: s.everyMinutes / 60 }) : t("cookies.robot.everyMinutes", { count: s.everyMinutes });
      case "daily": {
        const days = s.days.length && s.days.length < 7 ? s.days.map((d) => t(`cookies.robot.day${d}`)).join(", ") : t("cookies.robot.everyDay");
        return t("cookies.robot.dailyAt", { at: s.at, days });
      }
      case "once":
        return t("automation.tasks.onceAt", { at: formatDateTime(s.onceAt) });
      case "cron":
        return `cron: ${s.cron}`;
      case "startup":
        return t("automation.tasks.atStartup");
      default:
        return t("cookies.robot.manual");
    }
  };

  const fresh = () => setEditing({ ...NEW_TASK, name: t("automation.tasks.defaultName"), run: { ...NEW_TASK.run, recipeId: recipes[0]?.id ?? "" } });

  if (tasks && !tasks.length && !editing) {
    return (
      <div className="flex min-w-0 flex-1 flex-col">
        <EmptyState
          icon={<CalendarClock size={26} />}
          title={t("automation.tasks.emptyTitle")}
          body={recipes.length ? t("automation.tasks.emptyBody") : t("automation.tasks.needRecipe")}
          action={
            <Button variant="primary" disabled={!recipes.length} onClick={fresh}>
              <Plus size={14} />
              {t("automation.tasks.new")}
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="flex items-center gap-2 px-6 pt-4">
        <p className="mr-auto max-w-2xl text-xs text-muted">{t("automation.tasks.explain")}</p>
        <Button size="sm" variant="primary" disabled={!recipes.length} onClick={fresh}>
          <Plus size={14} />
          {t("automation.tasks.new")}
        </Button>
      </div>
      <div className="grid gap-3 p-6 pt-3 xl:grid-cols-2">
        {tasks?.map((task) => {
          const recipe = recipes.find((r) => r.id === task.run.recipeId);
          const last = task.last;
          return (
            <Card key={task.id} className="p-4">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-semibold">{task.name}</span>
                    {task.runningRun && <Badge color="#6d5efc">{t("automation.tasks.running")}</Badge>}
                  </div>
                  <div className="mt-0.5 text-xs text-muted">
                    {recipe ? recipe.name : <span className="text-danger">{t("automation.tasks.recipeMissing")}</span>} · {schedText(task.schedule)}
                  </div>
                </div>
                <Switch checked={task.enabled} label={t("cookies.robot.enabled")} onChange={(v) => void act(() => tasksApi.setEnabled(task.id, v))} />
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2 text-xs">
                <div>
                  <div className="text-muted">{t("cookies.robot.next")}</div>
                  <div>{task.enabled && task.nextRunAt ? formatDateTime(task.nextRunAt) : task.enabled && task.schedule.kind === "startup" ? t("automation.tasks.atStartup") : "—"}</div>
                </div>
                <div>
                  <div className="text-muted">{t("cookies.robot.last")}</div>
                  <div className={cx(last && (last.failed > 0 || last.state.startsWith("error")) && "text-danger")}>
                    {last?.finishedAt
                      ? last.state.startsWith("error")
                        ? errorText(last.state.slice(7))
                        : `${formatDateTime(last.finishedAt)} · ${t("automation.tasks.lastResult", { ok: last.ok, failed: last.failed, rows: last.rows })}`
                      : "—"}
                  </div>
                </div>
              </div>
              <div className="mt-3 flex gap-2">
                {task.runningRun ? (
                  <Button size="sm" variant="danger" onClick={() => void act(() => tasksApi.stop(task.id))}>
                    <Square size={13} />
                    {t("cookies.robot.stop")}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={!recipe}
                    onClick={() =>
                      void act(async () => {
                        await tasksApi.run(task.id);
                        onShowRuns();
                      })
                    }
                  >
                    <Play size={13} />
                    {t("cookies.robot.runNow")}
                  </Button>
                )}
                <Button size="sm" onClick={() => setEditing(task)}>
                  <Pencil size={13} />
                  {t("common.edit")}
                </Button>
                <IconButton
                  label={t("common.delete")}
                  className="ml-auto"
                  onClick={async () => {
                    if (await askConfirm(t("cookies.robot.deleteTitle", { name: task.name }), undefined, { danger: true, confirmLabel: t("common.delete") }))
                      await act(() => tasksApi.remove(task.id));
                  }}
                >
                  <Trash2 size={15} />
                </IconButton>
              </div>
            </Card>
          );
        })}
      </div>
      {editing && <TaskDialog task={editing} recipes={recipes} onClose={() => setEditing(null)} onSaved={() => void load()} />}
    </div>
  );
}

function TaskDialog({ task, recipes, onClose, onSaved }: { task: Task; recipes: Recipe[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [d, setD] = useState<Task>(task);
  const [saving, setSaving] = useState(false);
  const [cron, setCron] = useState<{ ok: boolean; times?: string[]; error?: string } | null>(null);
  const sched = (p: Partial<TaskSchedule>) => setD((x) => ({ ...x, schedule: { ...x.schedule, ...p } }));
  const hours = d.schedule.everyMinutes % 60 === 0;
  const recipe = recipes.find((r) => r.id === d.run.recipeId) ?? null;

  useEffect(() => {
    if (d.schedule.kind !== "cron") return;
    const h = setTimeout(() => void tasksApi.cronPreview(d.schedule.cron).then(setCron, () => undefined), 250);
    return () => clearTimeout(h);
  }, [d.schedule.kind, d.schedule.cron]);

  const save = async (runNow: boolean) => {
    setSaving(true);
    try {
      const saved = await tasksApi.save(d);
      if (runNow) await tasksApi.run(saved.id);
      onSaved();
      onClose();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const ready = d.name.trim() && recipe && d.run.profileIds.length + d.run.groupIds.length + d.run.tags.length > 0 && (d.schedule.kind !== "cron" || cron?.ok);
  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-4xl"
      title={task.id ? t("automation.tasks.editTitle") : t("automation.tasks.new")}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button disabled={!ready || saving} onClick={() => void save(false)}>
            {t("common.save")}
          </Button>
          <Button variant="primary" disabled={!ready || saving} onClick={() => void save(true)}>
            <Play size={13} />
            {t("cookies.robot.saveRun")}
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div className="grid gap-4 md:grid-cols-2">
          <label className="block space-y-1">
            <span className="text-xs text-muted">{t("cookies.robot.name")}</span>
            <Input className="w-full" value={d.name} onChange={(e) => setD({ ...d, name: e.target.value })} />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-muted">{t("automation.tasks.recipe")}</span>
            <Select
              className="w-full"
              value={d.run.recipeId}
              onChange={(recipeId) => setD({ ...d, run: { ...d.run, recipeId } })}
              options={[{ value: "", label: t("automation.tasks.pickRecipe") }, ...recipes.map((r) => ({ value: r.id, label: r.name }))]}
            />
          </label>
        </div>
        <div className="space-y-1.5">
          <span className="block text-xs text-muted">{t("cookies.robot.schedule")}</span>
          <Segmented<TaskSchedule["kind"]>
            value={d.schedule.kind}
            onChange={(kind) => sched({ kind, onceAt: kind === "once" && !d.schedule.onceAt ? new Date(Date.now() + 3600_000).toISOString() : d.schedule.onceAt })}
            options={[
              { value: "manual", label: t("cookies.robot.manual") },
              { value: "interval", label: t("cookies.robot.interval") },
              { value: "daily", label: t("cookies.robot.daily") },
              { value: "once", label: t("automation.tasks.once") },
              { value: "cron", label: "Cron" },
              { value: "startup", label: t("automation.tasks.startup") },
            ]}
          />
          {d.schedule.kind === "interval" && (
            <div className="flex items-center gap-2 text-sm">
              {t("cookies.robot.every")}
              <Input
                type="number"
                min={hours ? 1 : 5}
                className="w-20"
                value={hours ? d.schedule.everyMinutes / 60 : d.schedule.everyMinutes}
                onChange={(e) => sched({ everyMinutes: Math.max(1, Number(e.target.value) || 1) * (hours ? 60 : 1) })}
              />
              <Segmented<"h" | "m">
                value={hours ? "h" : "m"}
                onChange={(u) => sched({ everyMinutes: u === "h" ? Math.max(1, Math.round(d.schedule.everyMinutes / 60)) * 60 : Math.max(5, d.schedule.everyMinutes - 1) })}
                options={[
                  { value: "h", label: t("cookies.robot.hoursUnit") },
                  { value: "m", label: t("cookies.robot.minutesUnit") },
                ]}
              />
            </div>
          )}
          {d.schedule.kind === "daily" && (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              {t("cookies.robot.at")}
              <Input type="time" className="w-28" value={d.schedule.at} onChange={(e) => sched({ at: e.target.value || "09:00" })} />
              <div className="flex flex-wrap gap-1">
                {[1, 2, 3, 4, 5, 6, 0].map((day) => {
                  const on = d.schedule.days.includes(day);
                  return (
                    <button
                      key={day}
                      type="button"
                      onClick={() => sched({ days: on ? d.schedule.days.filter((x) => x !== day) : [...d.schedule.days, day] })}
                      className={cx("h-7 rounded-md border px-2 text-xs", on ? "border-accent bg-accent/10" : "border-line text-muted")}
                    >
                      {t(`cookies.robot.day${day}`)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {d.schedule.kind === "once" && (
            <Input
              type="datetime-local"
              className="w-60"
              value={toLocalInput(d.schedule.onceAt)}
              onChange={(e) => sched({ onceAt: e.target.value ? new Date(e.target.value).toISOString() : null })}
            />
          )}
          {d.schedule.kind === "cron" && (
            <div className="space-y-1">
              <Input className="w-72 font-mono" value={d.schedule.cron} placeholder="0 9 * * 1-5" onChange={(e) => sched({ cron: e.target.value })} />
              <div className={cx("text-xs", cron && !cron.ok ? "text-danger" : "text-muted")}>
                {cron?.ok ? t("automation.tasks.cronNext", { times: (cron.times ?? []).slice(0, 3).map(formatDateTime).join(" · ") }) : (cron?.error ?? t("automation.tasks.cronHint"))}
              </div>
              <div className="text-xs text-muted">{t("automation.tasks.cronHelp")}</div>
            </div>
          )}
          {d.schedule.kind !== "manual" && d.schedule.kind !== "startup" && (
            <Checkbox checked={d.catchUp} onChange={(catchUp) => setD({ ...d, catchUp })} label={t("automation.tasks.catchUp")} />
          )}
          <div className="text-xs text-muted">{t("automation.tasks.scheduleHint")}</div>
        </div>
        <RunOptions value={d.run} onChange={(run) => setD({ ...d, run })} recipe={recipe} />
      </div>
    </Dialog>
  );
}
