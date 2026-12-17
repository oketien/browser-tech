import { RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Card, cx, Kbd, PageHeader } from "@/components/ui";
import { ACTION_IDS, comboFromEvent, formatCombo, needsModifier, resolveShortcuts, SHORTCUT_ACTIONS, type ShortcutAction } from "@/lib/shortcuts";
import { useApp } from "@/lib/store";

/** While set, the global shortcut handler ignores key presses. */
export let recordingShortcut = false;

export function ShortcutsPage() {
  const { t } = useTranslation();
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const [recording, setRecording] = useState<ShortcutAction | null>(null);

  useEffect(() => {
    recordingShortcut = recording !== null;
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecording(null);
        return;
      }
      if (e.key === "Backspace" || e.key === "Delete") {
        void updateSettings({ shortcuts: { [recording]: "" } });
        setRecording(null);
        return;
      }
      const combo = comboFromEvent(e);
      if (!combo || needsModifier(combo)) return;
      // Same as the default: drop the override instead of storing a copy.
      const value = combo === SHORTCUT_ACTIONS[recording] ? null : combo;
      void updateSettings({ shortcuts: { [recording]: value } });
      setRecording(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      recordingShortcut = false;
    };
  }, [recording, updateSettings]);

  if (!settings) return null;
  const resolved = resolveShortcuts(settings.shortcuts);
  const owners = new Map<string, ShortcutAction[]>();
  for (const id of ACTION_IDS) {
    const c = resolved[id];
    if (c) owners.set(c, [...(owners.get(c) ?? []), id]);
  }
  const resetAll = () => {
    const patch: Record<string, null> = {};
    for (const id of Object.keys(settings.shortcuts)) patch[id] = null;
    void updateSettings({ shortcuts: patch });
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("shortcuts.title")}
        actions={
          <Button size="sm" onClick={resetAll} disabled={Object.keys(settings.shortcuts).length === 0}>
            <RotateCcw size={14} />
            {t("shortcuts.resetAll")}
          </Button>
        }
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-6 py-6">
          <p className="mb-4 text-sm text-muted">{t("shortcuts.hint")}</p>
          <Card>
            {ACTION_IDS.map((id) => {
              const combo = resolved[id];
              const clash = combo ? (owners.get(combo) ?? []).filter((o) => o !== id) : [];
              const custom = id in settings.shortcuts;
              return (
                <div key={id} className="flex items-center justify-between gap-4 border-b border-line px-5 py-2.5 last:border-b-0">
                  <div>
                    <div className="text-sm">{t(`shortcuts.actions.${id}`)}</div>
                    {clash.length > 0 && (
                      <div className="text-xs text-warning">{t("shortcuts.conflict", { action: t(`shortcuts.actions.${clash[0]}`) })}</div>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    {custom && (
                      <button
                        type="button"
                        className="text-xs text-muted hover:text-fg"
                        onClick={() => void updateSettings({ shortcuts: { [id]: null } })}
                        title={t("common.reset")}
                      >
                        <RotateCcw size={13} />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setRecording(recording === id ? null : id)}
                      className={cx(
                        "min-w-32 rounded-lg border px-2.5 py-1 text-right transition-colors",
                        recording === id ? "border-accent bg-accent/10" : "border-transparent hover:border-line",
                      )}
                    >
                      {recording === id ? (
                        <span className="text-xs text-accent">{t("shortcuts.press")}</span>
                      ) : combo ? (
                        <Kbd>{formatCombo(combo)}</Kbd>
                      ) : (
                        <span className="text-xs text-muted">{t("shortcuts.none")}</span>
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </Card>
        </div>
      </div>
    </div>
  );
}
