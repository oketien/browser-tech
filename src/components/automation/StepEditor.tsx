/**
 * One step's settings, laid out from its action's spec; selectors can be
 * tried on the test profile, and typed values turned into variables.
 */
import { Braces, Crosshair, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Checkbox, IconButton, Input, Select, Textarea } from "@/components/ui";
import { errorText } from "@/lib/profiles";
import { ACTION_SPECS, describeSelector, type FieldSpec, recipesApi, type Step } from "@/lib/recipes";
import { useApp } from "@/lib/store";

interface Field {
  name: string;
  selector: string;
  attr: string;
}

export function StepEditor({
  step,
  onChange,
  testProfile,
  onMakeVariable,
}: {
  step: Step;
  onChange: (s: Step) => void;
  /** A running profile selectors are tried in. */
  testProfile: string | null;
  /** Puts `{{name}}` in place of a typed value and adds the variable. */
  onMakeVariable: (key: string, value: string) => void;
}) {
  const { t } = useTranslation();
  const set = (key: string, value: unknown) => {
    const next = { ...step };
    if (value === "" || value === undefined || (Array.isArray(value) && !value.length && key !== "fields")) delete next[key];
    else next[key] = value;
    onChange(next);
  };
  const specs = ACTION_SPECS[step.action] as FieldSpec[];
  return (
    <div className="space-y-3">
      {specs.map((f) => (
        <FieldInput key={f.key} spec={f} step={step} set={set} testProfile={testProfile} onMakeVariable={onMakeVariable} />
      ))}
      <div className="grid gap-3 border-t border-line pt-3 sm:grid-cols-2">
        <label className="space-y-1">
          <span className="text-xs text-muted">{t("automation.recipes.f.label")}</span>
          <Input className="w-full" value={step.label ?? ""} placeholder={t("automation.recipes.f.labelHint")} onChange={(e) => set("label", e.target.value)} />
        </label>
        <label className="space-y-1">
          <span className="text-xs text-muted">{t("automation.recipes.f.timeoutMs")}</span>
          <Input
            type="number"
            min={500}
            className="w-full"
            value={step.timeoutMs ?? ""}
            placeholder={t("automation.recipes.f.timeoutDefault")}
            onChange={(e) => set("timeoutMs", e.target.value ? Number(e.target.value) : undefined)}
          />
        </label>
      </div>
      <div className="flex flex-wrap gap-x-5 gap-y-1">
        <Checkbox checked={!!step.optional} onChange={(v) => set("optional", v || undefined)} label={t("automation.recipes.f.optional")} />
        <Checkbox checked={!!step.disabled} onChange={(v) => set("disabled", v || undefined)} label={t("automation.recipes.f.disabled")} />
      </div>
    </div>
  );
}

function FieldInput({
  spec,
  step,
  set,
  testProfile,
  onMakeVariable,
}: {
  spec: FieldSpec;
  step: Step;
  set: (key: string, value: unknown) => void;
  testProfile: string | null;
  onMakeVariable: (key: string, value: string) => void;
}) {
  const { t } = useTranslation();
  const label = (
    <span className="text-xs text-muted">
      {t(`automation.recipes.f.${spec.key}`)}
      {spec.optional && <span className="ml-1 opacity-70">({t("automation.recipes.f.optionalField")})</span>}
    </span>
  );
  const value = step[spec.key];
  switch (spec.kind) {
    case "selector":
      return <SelectorInput label={label} value={typeof value === "string" ? value : ""} onChange={(v) => set(spec.key, v)} testProfile={testProfile} />;
    case "bool":
      return <Checkbox checked={value === undefined ? spec.dflt === true : value === true} onChange={(v) => set(spec.key, v)} label={t(`automation.recipes.f.${spec.key}`)} />;
    case "number":
      return (
        <label className="block space-y-1">
          {label}
          <Input
            type="number"
            className="w-40"
            value={typeof value === "number" ? value : ""}
            placeholder={spec.dflt !== undefined ? String(spec.dflt) : ""}
            onChange={(e) => set(spec.key, e.target.value === "" ? undefined : Number(e.target.value))}
          />
        </label>
      );
    case "choice":
      return (
        <label className="block space-y-1">
          {label}
          <Select
            className="w-48"
            value={typeof value === "string" ? value : ""}
            onChange={(v) => set(spec.key, v)}
            options={[{ value: "", label: t("automation.recipes.f.default") }, ...(spec.choices ?? []).map((c) => ({ value: c, label: t(`automation.recipes.choice.${c}`) }))]}
          />
        </label>
      );
    case "list": {
      const list = Array.isArray(value) ? (value as string[]) : [];
      return (
        <label className="block space-y-1">
          {label}
          <Textarea
            className="h-20 w-full font-mono text-xs"
            value={list.join("\n")}
            placeholder={t(`automation.recipes.f.${spec.key}Hint`)}
            onChange={(e) => set(spec.key, e.target.value.split(/\r?\n/).filter((x, i, a) => x.trim() || i < a.length - 1))}
          />
        </label>
      );
    }
    case "code":
      return (
        <label className="block space-y-1">
          {label}
          <Textarea
            className="h-28 w-full font-mono text-xs [font-variant-ligatures:none]"
            spellCheck={false}
            value={typeof value === "string" ? value : ""}
            placeholder="return document.title"
            onChange={(e) => set(spec.key, e.target.value)}
          />
          <span className="block text-xs text-muted">{t("automation.recipes.f.scriptHint")}</span>
        </label>
      );
    case "fields":
      return <FieldsInput value={Array.isArray(value) ? (value as Field[]) : []} onChange={(v) => set("fields", v)} testProfile={testProfile} />;
    default: {
      const text = typeof value === "string" ? value : value == null ? "" : String(value);
      const canVar = ["value", "text", "url"].includes(spec.key) && text && !/^\{\{[^}]+\}\}$/.test(text.trim());
      return (
        <label className="block space-y-1">
          {label}
          <div className="flex gap-2">
            <Input className="min-w-0 flex-1" value={text} placeholder={t(`automation.recipes.f.${spec.key}Hint`, { defaultValue: "", example: "{{email}}" })} onChange={(e) => set(spec.key, e.target.value)} />
            {canVar && (
              <Button size="sm" variant="ghost" className="h-9" title={t("automation.recipes.makeVarHint")} onClick={() => onMakeVariable(spec.key, text)}>
                <Braces size={13} />
                {t("automation.recipes.makeVar")}
              </Button>
            )}
          </div>
        </label>
      );
    }
  }
}

export function SelectorInput({
  label,
  value,
  onChange,
  testProfile,
}: {
  label: React.ReactNode;
  value: string;
  onChange: (v: string) => void;
  testProfile: string | null;
}) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [found, setFound] = useState<string | null>(null);
  const probe = async () => {
    if (!testProfile) return;
    try {
      const r = await recipesApi.probe(testProfile, value);
      setFound(r.count ? t("automation.recipes.probeFound", { count: r.count, text: r.text.slice(0, 80) }) : t("automation.recipes.probeNone"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  const readable = describeSelector(value, t);
  return (
    <label className="block space-y-1">
      {label}
      <div className="flex gap-2">
        <Input
          className="min-w-0 flex-1 font-mono text-xs"
          value={value}
          placeholder={t("automation.recipes.f.selectorHint")}
          onChange={(e) => {
            setFound(null);
            onChange(e.target.value);
          }}
        />
        <Button size="sm" className="h-9" disabled={!testProfile || !value.trim()} title={testProfile ? t("automation.recipes.probeHint") : t("automation.recipes.needTestProfile")} onClick={() => void probe()}>
          <Crosshair size={13} />
          {t("automation.recipes.probe")}
        </Button>
      </div>
      {(found || (readable && readable !== value)) && <span className="block text-xs text-muted">{found ?? readable}</span>}
    </label>
  );
}

function FieldsInput({ value, onChange, testProfile }: { value: Field[]; onChange: (v: Field[]) => void; testProfile: string | null }) {
  const { t } = useTranslation();
  const patch = (i: number, p: Partial<Field>) => onChange(value.map((f, k) => (k === i ? { ...f, ...p } : f)));
  return (
    <div className="space-y-1.5">
      <span className="text-xs text-muted">{t("automation.recipes.f.fields")}</span>
      {value.map((f, i) => (
        <div key={i} className="flex items-center gap-2">
          <Input className="w-32" value={f.name} placeholder={t("automation.recipes.f.fieldName")} onChange={(e) => patch(i, { name: e.target.value })} />
          <Input className="min-w-0 flex-1 font-mono text-xs" value={f.selector} placeholder={t("automation.recipes.f.fieldSelector")} onChange={(e) => patch(i, { selector: e.target.value })} />
          <Input className="w-24" value={f.attr} placeholder="text" title={t("automation.recipes.f.attrHint")} onChange={(e) => patch(i, { attr: e.target.value })} />
          <IconButton label={t("common.delete")} onClick={() => onChange(value.filter((_, k) => k !== i))}>
            <Trash2 size={14} />
          </IconButton>
        </div>
      ))}
      <div className="flex items-center gap-2">
        <Button size="sm" variant="ghost" onClick={() => onChange([...value, { name: `field${value.length + 1}`, selector: "", attr: "text" }])}>
          <Plus size={12} />
          {t("automation.recipes.addField")}
        </Button>
        {!testProfile && <span className="text-xs text-muted">{t("automation.recipes.f.attrHint")}</span>}
      </div>
    </div>
  );
}
