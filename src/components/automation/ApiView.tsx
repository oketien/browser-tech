/**
 * The local API (group I, items 74 to 77): turn it on, its address and token,
 * the MCP server for AI clients (80), code that drives a profile, the SDKs and
 * the list of routes.
 */
import { save as saveDialog } from "@tauri-apps/plugin-dialog";
import { Check, Copy, Download, Eye, EyeOff, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { CodeSamples } from "@/components/automation/CodeSamples";
import { askConfirm } from "@/components/Prompt";
import { Badge, Button, Card, cx, Field, IconButton, Input, Select, Switch } from "@/components/ui";
import { agentApi } from "@/lib/agent";
import { automationApi, ROUTES, useApiStatus, wireApiStatus } from "@/lib/automation";
import { errorMessage } from "@/lib/ipc";
import { useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";

const METHOD_COLOR: Record<string, string> = { GET: "#0ea5e9", POST: "#10b981", PATCH: "#f59e0b", DELETE: "#ef4444" };

function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  return {
    copied,
    copy: async (key: string, text: string) => {
      await navigator.clipboard.writeText(text);
      setCopied(key);
      setTimeout(() => setCopied(null), 1500);
    },
  };
}

export function ApiView() {
  const { t } = useTranslation();
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const setSettingsLocal = useApp((s) => s.setSettingsLocal);
  const toast = useApp((s) => s.toast);
  const status = useApiStatus((s) => s.status);
  const profiles = useProfiles((s) => s.profiles);
  const [port, setPort] = useState(String(settings?.apiPort ?? 50325));
  const [reveal, setReveal] = useState(false);
  const [profileId, setProfileId] = useState<string>("");
  const { copied, copy } = useCopy();

  useEffect(() => wireApiStatus(), []);
  useEffect(() => setPort(String(settings?.apiPort ?? 50325)), [settings?.apiPort]);

  const list = useMemo(() => Object.values(profiles).filter((p) => !p.deletedAt).sort((a, b) => a.name.localeCompare(b.name)), [profiles]);
  const profile = list.find((p) => p.id === profileId) ?? list[0];
  if (!settings) return null;
  const enabled = settings.apiEnabled;
  const url = status?.url || `http://127.0.0.1:${settings.apiPort}`;
  const token = settings.apiToken;

  const savePort = () => {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1024 || n > 65535) {
      toast("error", t("automation.api.badPort"));
      setPort(String(settings.apiPort));
      return;
    }
    if (n !== settings.apiPort) void updateSettings({ apiPort: n });
  };
  const regenerate = async () => {
    if (!(await askConfirm(t("automation.api.regenerateTitle"), t("automation.api.regenerateBody"), { danger: true, confirmLabel: t("automation.api.regenerate") }))) return;
    try {
      setSettingsLocal(await automationApi.regenerateToken());
      toast("success", t("automation.api.regenerated"));
    } catch (e) {
      toast("error", errorMessage(e));
    }
  };
  const saveSdk = async (kind: "python" | "node") => {
    const path = await saveDialog({
      defaultPath: kind === "python" ? "camou_manager.py" : "camou-manager.mjs",
      filters: [{ name: kind === "python" ? "Python" : "JavaScript", extensions: [kind === "python" ? "py" : "mjs"] }],
    });
    if (!path) return;
    try {
      await automationApi.saveSdk(kind, path);
      toast("success", t("automation.sdk.saved", { path }));
    } catch (e) {
      toast("error", errorMessage(e));
    }
  };

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-4xl flex-col gap-5 p-6">
        <Card>
          <Field label={t("automation.api.enable")} hint={t("automation.api.enableHint")}>
            <Switch checked={enabled} onChange={(v) => void updateSettings({ apiEnabled: v })} label={t("automation.api.enable")} />
          </Field>
          <Field
            label={t("automation.api.state")}
            hint={
              status?.error
                ? t("automation.api.portError", { port: status.port, error: status.error })
                : status?.running
                  ? t("automation.api.requests", { count: status.requests })
                  : t("automation.api.offHint")
            }
          >
            {status?.running ? (
              <Badge color="#10b981">{t("automation.api.running")}</Badge>
            ) : status?.error ? (
              <Badge color="#ef4444">{t("automation.api.failed")}</Badge>
            ) : (
              <Badge>{t("automation.api.off")}</Badge>
            )}
          </Field>
          <Field label={t("automation.api.address")} hint={t("automation.api.addressHint")}>
            <code className="rounded bg-panel-2 px-2 py-1 font-mono text-xs select-text">{url}</code>
            <IconButton label={t("automation.samples.copy")} onClick={() => void copy("url", url)}>
              {copied === "url" ? <Check size={15} /> : <Copy size={15} />}
            </IconButton>
          </Field>
          <Field label={t("automation.api.port")} hint={t("automation.api.portHint")}>
            <Input
              className="w-24 text-right"
              inputMode="numeric"
              value={port}
              onChange={(e) => setPort(e.target.value.replace(/\D/g, "").slice(0, 5))}
              onBlur={savePort}
              onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            />
          </Field>
          <Field label={t("automation.api.token")} hint={t("automation.api.tokenHint")}>
            {token ? (
              <>
                <code className="max-w-[260px] truncate rounded bg-panel-2 px-2 py-1 font-mono text-xs select-text">{reveal ? token : "•".repeat(24)}</code>
                <IconButton label={reveal ? t("automation.api.hideToken") : t("automation.api.showToken")} onClick={() => setReveal((x) => !x)}>
                  {reveal ? <EyeOff size={15} /> : <Eye size={15} />}
                </IconButton>
                <IconButton label={t("automation.samples.copy")} onClick={() => void copy("token", token)}>
                  {copied === "token" ? <Check size={15} /> : <Copy size={15} />}
                </IconButton>
                <IconButton label={t("automation.api.regenerate")} onClick={() => void regenerate()}>
                  <RefreshCw size={15} />
                </IconButton>
              </>
            ) : (
              <span className="text-xs text-muted">{t("automation.api.noToken")}</span>
            )}
          </Field>
        </Card>

        <McpCard url={url} token={token} apiOn={enabled && !!status?.running} />

        <Card className="p-5">
          <div className="mb-1 flex items-center gap-3">
            <h2 className="text-sm font-semibold">{t("automation.samples.title")}</h2>
            <div className="flex-1" />
            {list.length > 0 && (
              <Select<string>
                label={t("automation.samples.profile")}
                value={profile?.id ?? ""}
                onChange={setProfileId}
                className="max-w-[240px]"
                options={list.map((p) => ({ value: p.id, label: `${p.name} · ${p.engine === "camouwolf" ? "Camouwolf" : "Camoucat"}` }))}
              />
            )}
          </div>
          <p className="mb-3 text-xs text-muted">{t("automation.samples.hint")}</p>
          {!enabled && <p className="mb-3 text-xs text-warning">{t("automation.samples.turnOn")}</p>}
          <CodeSamples
            input={{
              url,
              token,
              id: profile?.id ?? "PROFILE_ID",
              name: profile?.name ?? "",
              engine: profile?.engine ?? "camouwolf",
            }}
          />
        </Card>

        <Card className="p-5">
          <h2 className="mb-1 text-sm font-semibold">{t("automation.sdk.title")}</h2>
          <p className="mb-3 text-xs text-muted">{t("automation.sdk.hint")}</p>
          <div className="flex flex-wrap gap-2">
            <Button onClick={() => void saveSdk("python")}>
              <Download size={14} /> {t("automation.sdk.savePython")}
            </Button>
            <Button onClick={() => void saveSdk("node")}>
              <Download size={14} /> {t("automation.sdk.saveNode")}
            </Button>
          </div>
          <p className="mt-3 text-xs text-muted">{t("automation.sdk.discovery")}</p>
        </Card>

        <Card className="p-5">
          <h2 className="mb-1 text-sm font-semibold">{t("automation.routes.title")}</h2>
          <p className="mb-3 text-xs text-muted">{t("automation.routes.hint")}</p>
          <div className="divide-y divide-line rounded-lg border border-line">
            {ROUTES.map((r) => (
              <div key={`${r.method} ${r.path}`} className="flex items-center gap-3 px-3 py-2 text-xs">
                <span className={cx("w-14 shrink-0 font-mono font-semibold")} style={{ color: METHOD_COLOR[r.method] }}>
                  {r.method}
                </span>
                <code className="w-[300px] shrink-0 truncate font-mono select-text">{r.path}</code>
                <span className="min-w-0 text-muted">{t(`automation.routes.${r.key}`)}</span>
              </div>
            ))}
          </div>
        </Card>
      </div>
    </div>
  );
}

type McpClient = "claudeCode" | "claudeDesktop" | "cursor" | "vscode";

/** The MCP server (80): how AI clients reach it, ready to paste. */
function McpCard({ url, token, apiOn }: { url: string; token: string; apiOn: boolean }) {
  const { t } = useTranslation();
  const settings = useApp((s) => s.settings);
  const updateSettings = useApp((s) => s.updateSettings);
  const [client, setClient] = useState<McpClient>("claudeCode");
  const [reveal, setReveal] = useState(false);
  const [command, setCommand] = useState<string | null>(null);
  const { copied, copy } = useCopy();
  useEffect(() => {
    void agentApi.mcpCommand().then((c) => setCommand(c.command), () => undefined);
  }, []);
  if (!settings) return null;
  const on = settings.mcpEnabled;
  const endpoint = `${url}/mcp`;
  const snippet = (tok: string) => {
    switch (client) {
      case "claudeCode":
        return `claude mcp add --transport http camou-manager ${endpoint} \\\n  --header "Authorization: Bearer ${tok}"`;
      case "claudeDesktop":
        return JSON.stringify({ mcpServers: { "camou-manager": { command: command ?? "camou-manager", args: ["--mcp"] } } }, null, 2);
      case "cursor":
        return JSON.stringify({ mcpServers: { "camou-manager": { url: endpoint, headers: { Authorization: `Bearer ${tok}` } } } }, null, 2);
      case "vscode":
        return JSON.stringify({ servers: { "camou-manager": { type: "http", url: endpoint, headers: { Authorization: `Bearer ${tok}` } } } }, null, 2);
    }
  };
  const shown = snippet(reveal ? token : "•".repeat(12));
  return (
    <Card className="p-5">
      <div className="mb-1 flex items-center gap-3">
        <h2 className="text-sm font-semibold">{t("automation.mcp.title")}</h2>
        {on && apiOn ? <Badge color="#10b981">{t("automation.api.running")}</Badge> : <Badge>{t("automation.api.off")}</Badge>}
        <div className="flex-1" />
        <Switch checked={on} onChange={(v) => void updateSettings({ mcpEnabled: v })} label={t("automation.mcp.enable")} />
      </div>
      <p className="mb-3 text-xs text-muted">{t("automation.mcp.hint")}</p>
      {!apiOn && <p className="mb-3 text-xs text-warning">{t("automation.mcp.needApi")}</p>}
      <div className="mb-3 flex items-center gap-2">
        <code className="rounded bg-panel-2 px-2 py-1 font-mono text-xs select-text">{endpoint}</code>
        <IconButton label={t("automation.samples.copy")} onClick={() => void copy("mcp-url", endpoint)}>
          {copied === "mcp-url" ? <Check size={15} /> : <Copy size={15} />}
        </IconButton>
      </div>
      <div className="mb-2 flex flex-wrap gap-1">
        {(["claudeCode", "claudeDesktop", "cursor", "vscode"] as McpClient[]).map((c) => (
          <button
            key={c}
            type="button"
            onClick={() => setClient(c)}
            className={cx("h-7 rounded-md border px-2.5 text-xs", c === client ? "border-accent bg-accent/10" : "border-line text-muted")}
          >
            {t(`automation.mcp.client_${c}`)}
          </button>
        ))}
      </div>
      <div className="relative">
        <pre className="overflow-x-auto rounded-lg bg-panel-2 p-3 pr-20 font-mono text-xs select-text">{shown}</pre>
        <div className="absolute top-2 right-2 flex gap-1">
          {client !== "claudeDesktop" && (
            <IconButton label={reveal ? t("automation.api.hideToken") : t("automation.api.showToken")} onClick={() => setReveal((x) => !x)}>
              {reveal ? <EyeOff size={14} /> : <Eye size={14} />}
            </IconButton>
          )}
          <IconButton label={t("automation.samples.copy")} onClick={() => void copy("mcp-snippet", snippet(token))}>
            {copied === "mcp-snippet" ? <Check size={14} /> : <Copy size={14} />}
          </IconButton>
        </div>
      </div>
      <p className="mt-2 text-xs text-muted">{t(`automation.mcp.where_${client}`)}</p>
      <p className="mt-1 text-xs text-muted">{client === "claudeDesktop" ? t("automation.mcp.stdioNote") : t("automation.mcp.tokenNote")}</p>
    </Card>
  );
}
