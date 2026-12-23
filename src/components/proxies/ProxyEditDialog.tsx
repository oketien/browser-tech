import { open as openFile } from "@tauri-apps/plugin-dialog";
import { Activity, FileUp, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog, Input, Segmented, Select, Textarea } from "@/components/ui";
import { type EngineId, errorMessage } from "@/lib/ipc";
import { isTunnel, NO_PROXY, parseProxy, tunnelLabel } from "@/lib/profiles";
import { EMPTY_PROXY, flag, type LibraryKind, type ProxyCheck, type ProxyEntry, proxiesApi } from "@/lib/proxies";
import { useApp } from "@/lib/store";

export type EditMode = "proxy" | "link" | "vpn";

export const modeOf = (kind: string): EditMode => (kind === "xray" ? "link" : isTunnel(kind) ? "vpn" : "proxy");

/** Asks for a WireGuard or AmneziaWG .conf and returns its text and name. */
export async function pickVpnConfig(): Promise<{ text: string; name: string } | null> {
  const path = await openFile({ multiple: false, filters: [{ name: "WireGuard", extensions: ["conf"] }] });
  if (typeof path !== "string") return null;
  const text = await proxiesApi.readFile(path);
  return { text, name: path.split(/[\\/]/).pop()?.replace(/\.conf$/i, "") ?? "" };
}

/** Add or change one proxy of the library: a proxy, a V2Ray-family link, or a WireGuard/AmneziaWG config. */
export function ProxyEditDialog({
  entry,
  groups,
  defaultGroup,
  initialMode,
  onClose,
}: {
  entry: ProxyEntry | null;
  groups: string[];
  defaultGroup: string;
  initialMode?: EditMode;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [e, setE] = useState<ProxyEntry>(
    entry ?? { ...EMPTY_PROXY, group: defaultGroup, kind: initialMode === "link" ? "xray" : initialMode === "vpn" ? "wireguard" : "http" },
  );
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<ProxyCheck | null>(null);
  const patch = (p: Partial<ProxyEntry>) => setE((x) => ({ ...x, ...p }));
  const mode = modeOf(e.kind);
  const valid = mode === "proxy" ? !!e.host.trim() && e.port > 0 : !!e.config.trim();
  const setMode = (m: EditMode) => {
    setTested(null);
    patch({ kind: m === "link" ? "xray" : m === "vpn" ? "wireguard" : "http", config: "", host: "", port: 0 });
  };

  // The link as the engine reads it: its server, or why it cannot run, and what it will not do as asked.
  const [read, setRead] = useState<{ label: string; warnings: string[] } | { error: string } | null>(null);
  useEffect(() => {
    if (mode !== "link" || !e.config.trim()) return setRead(null);
    let live = true;
    const timer = window.setTimeout(() => {
      proxiesApi
        .describe(e.config)
        .then((d) => live && setRead({ label: `${tunnelLabel({ kind: "xray", config: e.config })} · ${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`, warnings: d.warnings ?? [] }))
        .catch((err) => live && setRead({ error: errorMessage(err) }));
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [mode, e.config]);

  const save = async () => {
    setBusy(true);
    try {
      await proxiesApi.save(e);
      onClose();
    } catch (err) {
      toast("error", errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setBusy(true);
    setTested(null);
    try {
      setTested(await proxiesApi.checkSettings({ ...NO_PROXY, kind: e.kind, host: e.host, port: e.port, username: e.username, password: e.password, config: e.config }));
    } catch (err) {
      toast("error", errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={onClose}
      title={entry ? t("proxies.editTitle") : t("proxies.addTitle")}
      footer={
        <>
          <Button disabled={busy || !valid} onClick={() => void test()} className="mr-auto">
            <Activity size={14} />
            {t("proxies.test")}
          </Button>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={busy || !valid} onClick={() => void save()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        {!entry && (
          <Segmented<EditMode>
            value={mode}
            onChange={setMode}
            options={[
              { value: "proxy", label: t("proxies.kinds.proxy") },
              { value: "link", label: t("proxies.kinds.link") },
              { value: "vpn", label: t("proxies.kinds.vpn") },
            ]}
          />
        )}
        {mode === "proxy" && (
          <div className="flex gap-2">
            <Input className="flex-1" value={paste} placeholder="socks5://user:pass@1.2.3.4:1080" onChange={(x) => setPaste(x.target.value)} />
            <Button
              disabled={!paste.trim()}
              onClick={() => {
                const p = parseProxy(paste);
                if (!p || p.kind === "none") return toast("error", t("profiles.form.errors.proxyParse"));
                patch({ ...(p as Partial<ProxyEntry>), kind: (p.kind ?? e.kind) as LibraryKind });
                setPaste("");
              }}
            >
              {t("proxies.fill")}
            </Button>
          </div>
        )}
        <Labeled label={t("proxies.name")}>
          <Input className="w-full" value={e.name} placeholder={mode === "link" ? t("proxies.nameFromLink") : t("proxies.namePlaceholder")} onChange={(x) => patch({ name: x.target.value })} />
        </Labeled>
        {mode === "link" && (
          <Labeled label={t("proxies.link")} hint={t("proxies.linkHint")}>
            <Textarea
              className="h-24 w-full font-mono text-xs"
              spellCheck={false}
              placeholder="vless://…  vmess://…  trojan://…  ss://…  hysteria2://…"
              value={e.config}
              onChange={(x) => patch({ config: x.target.value.trim() })}
            />
            {read && <LinkRead read={read} />}
          </Labeled>
        )}
        {mode === "vpn" && (
          <Labeled label={t("proxies.vpnConfig")} hint={t("proxies.vpnHint")}>
            <Textarea
              className="h-44 w-full font-mono text-xs"
              spellCheck={false}
              placeholder={"[Interface]\nPrivateKey = …\nAddress = 10.0.0.2/32\n\n[Peer]\nPublicKey = …\nEndpoint = vpn.example.com:51820"}
              value={e.config}
              onChange={(x) => patch({ config: x.target.value })}
            />
            <Button
              size="sm"
              className="mt-1"
              onClick={() =>
                void pickVpnConfig()
                  .then((f) => f && patch({ config: f.text, name: e.name || f.name }))
                  .catch((err) => toast("error", errorMessage(err)))
              }
            >
              <FileUp size={14} /> {t("proxies.fromFile")}
            </Button>
          </Labeled>
        )}
        {mode === "proxy" && (
          <>
            <div className="grid grid-cols-[8rem_1fr_6rem] gap-2">
              <Labeled label={t("profiles.form.proxyType")}>
                <Select<LibraryKind>
                  className="w-full"
                  value={e.kind}
                  onChange={(kind) => patch({ kind })}
                  options={(["http", "https", "socks4", "socks5"] as LibraryKind[]).map((k) => ({ value: k, label: k.toUpperCase() }))}
                />
              </Labeled>
              <Labeled label={t("profiles.form.proxyHost")}>
                <Input className="w-full" value={e.host} onChange={(x) => patch({ host: x.target.value.trim() })} />
              </Labeled>
              <Labeled label={t("proxies.port")}>
                <Input
                  className="w-full"
                  inputMode="numeric"
                  value={e.port || ""}
                  onChange={(x) => patch({ port: Math.max(0, Math.min(65535, Number(x.target.value) || 0)) })}
                />
              </Labeled>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <Labeled label={t("profiles.form.proxyUser")}>
                <Input className="w-full" autoComplete="off" value={e.username} onChange={(x) => patch({ username: x.target.value })} />
              </Labeled>
              <Labeled label={t("profiles.form.proxyPass")}>
                <Input className="w-full" type="password" autoComplete="new-password" value={e.password} onChange={(x) => patch({ password: x.target.value })} />
              </Labeled>
            </div>
          </>
        )}
        <div className="grid grid-cols-2 gap-2">
          <Labeled label={t("proxies.group")}>
            <Input className="w-full" list="proxy-edit-groups" value={e.group} placeholder={t("proxies.groupPlaceholder")} onChange={(x) => patch({ group: x.target.value })} />
            <datalist id="proxy-edit-groups">
              {groups.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </Labeled>
          <Labeled label={t("proxies.tags")}>
            <Input
              className="w-full"
              value={e.tags.join(", ")}
              onChange={(x) => patch({ tags: x.target.value.split(",").map((s) => s.trim()).filter(Boolean) })}
            />
          </Labeled>
        </div>
        {mode === "proxy" && (
          <Labeled label={t("proxies.rotateUrl")} hint={t("proxies.rotateUrlHint")}>
            <Input className="w-full" value={e.rotateUrl} placeholder="https://provider.example/change-ip?key=…" onChange={(x) => patch({ rotateUrl: x.target.value })} />
          </Labeled>
        )}
        <Labeled label={t("proxies.notes")}>
          <Textarea className="w-full" value={e.notes} onChange={(x) => patch({ notes: x.target.value })} />
        </Labeled>
        {tested && <CheckLine c={tested} />}
      </div>
    </Dialog>
  );
}

function Labeled({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-muted">{hint}</span>}
    </label>
  );
}

/** A link as the engine read it: the server, or why it cannot run; and what it will not do as the link asks. */
export function LinkRead({ read }: { read: { label: string; warnings: string[] } | { error: string } }) {
  if ("error" in read) return <span className="mt-1 block text-xs text-danger">{read.error}</span>;
  return (
    <span className="mt-1 block space-y-0.5 text-xs">
      {read.label && <span className="block font-mono text-muted">{read.label}</span>}
      {read.warnings.map((w) => (
        <span key={w} className="flex items-start gap-1 text-warning">
          <TriangleAlert size={12} className="mt-0.5 shrink-0" />
          <span>{w}</span>
        </span>
      ))}
    </span>
  );
}

/** One check's result in a line; with `engine`, what its UDP means for that profile's WebRTC. */
export function CheckLine({ c, engine }: { c: ProxyCheck; engine?: EngineId }) {
  const { t } = useTranslation();
  if (!c.ok) return <div className="rounded-lg border border-danger/40 bg-danger/5 p-2.5 text-xs text-danger">{c.error ?? t("proxies.dead")}</div>;
  return (
    <div className="rounded-lg border border-success/40 bg-success/5 p-2.5 text-xs">
      <span className="font-medium text-success">{t("proxies.works", { ms: c.latencyMs ?? 0 })}</span>
      {" · "}
      <span className="mr-1">{flag(c.countryCode)}</span>
      <span className="font-mono">{c.ip}</span>
      {c.city || c.country ? ` · ${[c.city, c.country].filter(Boolean).join(", ")}` : ""}
      {c.timezone ? ` · ${c.timezone}` : ""}
      {c.isp ? ` · ${c.isp}` : ""}
      {c.type !== "unknown" ? ` · ${t(`proxies.type.${c.type}`)}` : ""}
      <UdpLine c={c} engine={engine} />
    </div>
  );
}

/** Whether the proxy carries UDP, from where it leaves, and what that means for WebRTC. */
function UdpLine({ c, engine }: { c: ProxyCheck; engine?: EngineId }) {
  const { t } = useTranslation();
  if (c.udp === undefined || c.udp === null) return null;
  const webrtc =
    engine === "camoucat" ? t("proxies.udp.webrtcCat") : engine === "camouwolf" ? t(c.udp ? "proxies.udp.webrtcWolfYes" : "proxies.udp.webrtcWolfNo") : t("proxies.udp.webrtcAny");
  return (
    <div className="mt-1.5 border-t border-success/20 pt-1.5" data-testid="udp-line">
      {c.udp ? (
        <span className="font-medium">
          {c.udpIp && c.udpIp !== c.ip ? t("proxies.udp.yesFrom", { ip: c.udpIp }) : t("proxies.udp.yes")}
        </span>
      ) : (
        <span className="font-medium text-warning" title={c.udpError ?? ""}>
          {t("proxies.udp.no")}
          {c.udpError ? <span className="font-normal text-muted"> ({c.udpError})</span> : null}
        </span>
      )}
      <span className="block text-muted">{webrtc}</span>
    </div>
  );
}
