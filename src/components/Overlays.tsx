import { save } from "@tauri-apps/plugin-dialog";
import { AlertTriangle, CheckCircle2, ExternalLink, Info, Languages, Lightbulb, Link2, Plus, X } from "lucide-react";
import { Component, type ErrorInfo, type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import changelog from "../../CHANGELOG.md?raw";
import { api, errorMessage, type Theme } from "@/lib/ipc";
import { formatCombo, resolveShortcuts } from "@/lib/shortcuts";
import { runAction } from "@/lib/actions";
import { openLinksIn, suggestedLinkProfile } from "@/lib/links";
import { useProfiles } from "@/lib/profiles";
import { LANGUAGES } from "@/lib/languages";
import { useApp } from "@/lib/store";
import { Button, cx, Dialog, Segmented, Select } from "./ui";

/* ---------------------------------------------------------------- toasts */

export function Toasts() {
  const toasts = useApp((s) => s.toasts);
  const dismiss = useApp((s) => s.dismissToast);
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[70] flex w-80 flex-col gap-2" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className="animate-in pointer-events-auto flex items-start gap-2.5 rounded-xl border border-line bg-panel px-3.5 py-3 text-sm shadow-xl"
        >
          {t.kind === "success" && <CheckCircle2 size={17} className="mt-px shrink-0 text-success" />}
          {t.kind === "error" && <AlertTriangle size={17} className="mt-px shrink-0 text-danger" />}
          {t.kind === "info" && <Info size={17} className="mt-px shrink-0 text-accent" />}
          <span className="selectable flex-1 break-words">{t.message}</span>
          {t.action && (
            <button
              type="button"
              className="shrink-0 font-medium text-accent hover:underline"
              onClick={() => {
                dismiss(t.id);
                t.action?.run();
              }}
            >
              {t.action.label}
            </button>
          )}
          <button type="button" aria-label="Dismiss" onClick={() => dismiss(t.id)} className="text-muted hover:text-fg">
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------ onboarding */

export function Onboarding() {
  const { t } = useTranslation();
  const open = useApp((s) => s.onboardingOpen);
  const setOpen = useApp((s) => s.setOnboardingOpen);
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const [step, setStep] = useState(0);
  if (!open || !settings) return null;
  const combo = formatCombo(resolveShortcuts(settings.shortcuts).commandPalette);
  const steps = [
    { title: t("onboarding.step1Title"), body: t("onboarding.step1Body") },
    { title: t("onboarding.step2Title"), body: t("onboarding.step2Body") },
    { title: t("onboarding.step3Title"), body: t("onboarding.step3Body", { combo }) },
    { title: t("onboarding.step4Title"), body: t("onboarding.step4Body") },
  ];
  const last = step === steps.length - 1;
  const finish = () => {
    setOpen(false);
    setStep(0);
    if (!settings.onboardingDone) void updateSettings({ onboardingDone: true });
  };
  return (
    <Dialog
      open
      onClose={finish}
      title={steps[step].title}
      footer={
        <>
          {!last && (
            <Button variant="ghost" onClick={finish}>
              {t("common.skip")}
            </Button>
          )}
          {step > 0 && <Button onClick={() => setStep(step - 1)}>{t("common.back")}</Button>}
          <Button variant="primary" onClick={() => (last ? finish() : setStep(step + 1))}>
            {last ? t("onboarding.start") : t("common.next")}
          </Button>
        </>
      }
    >
      <p className="text-sm leading-relaxed text-muted">{steps[step].body}</p>
      {step === 0 && (
        <div className="mt-5 space-y-4">
          <div className="flex items-center justify-between">
            {/* The 文A icon says "language" to someone who cannot read the label. */}
            <span className="flex items-center gap-1.5 text-sm font-medium">
              <Languages size={15} className="text-muted" />
              {t("onboarding.chooseLanguage")}
            </span>
            <Select
              value={settings.language}
              onChange={(language) => void updateSettings({ language })}
              options={LANGUAGES.map((l) => ({ value: l.code, label: l.name }))}
              label={t("onboarding.chooseLanguage")}
            />
          </div>
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium">{t("onboarding.chooseTheme")}</span>
            <Segmented<Theme>
              value={settings.theme}
              onChange={(theme) => void updateSettings({ theme })}
              options={[
                { value: "system", label: t("settings.themeSystem") },
                { value: "light", label: t("settings.themeLight") },
                { value: "dark", label: t("settings.themeDark") },
              ]}
            />
          </div>
        </div>
      )}
      <div className="mt-6 flex justify-center gap-1.5">
        {steps.map((s, i) => (
          <span key={s.title} className={cx("h-1.5 rounded-full transition-all", i === step ? "w-5 bg-accent" : "w-1.5 bg-line")} />
        ))}
      </div>
    </Dialog>
  );
}

/* -------------------------------------------------------------- what's new */

/** The changelog section of one version, or the newest one. */
function changelogSection(version: string): string[] {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.trim() === `## ${version}`);
  const from = start >= 0 ? start + 1 : lines.findIndex((l) => l.startsWith("## ")) + 1;
  const out: string[] = [];
  for (const line of lines.slice(from)) {
    if (line.startsWith("## ")) break;
    if (line.trim()) out.push(line);
  }
  return out;
}

function renderInline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`)/g).map((part, i) =>
    part.startsWith("`") ? (
      <code key={i} className="rounded bg-panel-2 px-1 font-mono text-xs">
        {part.slice(1, -1)}
      </code>
    ) : (
      part
    ),
  );
}

export function WhatsNew() {
  const { t } = useTranslation();
  const open = useApp((s) => s.whatsNewOpen);
  const setOpen = useApp((s) => s.setWhatsNewOpen);
  const version = useApp((s) => s.info?.version ?? "");
  const lines = useMemo(() => changelogSection(version), [version]);
  return (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      title={t("whatsNew.title", { version })}
      footer={
        <Button variant="primary" onClick={() => setOpen(false)}>
          {t("common.ok")}
        </Button>
      }
    >
      <ul className="space-y-2 text-sm">
        {lines.map((line) =>
          line.startsWith("- ") ? (
            <li key={line} className="flex gap-2">
              <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-accent" />
              <span>{renderInline(line.slice(2))}</span>
            </li>
          ) : (
            <li key={line} className="font-semibold">
              {renderInline(line.replace(/^#+\s*/, ""))}
            </li>
          ),
        )}
      </ul>
    </Dialog>
  );
}

/* ------------------------------------------------------------ bug report */

export function BugReportDialog() {
  const { t } = useTranslation();
  const open = useApp((s) => s.reportOpen);
  const setOpen = useApp((s) => s.setReportOpen);
  const toast = useApp((s) => s.toast);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const exportReport = async () => {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    const path = await save({
      defaultPath: `camou-manager-report-${stamp}.zip`,
      filters: [{ name: "Zip", extensions: ["zip"] }],
    });
    if (!path) return;
    setBusy(true);
    try {
      await api.exportBugReport(path, note);
      toast("success", t("settings.reportSaved"));
      setNote("");
      setOpen(false);
    } catch (e) {
      toast("error", t("errors.generic", { message: errorMessage(e) }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={() => setOpen(false)}
      title={t("settings.exportReport")}
      footer={
        <>
          <Button onClick={() => setOpen(false)}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={busy} onClick={() => void exportReport()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-muted">{t("settings.exportReportHint")}</p>
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder={t("settings.reportNote")}
        rows={5}
        className="w-full resize-none rounded-lg border border-line bg-panel px-3 py-2 text-sm outline-none placeholder:text-muted focus:border-accent"
      />
    </Dialog>
  );
}

/* ------------------------------------------------------------ open links */

export function OpenLinkDialog() {
  const { t } = useTranslation();
  const links = useApp((s) => s.pendingLinks);
  const clear = useApp((s) => s.clearLinks);
  const toast = useApp((s) => s.toast);
  const updateSettings = useApp((s) => s.updateSettings);
  const remembered = useApp((s) => s.settings?.defaultLinkProfile);
  const all = useProfiles((s) => s.profiles);
  // A profile dialog (creating one from here, a password prompt) goes on top: this one waits.
  const profileDialog = useProfiles((s) => s.dialog !== null);
  const profiles = useMemo(
    () => Object.values(all).filter((p) => !p.deletedAt).sort((a, b) => a.name.localeCompare(b.name)),
    [all],
  );
  const [picked, setPicked] = useState("");
  const [remember, setRemember] = useState(false);
  if (links.length === 0 || profileDialog) return null;
  // The list always shows a profile as chosen, so Open must work for it as shown.
  const chosen = profiles.some((p) => p.id === picked) ? picked : suggestedLinkProfile(profiles, remembered);
  const copy = async () => {
    await navigator.clipboard.writeText(links.join("\n"));
    toast("success", t("common.copied"));
  };
  // The next links start from the suggestion again.
  const close = () => {
    clear();
    setPicked("");
    setRemember(false);
  };
  const open = () => {
    const list = links;
    if (remember) void updateSettings({ defaultLinkProfile: chosen, askProfileForLinks: false });
    close();
    // Not opened (it failed, the toast says why): ask again rather than lose the links.
    void openLinksIn(chosen, list).then((ok) => ok || useApp.getState().addLinks(list));
  };
  return (
    <Dialog
      open
      onClose={close}
      title={t("links.title")}
      footer={
        <>
          <Button onClick={() => void copy()}>{t("links.copyLinks")}</Button>
          <Button onClick={close}>{t("links.dismiss")}</Button>
          {profiles.length === 0 ? (
            <Button variant="primary" onClick={() => runAction("newProfile")}>
              <Plus size={15} />
              {t("links.createProfile")}
            </Button>
          ) : (
            <Button variant="primary" disabled={!chosen} onClick={open}>
              <ExternalLink size={15} />
              {t("common.open")}
            </Button>
          )}
        </>
      }
    >
      <div className="mb-3 text-xs text-muted">{t("links.count", { count: links.length })}</div>
      <ul className="mb-4 max-h-40 space-y-1.5 overflow-y-auto">
        {links.map((l) => (
          <li key={l} className="selectable flex items-center gap-2 rounded-lg bg-panel-2 px-3 py-2 font-mono text-xs break-all">
            <Link2 size={13} className="shrink-0 text-muted" />
            {l}
          </li>
        ))}
      </ul>
      {profiles.length === 0 ? (
        <p className="text-sm text-muted">{t("links.noProfiles")}</p>
      ) : (
        <div className="space-y-3">
          <Select value={chosen} onChange={setPicked} options={profiles.map((p) => ({ value: p.id, label: p.name }))} className="w-full" />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
            {t("links.remember")}
          </label>
        </div>
      )}
    </Dialog>
  );
}

/* ------------------------------------------------------------------ tips */

const TIP_IDS = ["palette", "tray", "defaultBrowser", "shortcuts", "logs", "portable"] as const;

export function TipBanner() {
  const { t } = useTranslation();
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const [offset, setOffset] = useState(() => Math.floor(Math.random() * TIP_IDS.length));
  if (!settings?.showTips || !settings.onboardingDone) return null;
  const remaining = TIP_IDS.filter((id) => !settings.dismissedTips.includes(id));
  if (remaining.length === 0) return null;
  const id = remaining[offset % remaining.length];
  const combo = formatCombo(resolveShortcuts(settings.shortcuts).commandPalette);
  return (
    <div className="flex items-center gap-3 border-b border-line bg-accent/8 px-6 py-2 text-sm">
      <Lightbulb size={15} className="shrink-0 text-accent" />
      <span className="flex-1 text-muted">
        <span className="mr-1.5 font-medium text-fg">{t("tips.title")}:</span>
        {t(`tips.${id}`, { combo })}
      </span>
      {remaining.length > 1 && (
        <button type="button" className="text-xs text-muted hover:text-fg" onClick={() => setOffset(offset + 1)}>
          {t("tips.next")}
        </button>
      )}
      <button
        type="button"
        className="text-xs text-muted hover:text-fg"
        onClick={() => void updateSettings({ dismissedTips: [...settings.dismissedTips, id] })}
      >
        {t("tips.dismiss")}
      </button>
    </div>
  );
}

/* ---------------------------------------------------------- error boundary */

export class ErrorBoundary extends Component<{ children: ReactNode; fallback: (reset: () => void) => ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    void api.log("error", `UI crash: ${error.message}\n${error.stack ?? ""}\n${info.componentStack ?? ""}`);
  }
  render() {
    return this.state.failed ? this.props.fallback(() => this.setState({ failed: false })) : this.props.children;
  }
}
