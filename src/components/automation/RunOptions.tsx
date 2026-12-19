/**
 * Who a recipe runs in and with what: profiles, values for its variables, a
 * data table, and how many at once. Shared by "Run…" and scheduled tasks.
 */
import { Play } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { ProfileMultiPicker } from "@/components/cookies/ProfilePickers";
import { Button, Checkbox, Dialog, Input, Segmented, Select } from "@/components/ui";
import { errorText, useProfiles } from "@/lib/profiles";
import { type DataMode, NEW_RUN, type Recipe, recipesApi, type RunRequest, type TableInfo, tablesApi } from "@/lib/recipes";
import { useApp } from "@/lib/store";

export function RunOptions({ value, onChange, recipe }: { value: RunRequest; onChange: (r: RunRequest) => void; recipe: Recipe | null }) {
  const { t } = useTranslation();
  const tags = useProfiles((s) => s.library.tags);
  const [tables, setTables] = useState<TableInfo[]>([]);
  useEffect(() => {
    void tablesApi.list().then(setTables, () => undefined);
  }, []);
  const patch = (p: Partial<RunRequest>) => onChange({ ...value, ...p });
  const table = tables.find((x) => x.id === value.dataTable || x.name === value.dataTable);
  return (
    <div className="grid gap-5 md:grid-cols-2">
      <div className="space-y-3">
        <div className="space-y-1">
          <span className="text-xs text-muted">{t("automation.run.profiles")}</span>
          <ProfileMultiPicker value={value.profileIds} onChange={(ids) => patch({ profileIds: ids })} groupIds={value.groupIds} onGroups={(ids) => patch({ groupIds: ids })} />
        </div>
        {tags.length > 0 && (
          <div className="space-y-1">
            <span className="text-xs text-muted">{t("automation.run.tags")}</span>
            <div className="flex flex-wrap gap-1">
              {tags.map((tag) => {
                const on = value.tags.includes(tag.name);
                return (
                  <button
                    key={tag.name}
                    type="button"
                    onClick={() => patch({ tags: on ? value.tags.filter((x) => x !== tag.name) : [...value.tags, tag.name] })}
                    className={on ? "h-7 rounded-md border border-accent bg-accent/10 px-2 text-xs" : "h-7 rounded-md border border-line px-2 text-xs text-muted"}
                  >
                    <span className="mr-1 inline-block h-2 w-2 rounded-full" style={{ background: tag.color }} />
                    {tag.name}
                  </button>
                );
              })}
            </div>
          </div>
        )}
      </div>
      <div className="space-y-3">
        {recipe && recipe.variables.length > 0 && (
          <div className="space-y-1.5">
            <span className="text-xs text-muted">{t("automation.run.vars")}</span>
            {recipe.variables.map((v) => (
              <label key={v.name} className="flex items-center gap-2">
                <code className="w-32 shrink-0 truncate text-xs" title={v.description}>
                  {`{{${v.name}}}`}
                </code>
                <Input
                  type={v.secret ? "password" : "text"}
                  className="min-w-0 flex-1"
                  value={value.vars[v.name] ?? ""}
                  placeholder={v.secret && v.value ? "••••••" : v.value || t("automation.run.varEmpty")}
                  onChange={(e) => {
                    const vars = { ...value.vars };
                    if (e.target.value) vars[v.name] = e.target.value;
                    else delete vars[v.name];
                    patch({ vars });
                  }}
                />
              </label>
            ))}
            <p className="text-xs text-muted">{t("automation.run.varsHint")}</p>
          </div>
        )}
        <div className="space-y-1.5">
          <span className="text-xs text-muted">{t("automation.run.data")}</span>
          <Select
            className="w-full"
            value={table?.id ?? ""}
            onChange={(id) => patch({ dataTable: id })}
            options={[{ value: "", label: t("automation.run.noData") }, ...tables.map((x) => ({ value: x.id, label: `${x.name} (${x.rows})` }))]}
          />
          {value.dataTable && (
            <>
              <Segmented<DataMode>
                value={value.dataMode}
                onChange={(dataMode) => patch({ dataMode })}
                options={[
                  { value: "byProfile", label: t("automation.run.mode.byProfile") },
                  { value: "inOrder", label: t("automation.run.mode.inOrder") },
                  { value: "eachRow", label: t("automation.run.mode.eachRow") },
                ]}
              />
              <p className="text-xs text-muted">{t(`automation.run.modeHint.${value.dataMode}`)}</p>
            </>
          )}
        </div>
        <div className="grid grid-cols-2 gap-3">
          <label className="space-y-1">
            <span className="text-xs text-muted">{t("automation.run.concurrency")}</span>
            <Input type="number" min={1} max={50} className="w-full" value={value.concurrency} onChange={(e) => patch({ concurrency: Math.max(1, Number(e.target.value) || 1) })} />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-muted">{t("automation.run.retries")}</span>
            <Input type="number" min={0} max={10} className="w-full" value={value.retries} onChange={(e) => patch({ retries: Math.max(0, Number(e.target.value) || 0) })} />
          </label>
          <label className="space-y-1">
            <span className="text-xs text-muted">{t("automation.run.delay")}</span>
            <div className="flex items-center gap-1">
              <Input type="number" min={0} className="w-full" value={value.stepDelayMin} onChange={(e) => patch({ stepDelayMin: Math.max(0, Number(e.target.value) || 0) })} />
              <span className="text-muted">–</span>
              <Input type="number" min={0} className="w-full" value={value.stepDelayMax} onChange={(e) => patch({ stepDelayMax: Math.max(0, Number(e.target.value) || 0) })} />
            </div>
          </label>
          <label className="space-y-1">
            <span className="text-xs text-muted">{t("automation.run.timeout")}</span>
            <Input type="number" min={1} className="w-full" value={Math.round(value.stepTimeoutMs / 1000)} onChange={(e) => patch({ stepTimeoutMs: Math.max(1, Number(e.target.value) || 30) * 1000 })} />
          </label>
        </div>
        <label className="block space-y-1">
          <span className="text-xs text-muted">{t("automation.run.output")}</span>
          <Input className="w-full" value={value.outputTable} placeholder={recipe?.name ?? ""} onChange={(e) => patch({ outputTable: e.target.value })} />
        </label>
        <div className="space-y-1.5">
          <Checkbox checked={value.headless} onChange={(headless) => patch({ headless })} label={t("automation.run.headless")} />
          <Checkbox checked={value.keepOpen} onChange={(keepOpen) => patch({ keepOpen })} label={t("automation.run.keepOpen")} />
          <Checkbox checked={value.tab === "current"} onChange={(v) => patch({ tab: v ? "current" : "new" })} label={t("automation.run.currentTab")} />
        </div>
      </div>
    </div>
  );
}

export function RunDialog({ recipe, onClose, onStarted, onSchedule }: { recipe: Recipe; onClose: () => void; onStarted: (runId: string) => void; onSchedule: (r: RunRequest) => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [req, setReq] = useState<RunRequest>({ ...NEW_RUN, recipeId: recipe.id });
  const [busy, setBusy] = useState(false);
  const ready = req.profileIds.length + req.groupIds.length + req.tags.length > 0;
  const start = async () => {
    setBusy(true);
    try {
      const id = await recipesApi.run(req);
      toast("success", t("automation.run.started", { name: recipe.name }));
      onStarted(id);
      onClose();
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-4xl"
      title={t("automation.run.title", { name: recipe.name })}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button disabled={!ready} onClick={() => onSchedule(req)}>
            {t("automation.run.schedule")}
          </Button>
          <Button variant="primary" disabled={!ready || busy} onClick={() => void start()}>
            <Play size={13} />
            {t("automation.run.start")}
          </Button>
        </>
      }
    >
      <RunOptions value={req} onChange={setReq} recipe={recipe} />
    </Dialog>
  );
}
