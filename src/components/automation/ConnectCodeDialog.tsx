/** "Connect with code…" on a profile: where it is driven from, and code for it. */
import { Check, Copy } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CodeSamples } from "@/components/automation/CodeSamples";
import { Button, Dialog, IconButton, Switch } from "@/components/ui";
import { type Automation, automationApi, useApiStatus, wireApiStatus } from "@/lib/automation";
import { errorMessage } from "@/lib/ipc";
import { profilesApi, useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";

function Endpoint({ label, value }: { label: string; value: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="w-28 shrink-0 text-muted">{label}</span>
      <code className="min-w-0 flex-1 truncate rounded bg-panel-2 px-2 py-1 font-mono select-text">{value}</code>
      <IconButton
        label={t("automation.samples.copy")}
        onClick={() => {
          void navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? <Check size={14} /> : <Copy size={14} />}
      </IconButton>
    </div>
  );
}

export function ConnectCodeDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const { t } = useTranslation();
  const p = useProfiles((s) => s.profiles[id]);
  const settings = useApp((s) => s.settings);
  const navigate = useApp((s) => s.navigate);
  const toast = useApp((s) => s.toast);
  const status = useApiStatus((s) => s.status);
  const [live, setLive] = useState<Automation | null>(null);
  const running = p?.run?.state === "running" || p?.run?.state === "unresponsive";

  useEffect(() => wireApiStatus(), []);
  useEffect(() => {
    setLive(null);
    if (!running) return;
    automationApi.endpoints(id).then(setLive, () => setLive(null));
  }, [id, running]);
  if (!p || !settings) return null;
  const fo = (p.fingerprintOptions ?? {}) as { remoteDebugging?: boolean };
  const setCdp = async (v: boolean) => {
    try {
      await profilesApi.update(id, { fingerprintOptions: { ...fo, remoteDebugging: v } });
    } catch (e) {
      toast("error", errorMessage(e));
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={t("automation.connect.title", { name: p.name })}
      width="max-w-3xl"
      footer={
        <Button variant="primary" onClick={onClose}>
          {t("common.close")}
        </Button>
      }
    >
      <div className="flex flex-col gap-4">
        {!settings.apiEnabled && (
          <div className="flex items-center gap-3 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
            <span className="flex-1">{t("automation.connect.apiOff")}</span>
            <Button
              size="sm"
              onClick={() => {
                onClose();
                navigate("automation");
              }}
            >
              {t("automation.connect.openApi")}
            </Button>
          </div>
        )}
        <div className="flex flex-col gap-1.5">
          <div className="text-xs font-medium">{running ? t("automation.connect.liveTitle") : t("automation.connect.notRunning")}</div>
          {live && (
            <>
              <Endpoint label="Playwright" value={live.playwright.wsEndpoint} />
              {live.cdp && <Endpoint label="CDP (Puppeteer)" value={live.cdp.wsEndpoint} />}
              <p className="text-[11px] text-muted">{t("automation.connect.liveHint", { type: live.playwright.browserType })}</p>
            </>
          )}
        </div>
        {p.engine === "camouwolf" && (
          <label className="flex items-start justify-between gap-4 rounded-lg border border-line px-3 py-2.5">
            <span className="min-w-0">
              <span className="block text-sm">{t("profiles.fp.remoteDebugging")}</span>
              <span className="block text-xs text-muted">{t("profiles.fp.remoteDebuggingHint")}</span>
            </span>
            <Switch checked={!!fo.remoteDebugging} onChange={(v) => void setCdp(v)} label={t("profiles.fp.remoteDebugging")} />
          </label>
        )}
        {p.engine === "camouwolf" && live && !!fo.remoteDebugging !== !!live.cdp && (
          <p className="-mt-2 text-xs text-warning">{t("automation.connect.reopen")}</p>
        )}
        <CodeSamples input={{ url: status?.url || `http://127.0.0.1:${settings.apiPort}`, token: settings.apiToken, id: p.id, name: p.name, engine: p.engine }} />
      </div>
    </Dialog>
  );
}
