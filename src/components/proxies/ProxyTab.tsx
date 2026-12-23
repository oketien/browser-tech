/**
 * The proxy tab of the profile form: none, one from the library, or typed in
 * (a proxy, a V2Ray-family link or a WireGuard config); a test, hosts that
 * skip it (62), rotation (57) and the CA certificates the browser trusts (61b).
 */
import { open as openFile } from "@tauri-apps/plugin-dialog";
import { Activity, ClipboardPaste, FileUp, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckLine, LinkRead, pickVpnConfig } from "@/components/proxies/ProxyEditDialog";
import { Button, Input, Segmented, Select, Switch, Textarea } from "@/components/ui";
import { type EngineId, errorMessage } from "@/lib/ipc";
import { isTunnel, NO_PROXY, parseProxy, type ProxyKind, type ProxySettings, tunnelLabel } from "@/lib/profiles";
import { flag, groupsOf, type ProxyCheck, proxiesApi, proxyAddress, useProxies, wireProxies } from "@/lib/proxies";

type Source = "none" | "library" | "manual";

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

export function ProxyTab({
  engine,
  value,
  onChange,
  setError,
}: {
  /** The profile's engine: Camoucat turns WebRTC off behind a proxy (launch.ts), which the tab says. */
  engine?: EngineId;
  value: ProxySettings;
  onChange: (p: ProxySettings) => void;
  setError: (e: string | null) => void;
}) {
  const { t } = useTranslation();
  const library = useProxies((s) => s.list);
  const [paste, setPaste] = useState("");
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<ProxyCheck | null>(null);
  const [source, setSource] = useState<Source>(value.proxyId ? "library" : value.kind === "none" ? "none" : "manual");
  const p = { ...NO_PROXY, ...value };
  const set = (x: Partial<ProxySettings>) => {
    setTested(null);
    onChange({ ...p, ...x });
  };

  useEffect(() => {
    wireProxies();
    void useProxies.getState().refresh();
  }, []);

  const entry = p.proxyId ? library.find((e) => e.id === p.proxyId) : undefined;
  const groups = groupsOf(library);

  const pickSource = (s: Source) => {
    setSource(s);
    if (s === "none") onChange({ ...NO_PROXY, certificates: p.certificates });
    else if (s === "manual") set({ proxyId: null, rotateLink: false, kind: p.kind === "none" ? "http" : p.kind });
    else set({ kind: p.kind === "none" ? "http" : p.kind });
  };

  const pickEntry = (id: string) => {
    const e = library.find((x) => x.id === id);
    if (!e) return set({ proxyId: null });
    set({ proxyId: e.id, kind: e.kind, host: e.host, port: e.port, username: e.username, password: e.password, config: e.config, rotateLink: p.rotateLink && !!e.rotateUrl });
  };

  // A tunnel's server and kind, as the engine reads its link or config.
  const [readError, setReadError] = useState<string | null>(null);
  // What the link asks that the tunnel will not do (a skipped certificate check...).
  const [warnings, setWarnings] = useState<string[]>([]);
  const setConfig = (config: string, extra: Partial<ProxySettings> = {}) => {
    set({ config, host: "", port: 0, ...extra });
    setReadError(null);
    setWarnings([]);
    if (!config.trim()) return;
    proxiesApi
      .describe(config)
      .then((d) => {
        setWarnings(d.warnings ?? []);
        onChange({ ...p, ...extra, config, kind: d.kind, host: d.host, port: d.port });
      })
      .catch((e) => setReadError(errorMessage(e)));
  };

  const test = async () => {
    setTesting(true);
    setTested(null);
    try {
      setTested(await proxiesApi.checkSettings(entry ? { ...p, kind: entry.kind, host: entry.host, port: entry.port, username: entry.username, password: entry.password, config: entry.config } : p));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setTesting(false);
    }
  };

  const tunnel = isTunnel(p.kind);
  const ready = source === "library" ? !!entry : source === "manual" && !!p.host && p.port > 0;

  return (
    <div>
      <Row label={t("proxies.form.source")}>
        <Segmented<Source>
          value={source}
          onChange={pickSource}
          options={[
            { value: "none", label: t("profiles.form.proxyNone") },
            { value: "library", label: t("proxies.form.fromLibrary") },
            { value: "manual", label: t("proxies.form.manual") },
          ]}
        />
      </Row>

      {source === "library" && (
        <Row label={t("proxies.form.pick")} hint={library.length ? undefined : t("proxies.form.emptyLibrary")}>
          <Select<string>
            className="w-full"
            value={p.proxyId ?? ""}
            onChange={pickEntry}
            options={[
              { value: "", label: t("proxies.form.choose") },
              ...library.map((e) => ({
                value: e.id,
                label: `${e.name || proxyAddress(e)}${e.group ? ` · ${e.group}` : ""}${e.check?.ok ? ` · ${flag(e.check.countryCode)} ${e.check.ip} · ${e.check.latencyMs} ms` : e.check ? ` · ${t("proxies.dead")}` : ""}`,
              })),
              ...(p.proxyId && !entry ? [{ value: p.proxyId, label: t("proxies.form.missing") }] : []),
            ]}
          />
          {entry && <p className="mt-1 font-mono text-xs text-muted">{proxyAddress(entry)}</p>}
        </Row>
      )}

      {source === "manual" && (
        <>
          <Row label={t("profiles.form.proxyPaste")} hint={t("profiles.form.proxyPasteHint")}>
            <div className="flex gap-2">
              <Input className="flex-1" value={paste} placeholder="socks5://user:pass@1.2.3.4:1080" onChange={(e) => setPaste(e.target.value)} />
              <Button
                onClick={() => {
                  const parsed = parseProxy(paste);
                  if (!parsed) setError(t("profiles.form.errors.proxyParse"));
                  else {
                    setError(null);
                    if (parsed.kind === "xray") setConfig(parsed.config ?? "", { kind: "xray" });
                    else set({ ...parsed, config: "" });
                    setPaste("");
                  }
                }}
              >
                <ClipboardPaste size={14} /> {t("profiles.form.apply")}
              </Button>
            </div>
          </Row>
          <Row label={t("profiles.form.proxyType")}>
            <Select<ProxyKind>
              value={p.kind === "none" ? "http" : p.kind === "amneziawg" ? "wireguard" : p.kind}
              onChange={(kind) => (isTunnel(kind) !== tunnel ? set({ kind, config: "", host: "", port: 0 }) : set({ kind }))}
              options={[
                { value: "http", label: "HTTP" },
                { value: "https", label: "HTTPS" },
                { value: "socks4", label: "SOCKS4" },
                { value: "socks5", label: "SOCKS5" },
                { value: "xray", label: t("proxies.kinds.link") },
                { value: "wireguard", label: t("proxies.kinds.vpn") },
              ]}
            />
          </Row>
          {tunnel && (
            <Row label={p.kind === "xray" ? t("proxies.link") : t("proxies.vpnConfig")} hint={p.kind === "xray" ? t("proxies.linkHint") : t("proxies.vpnHint")}>
              <Textarea
                className={`w-full font-mono text-xs ${p.kind === "xray" ? "h-20" : "h-40"}`}
                spellCheck={false}
                placeholder={p.kind === "xray" ? "vless://…  vmess://…  trojan://…  ss://…  hysteria2://…" : "[Interface]\nPrivateKey = …\n\n[Peer]\nEndpoint = vpn.example.com:51820"}
                value={p.config}
                onChange={(e) => setConfig(p.kind === "xray" ? e.target.value.trim() : e.target.value)}
              />
              <div className="mt-1 flex items-center gap-2 text-xs">
                {p.kind !== "xray" && (
                  <Button size="sm" onClick={() => void pickVpnConfig().then((f) => f && setConfig(f.text)).catch((e) => setError(errorMessage(e)))}>
                    <FileUp size={14} /> {t("proxies.fromFile")}
                  </Button>
                )}
                {readError ? (
                  <span className="text-danger">{readError}</span>
                ) : p.host ? (
                  <span className="font-mono text-muted">
                    {tunnelLabel(p)} · {p.host}:{p.port}
                  </span>
                ) : null}
              </div>
              {!readError && warnings.length > 0 && <LinkRead read={{ label: "", warnings }} />}
            </Row>
          )}
          {!tunnel && (
          <>
          <Row label={t("profiles.form.proxyHost")}>
            <div className="flex gap-2">
              <Input className="flex-1" value={p.host} onChange={(e) => set({ host: e.target.value.trim() })} />
              <Input
                className="w-24"
                type="number"
                min={1}
                max={65535}
                placeholder={t("profiles.form.port")}
                value={p.port || ""}
                onChange={(e) => set({ port: Math.max(0, Math.min(65535, Number(e.target.value) || 0)) })}
              />
            </div>
          </Row>
          <Row label={t("profiles.form.proxyUser")}>
            <Input className="w-full" value={p.username} autoComplete="off" onChange={(e) => set({ username: e.target.value })} />
          </Row>
          <Row label={t("profiles.form.proxyPass")}>
            <Input className="w-full" type="password" autoComplete="new-password" value={p.password} onChange={(e) => set({ password: e.target.value })} />
          </Row>
          </>
          )}
        </>
      )}

      {source !== "none" && (
        <>
          {engine === "camoucat" && (
            <div className="my-2 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs">
              <ShieldAlert size={14} className="mt-0.5 shrink-0 text-warning" />
              <span>{t("proxies.form.catWebrtc")}</span>
            </div>
          )}
          <Row label={t("proxies.form.test")}>
            <div className="space-y-2">
              <Button size="sm" disabled={!ready || testing} onClick={() => void test()}>
                <Activity size={14} className={testing ? "animate-pulse" : ""} />
                {testing ? t("proxies.checkingOne") : t("proxies.test")}
              </Button>
              {tested && <CheckLine c={tested} engine={engine} />}
            </div>
          </Row>
          <Row label={t("proxies.form.bypass")} hint={t("proxies.form.bypassHint")}>
            <Textarea
              className="h-20 w-full font-mono text-xs"
              spellCheck={false}
              placeholder={"*.example.com\n10.0.0.5"}
              value={p.bypass.join("\n")}
              onChange={(e) => set({ bypass: e.target.value.split("\n").map((x) => x.trim()) })}
              onBlur={() => set({ bypass: p.bypass.filter(Boolean) })}
            />
          </Row>
          <Row label={t("proxies.form.rotate")} hint={t("proxies.form.rotateHint")}>
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <span className="w-44 text-xs text-muted">{t("proxies.form.rotateGroup")}</span>
                <Select<string>
                  className="flex-1"
                  value={p.rotateGroup ?? ""}
                  onChange={(g) => set({ rotateGroup: g || null })}
                  options={[{ value: "", label: t("proxies.form.noRotateGroup") }, ...groups.map((g) => ({ value: g, label: g }))]}
                />
              </div>
              {source === "library" && (
                <div className="flex items-center gap-2">
                  <span className="w-44 text-xs text-muted">{t("proxies.form.rotateLink")}</span>
                  <Switch checked={p.rotateLink} disabled={!entry?.rotateUrl} onChange={(v) => set({ rotateLink: v })} />
                  {!entry?.rotateUrl && <span className="text-xs text-muted">{t("proxies.form.noLink")}</span>}
                </div>
              )}
              <div className="flex items-center gap-2">
                <span className="w-44 text-xs text-muted">{t("proxies.form.every")}</span>
                <Input
                  className="w-24"
                  type="number"
                  min={0}
                  max={1440}
                  value={p.rotateEveryMin || ""}
                  placeholder="0"
                  disabled={!p.rotateGroup && !p.rotateLink}
                  onChange={(e) => set({ rotateEveryMin: Math.max(0, Math.min(1440, Number(e.target.value) || 0)) })}
                />
                <span className="text-xs text-muted">{t("proxies.form.minutes")}</span>
              </div>
            </div>
          </Row>
        </>
      )}

      <Certificates value={p.certificates} onChange={(certificates) => onChange({ ...p, certificates })} setError={setError} />
    </div>
  );
}

const PEM = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/** SHA-256 of a PEM certificate's DER, as shown by browsers and openssl. */
async function fingerprint(pem: string): Promise<string> {
  const b64 = pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", der));
  return [...hash].map((b) => b.toString(16).padStart(2, "0").toUpperCase()).join(":");
}

/** CA certificates the profile's browser trusts: a proxy that reads HTTPS needs its own. */
function Certificates({ value, onChange, setError }: { value: string[]; onChange: (v: string[]) => void; setError: (e: string | null) => void }) {
  const { t } = useTranslation();
  const [prints, setPrints] = useState<string[]>([]);
  const [pasting, setPasting] = useState(false);
  const [text, setText] = useState("");

  useEffect(() => {
    let live = true;
    Promise.all(value.map((c) => fingerprint(c).catch(() => "?"))).then((f) => live && setPrints(f));
    return () => {
      live = false;
    };
  }, [value]);

  const add = (pems: string[]) => {
    const fresh = pems.map((c) => c.trim()).filter((c) => c && !value.includes(c));
    if (fresh.length) onChange([...value, ...fresh].slice(0, 50));
  };

  const fromFile = async () => {
    const path = await openFile({ multiple: false, filters: [{ name: "Certificate", extensions: ["pem", "crt", "cer", "der"] }] });
    if (typeof path !== "string") return;
    try {
      add(await proxiesApi.readCertificate(path));
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <Row label={t("proxies.certs.title")} hint={t("proxies.certs.hint")}>
      <div className="space-y-2">
        {value.map((c, i) => (
          <div key={c} className="flex items-center gap-2 rounded-lg border border-line px-2 py-1.5 text-xs">
            <ShieldCheck size={14} className="shrink-0 text-success" />
            <span className="min-w-0 flex-1 truncate font-mono" title={prints[i]}>
              SHA-256 {prints[i] ?? "…"}
            </span>
            <button type="button" className="text-muted hover:text-danger" aria-label={t("common.remove")} onClick={() => onChange(value.filter((x) => x !== c))}>
              <X size={14} />
            </button>
          </div>
        ))}
        {pasting && (
          <div className="space-y-1">
            <Textarea
              className="h-28 w-full font-mono text-xs"
              spellCheck={false}
              placeholder={"-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----"}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  const pems = text.match(PEM) ?? [];
                  if (!pems.length) return setError(t("proxies.certs.notPem"));
                  setError(null);
                  add(pems);
                  setText("");
                  setPasting(false);
                }}
              >
                {t("common.add")}
              </Button>
              <Button size="sm" onClick={() => setPasting(false)}>
                {t("common.cancel")}
              </Button>
            </div>
          </div>
        )}
        <div className="flex gap-2">
          <Button size="sm" onClick={() => void fromFile()}>
            <FileUp size={14} /> {t("proxies.fromFile")}
          </Button>
          {!pasting && (
            <Button size="sm" onClick={() => setPasting(true)}>
              <ClipboardPaste size={14} /> {t("proxies.certs.paste")}
            </Button>
          )}
        </div>
      </div>
    </Row>
  );
}
