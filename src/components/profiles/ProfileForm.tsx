/**
 * Create one or many profiles, or edit one. The same form makes templates.
 */
import { AlertTriangle, Dices, Plus, Save } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { askText } from "@/components/Prompt";
import { AddExtensionDialog, ExtensionChecklist } from "@/components/extensions/ExtensionDialogs";
import { FingerprintCheck, FingerprintFields, PrivacyFields } from "@/components/profiles/FingerprintFields";
import { ProxyTab } from "@/components/proxies/ProxyTab";
import { RichTextEditor } from "@/components/profiles/RichText";
import { Badge, Button, Checkbox, Dialog, Input, Segmented, Select, Switch, Textarea, cx } from "@/components/ui";
import { defaultBuild, useBrowsers } from "@/lib/browsers";
import { useExtensions, wireExtensions } from "@/lib/extensions";
import type { EngineId } from "@/lib/ipc";
import {
  type ClearKind,
  defaultSettings,
  errorText,
  type Profile,
  type ProfileSettings,
  profilesApi,
  settingsOf,
  type TargetOs,
  type Template,
  useProfiles,
} from "@/lib/profiles";
import { useApp } from "@/lib/store";
import { teamCanFile, useSync } from "@/lib/sync";

const TABS = ["general", "proxy", "location", "startup", "fingerprint", "privacy", "extensions", "security", "notes"] as const;
type Tab = (typeof TABS)[number];

const OS_LABEL: Record<string, string> = { windows: "Windows", macos: "macOS", linux: "Linux" };
const CLEAR_KINDS: ClearKind[] = ["cookies", "history", "cache", "siteData", "sessions", "downloads"];

let osTargetsCache: Record<EngineId, TargetOs[]> | null = null;

function useOsTargets(): Record<EngineId, TargetOs[]> | null {
  const [targets, setTargets] = useState(osTargetsCache);
  useEffect(() => {
    if (osTargetsCache) return;
    profilesApi
      .osTargets()
      .then((t) => {
        osTargetsCache = t;
        setTargets(t);
      })
      .catch(() => setTargets(null));
  }, []);
  return targets;
}

const TIMEZONES: string[] = (() => {
  try {
    return (Intl as unknown as { supportedValuesOf(k: string): string[] }).supportedValuesOf("timeZone");
  } catch {
    return ["UTC"];
  }
})();

function Row({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[150px_1fr] items-start gap-3 py-2">
      <div className="pt-2 text-sm text-muted">
        {label}
        {hint && <div className="mt-0.5 text-[11px] leading-snug [overflow-wrap:anywhere] opacity-80">{hint}</div>}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function TagInput({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const { t } = useTranslation();
  const known = useProfiles((s) => s.library.tags);
  const [text, setText] = useState("");
  const add = (raw: string) => {
    const parts = raw.split(",").map((x) => x.trim()).filter(Boolean);
    const next = [...value];
    for (const p of parts) if (!next.some((x) => x.toLowerCase() === p.toLowerCase())) next.push(p);
    onChange(next);
    setText("");
  };
  const suggestions = known.filter((k) => !value.some((v) => v.toLowerCase() === k.name.toLowerCase()) && k.name.toLowerCase().includes(text.toLowerCase())).slice(0, 8);
  return (
    <div>
      <div className="flex min-h-9 flex-wrap items-center gap-1 rounded-lg border border-line bg-panel px-2 py-1 focus-within:border-accent">
        {value.map((tag) => (
          <Badge key={tag} color={known.find((k) => k.name.toLowerCase() === tag.toLowerCase())?.color}>
            {tag}
            <button type="button" className="ml-0.5 opacity-70 hover:opacity-100" onClick={() => onChange(value.filter((x) => x !== tag))}>
              ×
            </button>
          </Badge>
        ))}
        <input
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.key === "Enter" || e.key === ",") && text.trim()) {
              e.preventDefault();
              add(text);
            } else if (e.key === "Backspace" && !text && value.length) onChange(value.slice(0, -1));
          }}
          onBlur={() => text.trim() && add(text)}
          placeholder={value.length ? "" : t("profiles.form.tagsPlaceholder")}
          className="min-w-24 flex-1 bg-transparent text-sm outline-none placeholder:text-muted"
        />
      </div>
      {text && suggestions.length > 0 && (
        <div className="mt-1 flex flex-wrap gap-1">
          {suggestions.map((s) => (
            <button key={s.name} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => add(s.name)}>
              <Badge color={s.color}>+ {s.name}</Badge>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function ProfileForm({
  mode,
  profile,
  template,
  duplicateOf,
  initialTab,
  onClose,
}: {
  mode: "create" | "edit" | "template";
  profile?: Profile;
  template?: Template | null;
  duplicateOf?: Profile | null;
  /** The tab it opens on (a toast's "Proxy settings" opens "proxy"). */
  initialTab?: string;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const appSettings = useApp((s) => s.settings);
  const toast = useApp((s) => s.toast);
  const library = useProfiles((s) => s.library);
  const syncTeams = useSync((x) => x.status?.teams);
  // A profile stays in its space (its own or a team's): moving between them
  // is the profile menu's job. A new one may go into a team folder the
  // account may add to.
  const groupOptions = useMemo(() => {
    const own = profile?.team ?? null;
    const teamName = (id: string) => syncTeams?.find((x) => x.id === id)?.name ?? "";
    const opts = [{ value: "", label: t("profiles.scope.ungrouped") }];
    for (const g of library.groups) {
      const gt = g.team ?? null;
      if (profile ? gt === own : !gt || teamCanFile(syncTeams?.find((x) => x.id === gt) ?? null, g.id))
        opts.push({ value: g.id, label: gt ? `${teamName(gt)} › ${g.name}` : g.name });
    }
    return opts;
  }, [library.groups, profile, syncTeams, t]);
  const scope = useProfiles((s) => s.scope);
  const installed = useBrowsers((s) => s.installed);
  const browsersLoaded = useBrowsers((s) => s.loaded);
  useEffect(() => {
    if (!browsersLoaded) void useBrowsers.getState().refresh();
  }, [browsersLoaded]);
  const osTargets = useOsTargets();
  const engineDefault = (appSettings?.defaultEngine ?? "camouwolf") as EngineId;

  const initial = useMemo<ProfileSettings>(() => {
    if (profile) return settingsOf(profile);
    if (template) return { ...defaultSettings(), ...template.settings };
    if (duplicateOf) return { ...settingsOf(duplicateOf), name: `${duplicateOf.name}` };
    const s = defaultSettings(engineDefault);
    if (scope.kind === "group") s.groupId = scope.id;
    return s;
  }, [profile, template, duplicateOf, engineDefault, scope]);

  const [s, setS] = useState<ProfileSettings>(initial);
  const [tab, setTab] = useState<Tab>(TABS.includes(initialTab as Tab) ? (initialTab as Tab) : "general");
  const [count, setCount] = useState(template?.count ?? 1);
  const [pattern, setPattern] = useState(template?.namePattern ?? "");
  const [startNumber, setStartNumber] = useState(1);
  const [password, setPassword] = useState("");
  const [password2, setPassword2] = useState("");
  const [hint, setHint] = useState("");
  const [encryptData, setEncryptData] = useState(false);
  const [saving, setSaving] = useState(false);
  const [templateName, setTemplateName] = useState(template?.name ?? "");
  const [error, setError] = useState<string | null>(null);

  const patch = (p: Partial<ProfileSettings>) => setS((x) => ({ ...x, ...p }));

  const builds = installed.filter((b) => b.engine === s.engine && b.healthy);
  const defaultForEngine = defaultBuild(installed, s.engine, appSettings?.defaultBrowserVersions?.[s.engine]);
  const allowedOs: TargetOs[] = osTargets?.[s.engine] ?? ["windows", "macos", "linux"];
  const osProblem = s.os !== "auto" && !allowedOs.includes(s.os as TargetOs);
  const engineChanged = mode === "edit" && profile && profile.engine !== s.engine;
  const osChanged = mode === "edit" && profile && s.os !== profile.os;

  const tabs: { id: Tab; label: string }[] = [
    { id: "general", label: t("profiles.form.tabs.general") },
    { id: "proxy", label: t("profiles.form.tabs.proxy") },
    { id: "location", label: t("profiles.form.tabs.location") },
    { id: "fingerprint", label: t("profiles.form.tabs.fingerprint") },
    { id: "startup", label: t("profiles.form.tabs.startup") },
    { id: "privacy", label: t("profiles.form.tabs.privacy") },
    { id: "extensions", label: t("profiles.form.tabs.extensions") },
    ...(mode === "create" ? [{ id: "security" as Tab, label: t("profiles.form.tabs.security") }] : []),
    { id: "notes", label: t("profiles.form.tabs.notes") },
  ];

  const validate = (): string | null => {
    if (mode === "template" && !templateName.trim()) return t("profiles.form.errors.templateName");
    if (osProblem) return t("profiles.form.errors.os", { engine: s.engine, os: OS_LABEL[s.os] });
    if (!s.proxy.proxyId && s.proxy.kind !== "none" && (!s.proxy.host.trim() || !s.proxy.port)) return t("profiles.form.errors.proxy");
    if (s.geolocation.mode === "manual" && (Math.abs(s.geolocation.latitude) > 90 || Math.abs(s.geolocation.longitude) > 180))
      return t("profiles.form.errors.geo");
    if (mode === "create" && password && password !== password2) return t("profiles.form.errors.passwordMatch");
    return null;
  };

  const submit = async () => {
    const problem = validate();
    if (problem) {
      setError(problem);
      return;
    }
    setError(null);
    setSaving(true);
    try {
      if (mode === "template") {
        await profilesApi.saveTemplate({ id: template?.id ?? null, name: templateName, settings: s, count, namePattern: pattern });
        toast("success", t("profiles.toast.templateSaved"));
        onClose();
      } else if (mode === "create") {
        const jobId = crypto.randomUUID();
        const r = await profilesApi.create({
          settings: s,
          count,
          namePattern: pattern,
          startNumber,
          password: password || null,
          passwordHint: hint,
          encryptData,
          jobId,
        });
        if (r.error) toast("error", t("profiles.toast.createPartial", { done: r.ids.length, total: count, message: r.error }));
        else toast("success", t("profiles.toast.created", { count: r.ids.length }));
        if (r.ids.length === 1) useProfiles.getState().setDetails(r.ids[0]);
        onClose();
      } else if (profile) {
        const { engine, os, ...rest } = s;
        await profilesApi.update(profile.id, { ...rest, ...(osChanged ? { os } : {}) });
        if (engineChanged) await profilesApi.switchEngine([profile.id], engine, s.browserVersion);
        toast("success", t("profiles.toast.saved"));
        onClose();
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const saveAsTemplate = async () => {
    const name = await askText(t("profiles.form.templateNamePrompt"), { initial: s.name || t("profiles.form.templateDefault") });
    if (!name) return;
    try {
      await profilesApi.saveTemplate({ name, settings: s, count, namePattern: pattern });
      toast("success", t("profiles.toast.templateSaved"));
    } catch (e) {
      toast("error", errorText(e));
    }
  };

  const title =
    mode === "template"
      ? template
        ? t("profiles.form.editTemplate")
        : t("profiles.form.newTemplate")
      : mode === "edit"
        ? t("profiles.form.editTitle", { name: profile?.name })
        : t("profiles.form.createTitle");

  return (
    <Dialog
      open
      onClose={onClose}
      title={title}
      width="max-w-3xl"
      dismissable={!saving}
      footer={
        <div className="flex w-full items-center gap-2">
          {mode !== "template" && (
            <Button variant="ghost" onClick={saveAsTemplate} disabled={saving}>
              <Save size={14} /> {t("profiles.form.saveAsTemplate")}
            </Button>
          )}
          <div className="flex-1" />
          <Button onClick={onClose} disabled={saving}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={submit} disabled={saving}>
            {saving
              ? t("profiles.form.working")
              : mode === "create"
                ? count > 1
                  ? t("profiles.form.createMany", { count })
                  : t("profiles.form.create")
                : t("common.save")}
          </Button>
        </div>
      }
    >
      <div className="flex min-h-[440px] gap-4">
        <nav className="flex w-36 shrink-0 flex-col gap-0.5">
          {tabs.map((x) => (
            <button
              key={x.id}
              type="button"
              onClick={() => setTab(x.id)}
              className={cx("rounded-lg px-3 py-1.5 text-left text-sm", tab === x.id ? "bg-panel-2 font-medium" : "text-muted hover:text-fg")}
            >
              {x.label}
            </button>
          ))}
        </nav>
        <div className="min-w-0 flex-1">
          {error && (
            <div className="mb-3 flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 px-3 py-2 text-sm text-danger">
              <AlertTriangle size={15} className="mt-0.5 shrink-0" />
              <span className="selectable">{error}</span>
            </div>
          )}

          {tab === "general" && (
            <div>
              {mode === "template" && (
                <Row label={t("profiles.form.templateName")}>
                  <Input className="w-full" value={templateName} onChange={(e) => setTemplateName(e.target.value)} autoFocus />
                </Row>
              )}
              {mode === "create" && library.templates.length > 0 && !template && (
                <Row label={t("profiles.form.fromTemplate")}>
                  <Select
                    className="w-full"
                    value=""
                    onChange={(id) => {
                      const tpl = library.templates.find((x) => x.id === id);
                      if (tpl) {
                        setS({ ...defaultSettings(), ...tpl.settings });
                        setCount(tpl.count || 1);
                        setPattern(tpl.namePattern);
                      }
                    }}
                    options={[{ value: "", label: t("profiles.form.pickTemplate") }, ...library.templates.map((x) => ({ value: x.id, label: x.name }))]}
                  />
                </Row>
              )}
              <Row label={t("profiles.form.name")} hint={mode === "create" && count > 1 ? t("profiles.form.nameHintMany") : undefined}>
                <Input
                  className="w-full"
                  value={s.name}
                  autoFocus={mode !== "template"}
                  placeholder={t("profiles.form.namePlaceholder")}
                  onChange={(e) => patch({ name: e.target.value })}
                />
              </Row>
              {mode !== "edit" && (
                <Row label={t("profiles.form.count")} hint={t("profiles.form.countHint")}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input type="number" min={1} max={500} className="w-24" value={count} onChange={(e) => setCount(Math.max(1, Math.min(500, Number(e.target.value) || 1)))} />
                    {count > 1 && (
                      <>
                        <Input className="w-48" value={pattern} placeholder="{name} {n}" onChange={(e) => setPattern(e.target.value)} title={t("profiles.form.patternHelp")} />
                        <span className="text-xs text-muted">{t("profiles.form.startAt")}</span>
                        <Input type="number" min={1} className="w-20" value={startNumber} onChange={(e) => setStartNumber(Math.max(1, Number(e.target.value) || 1))} />
                      </>
                    )}
                  </div>
                  {count > 1 && <div className="mt-1 text-[11px] text-muted">{t("profiles.form.patternHelp")}</div>}
                </Row>
              )}
              <Row label={t("profiles.form.engine")}>
                <Segmented
                  value={s.engine}
                  onChange={(engine) => patch({ engine, browserVersion: null })}
                  options={[
                    { value: "camouwolf", label: "Camouwolf · Chromium" },
                    { value: "camoucat", label: "Camoucat · Firefox" },
                  ]}
                />
                {engineChanged && <p className="mt-1.5 text-xs text-warning">{t("profiles.form.engineSwitchWarning")}</p>}
              </Row>
              <Row label={t("profiles.form.version")}>
                <Select
                  className="w-full"
                  value={s.browserVersion ?? ""}
                  onChange={(v) => patch({ browserVersion: v || null })}
                  options={[
                    { value: "", label: t("profiles.form.versionDefault", { version: defaultForEngine?.id ?? t("profiles.form.noneInstalled") }) },
                    ...builds.map((b) => ({ value: b.id, label: b.id + (b.prerelease ? " (beta)" : "") })),
                  ]}
                />
                {builds.length === 0 && (
                  <p className="mt-1.5 text-xs text-warning">
                    {t("profiles.form.noBuild")}{" "}
                    <button type="button" className="underline" onClick={() => useApp.getState().navigate("browsers")}>
                      {t("profiles.form.goBrowsers")}
                    </button>
                  </p>
                )}
              </Row>
              <Row label={t("profiles.form.group")}>
                <Select
                  className="w-full"
                  value={s.groupId ?? ""}
                  onChange={(v) => patch({ groupId: v || null })}
                  options={groupOptions}
                />
              </Row>
              <Row label={t("profiles.form.status")}>
                <Select
                  className="w-full"
                  value={s.statusId ?? ""}
                  onChange={(v) => patch({ statusId: v || null })}
                  options={[{ value: "", label: t("profiles.form.noStatus") }, ...library.statuses.map((x) => ({ value: x.id, label: x.name }))]}
                />
              </Row>
              <Row label={t("profiles.form.tags")}>
                <TagInput value={s.tags} onChange={(tags) => patch({ tags })} />
              </Row>
            </div>
          )}

          {tab === "proxy" && (
            <>
              <ProxyTab engine={s.engine} value={s.proxy} onChange={(proxy) => patch({ proxy })} setError={setError} />
              <div className="mt-3 border-t border-line pt-3">
                <Row label={t("profiles.guard.allowDirect")} hint={t(appSettings?.requireProxy ? "profiles.guard.allowDirectHint" : "profiles.guard.allowDirectHintOff")}>
                  <Switch checked={!!s.allowDirect} onChange={(allowDirect) => patch({ allowDirect })} label={t("profiles.guard.allowDirect")} />
                </Row>
              </div>
            </>
          )}

          {tab === "location" && (
            <div>
              <p className="mb-2 text-xs text-muted">{t("profiles.form.autoExplain")}</p>
              <Row label={t("profiles.form.locale")} hint={t("profiles.form.localeHint")}>
                <div className="flex gap-2">
                  <Segmented
                    value={s.locale.mode}
                    onChange={(mode) => patch({ locale: { ...s.locale, mode } })}
                    options={[
                      { value: "auto", label: t("profiles.form.auto") },
                      { value: "manual", label: t("profiles.form.manual") },
                    ]}
                  />
                  {s.locale.mode === "manual" && (
                    <Input className="flex-1" placeholder="vi-VN, en-US" value={s.locale.value} onChange={(e) => patch({ locale: { ...s.locale, value: e.target.value } })} />
                  )}
                </div>
              </Row>
              <Row label={t("profiles.form.timezone")}>
                <div className="flex gap-2">
                  <Segmented
                    value={s.timezone.mode}
                    onChange={(mode) => patch({ timezone: { ...s.timezone, mode, value: s.timezone.value || "Asia/Ho_Chi_Minh" } })}
                    options={[
                      { value: "auto", label: t("profiles.form.auto") },
                      { value: "manual", label: t("profiles.form.manual") },
                    ]}
                  />
                  {s.timezone.mode === "manual" && (
                    <Select className="flex-1" value={s.timezone.value} onChange={(value) => patch({ timezone: { ...s.timezone, value } })} options={TIMEZONES.map((z) => ({ value: z, label: z }))} />
                  )}
                </div>
              </Row>
              <Row label={t("profiles.form.geolocation")}>
                <Segmented
                  value={s.geolocation.mode}
                  onChange={(mode) => patch({ geolocation: { ...s.geolocation, mode } })}
                  options={[
                    { value: "auto", label: t("profiles.form.auto") },
                    { value: "manual", label: t("profiles.form.manual") },
                    { value: "block", label: t("profiles.form.block") },
                  ]}
                />
                {s.geolocation.mode === "manual" && (
                  <div className="mt-2 grid grid-cols-3 gap-2">
                    {(["latitude", "longitude", "accuracy"] as const).map((k) => (
                      <label key={k} className="text-xs text-muted">
                        {t(`profiles.form.${k}`)}
                        <Input
                          type="number"
                          step="any"
                          className="mt-1 w-full"
                          value={s.geolocation[k]}
                          onChange={(e) => patch({ geolocation: { ...s.geolocation, [k]: Number(e.target.value) } })}
                        />
                      </label>
                    ))}
                  </div>
                )}
              </Row>
            </div>
          )}

          {tab === "fingerprint" && (
            <div>
              <Row label={t("profiles.form.os")} hint={t("profiles.form.osHint")}>
                <Select<string>
                  value={s.os}
                  onChange={(os) => patch({ os: os as ProfileSettings["os"] })}
                  options={[
                    ...(mode === "edit" ? [] : [{ value: "auto", label: t("profiles.form.osAuto", { list: allowedOs.map((o) => OS_LABEL[o]).join(", ") }) }]),
                    ...(["windows", "macos", "linux"] as TargetOs[]).map((o) => ({
                      value: o,
                      label: OS_LABEL[o] + (allowedOs.includes(o) ? "" : ` (${t("profiles.form.notOnThisMachine")})`),
                    })),
                  ]}
                />
                {osProblem && <p className="mt-1.5 text-xs text-danger">{t("profiles.form.errors.os", { engine: s.engine, os: OS_LABEL[s.os] })}</p>}
                {osChanged && !osProblem && <p className="mt-1.5 text-xs text-warning">{t("profiles.form.osChangeWarning")}</p>}
              </Row>
              <Row label={t("profiles.form.screen")} hint={t("profiles.form.screenHint")}>
                <div className="grid grid-cols-4 gap-2">
                  {(["minWidth", "maxWidth", "minHeight", "maxHeight"] as const).map((k) => {
                    const screen = (s.fingerprintOptions.screen ?? {}) as Record<string, number | null>;
                    return (
                      <label key={k} className="text-xs text-muted">
                        {t(`profiles.form.${k}`)}
                        <Input
                          type="number"
                          min={0}
                          className="mt-1 w-full"
                          value={screen[k] ?? ""}
                          onChange={(e) => {
                            const v = Number(e.target.value) || null;
                            patch({ fingerprintOptions: { ...s.fingerprintOptions, screen: { ...screen, [k]: v } } });
                          }}
                        />
                      </label>
                    );
                  })}
                </div>
              </Row>
              <Row label={t("profiles.form.cpu")} hint={t("profiles.form.cpuHint")}>
                <Select<string>
                  value={String((s.fingerprintOptions.cpu as Record<string, string> | undefined)?.manufacturer ?? "")}
                  onChange={(m) => patch({ fingerprintOptions: { ...s.fingerprintOptions, cpu: m ? { manufacturer: m } : null } })}
                  options={[
                    { value: "", label: t("profiles.form.cpuAny") },
                    { value: "intel", label: "Intel" },
                    { value: "amd", label: "AMD" },
                    { value: "apple", label: "Apple (macOS)" },
                    { value: "qualcomm", label: "Qualcomm (Windows on ARM)" },
                  ]}
                />
              </Row>
              {profile?.fingerprint && (
                <div className="mt-3 rounded-lg border border-line bg-panel-2 p-3 text-xs">
                  <div className="mb-1 font-medium">{t("profiles.details.currentFingerprint")}</div>
                  <div className="selectable break-all text-muted">{profile.fingerprint.userAgent}</div>
                  <div className="mt-1 text-muted">
                    {profile.fingerprint.screen.width}×{profile.fingerprint.screen.height} · {profile.fingerprint.gpu.renderer}
                  </div>
                  <Button
                    size="sm"
                    className="mt-2"
                    onClick={async () => {
                      try {
                        await profilesApi.regenerate([profile.id], null);
                        toast("success", t("profiles.toast.regenerated", { count: 1 }));
                      } catch (e) {
                        setError(errorText(e));
                      }
                    }}
                  >
                    <Dices size={13} /> {t("profiles.actions.regenerate")}
                  </Button>
                </div>
              )}
              {profile && <FingerprintCheck profile={profile} />}
              <FingerprintFields s={s} patch={patch} Row={Row} />
            </div>
          )}

          {tab === "startup" && (
            <Row label={t("profiles.form.startUrls")} hint={t("profiles.form.startUrlsHint")}>
              <Textarea
                className="h-40 w-full font-mono text-xs"
                value={s.startUrls.join("\n")}
                placeholder={"https://example.com\nhttps://mail.google.com"}
                onChange={(e) => patch({ startUrls: e.target.value.split("\n") })}
                onBlur={() => patch({ startUrls: s.startUrls.map((u) => u.trim()).filter(Boolean) })}
              />
            </Row>
          )}

          {tab === "privacy" && (
            <div>
              <PrivacyFields s={s} patch={patch} Row={Row} />
              <Row label={t("profiles.form.ephemeral")} hint={t("profiles.form.ephemeralHint")}>
                <Switch checked={s.ephemeral} onChange={(ephemeral) => patch({ ephemeral })} />
              </Row>
              <Row label={t("profiles.form.clearOnClose")} hint={t("profiles.form.clearOnCloseHint")}>
                <div className="grid grid-cols-2 gap-2 pt-1.5">
                  {CLEAR_KINDS.map((k) => (
                    <Checkbox
                      key={k}
                      checked={s.clearOnClose[k]}
                      disabled={s.ephemeral}
                      onChange={(v) => patch({ clearOnClose: { ...s.clearOnClose, [k]: v } })}
                      label={t(`profiles.clear.${k}`)}
                    />
                  ))}
                </div>
              </Row>
            </div>
          )}

          {tab === "extensions" && <ExtensionsTab engine={s.engine} groupId={s.groupId} value={s.extensions ?? []} onChange={(extensions) => patch({ extensions })} />}

          {tab === "security" && mode === "create" && (
            <div>
              <p className="mb-2 text-xs text-muted">{t("profiles.password.explain")}</p>
              <Row label={t("profiles.password.new")}>
                <Input className="w-full" type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
              </Row>
              {password && (
                <>
                  <Row label={t("profiles.password.repeat")}>
                    <Input className="w-full" type="password" autoComplete="new-password" value={password2} onChange={(e) => setPassword2(e.target.value)} />
                  </Row>
                  <Row label={t("profiles.password.hint")}>
                    <Input className="w-full" value={hint} onChange={(e) => setHint(e.target.value)} />
                  </Row>
                  <Row label={t("profiles.password.encryptData")} hint={t("profiles.password.encryptDataHint")}>
                    <Switch checked={encryptData} onChange={setEncryptData} />
                  </Row>
                  <p className="mt-2 text-xs text-warning">{t("profiles.password.noRecovery")}</p>
                </>
              )}
            </div>
          )}

          {tab === "notes" && (
            <RichTextEditor className="h-[400px]" value={s.notes} onChange={(notes) => patch({ notes })} placeholder={t("profiles.form.notesPlaceholder")} />
          )}
        </div>
      </div>
    </Dialog>
  );
}

/** The library's extensions for the profile's engine; the group's come ticked. */
function ExtensionsTab({ engine, groupId, value, onChange }: { engine: EngineId; groupId: string | null; value: string[]; onChange: (ids: string[]) => void }) {
  const { t } = useTranslation();
  const list = useExtensions((x) => x.list);
  const loaded = useExtensions((x) => x.loaded);
  const refresh = useExtensions((x) => x.refresh);
  const group = useProfiles((x) => x.library.groups.find((g) => g.id === groupId));
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    wireExtensions();
    if (!loaded) void refresh();
  }, [loaded, refresh]);
  const mine = list.filter((e) => e.engine === engine).sort((a, b) => a.name.localeCompare(b.name));
  const locked = new Map((group?.extensions ?? []).map((id) => [id, group?.name ?? ""] as [string, string]));
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted">{t("profiles.form.extensionsHint", { engine: engine === "camouwolf" ? "Camouwolf" : "Camoucat" })}</p>
      <ExtensionChecklist list={mine} value={value} onChange={onChange} locked={locked} />
      <Button size="sm" onClick={() => setAdding(true)}>
        <Plus size={14} /> {t("extensions.addTitle")}
      </Button>
      {adding && (
        <AddExtensionDialog
          onClose={() => setAdding(false)}
          onAdded={(e) => {
            if (e.engine === engine) onChange([...new Set([...value, e.id])]);
          }}
        />
      )}
    </div>
  );
}
