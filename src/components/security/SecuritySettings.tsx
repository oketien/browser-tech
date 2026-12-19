import { invoke } from "@tauri-apps/api/core";
import { relaunch } from "@tauri-apps/plugin-process";
import { KeyRound, RefreshCw, ShieldAlert, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Card, cx, Dialog, Field } from "@/components/ui";
import i18n from "@/lib/i18n";
import { errorText } from "@/lib/profiles";
import { useApp } from "@/lib/store";

/** Where the vault key is and whether secrets can be read (vault.rs). */
export interface VaultStatus {
  health: "ready" | "unavailable" | "lost";
  store: "keyring" | "file";
  portable: boolean;
  /** Kept in a file because the system key store did not work. */
  keyringFallback: boolean;
  detail: string;
  /** Sealed values that did not open with the key there is (dropped). */
  lostValues: number;
  /** The key store answered after the start gave up: a restart opens it. */
  openedLate: boolean;
}

export const vaultApi = {
  status: () => invoke<VaultStatus | null>("vault_status"),
  reset: () => invoke<VaultStatus>("vault_reset"),
};

/** The system's key store, by the name people know it under. */
function storeName(os: string): string {
  if (os === "macos") return "Keychain";
  if (os === "windows") return "Windows Credential Manager";
  return "Secret Service (GNOME Keyring, KWallet)";
}

let checked = false;

/** Once at start: a vault that did not open is said at once, with a way to
 *  Settings; and when its key store answers late (an unlock prompt), a
 *  restart is offered. */
export async function checkVault() {
  if (checked) return;
  checked = true;
  const s = await vaultApi.status().catch(() => null);
  if (!s || s.health === "ready") return;
  const { toast, navigate } = useApp.getState();
  toast("error", i18n.t(`security.vault.${s.health}`), { label: i18n.t("security.open"), run: () => navigate("settings", "security") });
  if (s.health !== "unavailable") return;
  const timer = window.setInterval(async () => {
    const now = await vaultApi.status().catch(() => null);
    if (!now?.openedLate) return;
    window.clearInterval(timer);
    useApp.getState().toast("success", i18n.t("security.openedLate"), { label: i18n.t("security.restart"), run: () => void relaunch() });
  }, 3000);
}

export function SecuritySettings() {
  const { t } = useTranslation();
  const os = useApp((s) => s.info?.os ?? "");
  const toast = useApp((s) => s.toast);
  const [status, setStatus] = useState<VaultStatus | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void vaultApi.status().then(setStatus, () => setStatus(null));
  }, []);

  if (!status) return null;
  const ok = status.health === "ready";
  const where =
    status.store === "keyring"
      ? t("security.store.keyring", { name: storeName(os) })
      : status.portable
        ? t("security.store.portable")
        : t("security.store.file");

  return (
    <section id="settings-security" className="scroll-mt-4">
      <h2 className="mb-2 px-1 text-xs font-semibold uppercase tracking-wide text-muted">{t("settings.sections.security")}</h2>
      <Card>
        {!ok && (
          <div className={cx("flex items-start gap-3 border-b border-line px-5 py-3.5", status.openedLate ? "bg-success/10" : "bg-danger/10")}>
            <ShieldAlert size={18} className={cx("mt-0.5 shrink-0", status.openedLate ? "text-success" : "text-danger")} />
            <div className="min-w-0 flex-1 text-sm">
              <div className={cx("font-medium", status.openedLate ? "text-success" : "text-danger")}>{status.openedLate ? t("security.openedLate") : t(`security.vault.${status.health}`)}</div>
              {!status.openedLate && <div className="mt-1 text-xs text-muted">{t(`security.vault.${status.health}Hint`)}</div>}
              {status.detail && <div className="selectable mt-1 font-mono text-[11px] text-muted">{status.detail}</div>}
            </div>
            <div className="flex shrink-0 gap-2">
              <Button size="sm" variant={status.openedLate ? "primary" : undefined} onClick={() => void relaunch()}>
                <RefreshCw size={14} />
                {status.openedLate ? t("security.restart") : t("security.retry")}
              </Button>
              {status.health === "lost" && (
                <Button size="sm" variant="danger" onClick={() => setConfirm(true)}>
                  {t("security.reset")}
                </Button>
              )}
            </div>
          </div>
        )}
        <Field label={t("security.vaultTitle")} hint={t("security.vaultHint")}>
          <span
            className={cx(
              "inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 text-xs font-medium",
              ok ? "bg-success/15 text-success" : "bg-danger/15 text-danger",
            )}
          >
            {ok ? <ShieldCheck size={13} /> : <ShieldAlert size={13} />}
            {ok ? t("security.sealed") : t("security.notSealed")}
          </span>
        </Field>
        <Field
          label={t("security.whereTitle")}
          hint={
            <>
              {where}
              {status.keyringFallback && <span className="block text-warning">{t("security.fallbackHint")}</span>}
            </>
          }
        >
          <KeyRound size={16} className="text-muted" />
        </Field>
        {ok && status.lostValues > 0 && (
          <Field label={t("security.lostTitle")} hint={t("security.lostHint", { count: status.lostValues })}>
            <span />
          </Field>
        )}
        <Field label={t("security.logsTitle")} hint={t("security.logsHint")}>
          <span className="rounded-md bg-success/15 px-2 py-0.5 text-xs font-medium text-success">{t("common.on")}</span>
        </Field>
        <Field label={t("security.filesTitle")} hint={t(os === "windows" ? "security.filesHintWindows" : "security.filesHint")}>
          <span className="rounded-md bg-success/15 px-2 py-0.5 text-xs font-medium text-success">{t("common.on")}</span>
        </Field>
      </Card>
      <Dialog
        open={confirm}
        onClose={() => setConfirm(false)}
        title={t("security.reset")}
        footer={
          <>
            <Button onClick={() => setConfirm(false)}>{t("common.cancel")}</Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await vaultApi.reset();
                  await relaunch();
                } catch (e) {
                  toast("error", errorText(e));
                  setBusy(false);
                }
              }}
            >
              {t("security.resetConfirmButton")}
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">{t("security.resetConfirm")}</p>
      </Dialog>
    </section>
  );
}
