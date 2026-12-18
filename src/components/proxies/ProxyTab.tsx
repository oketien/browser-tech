/**
 * The proxy tab of the profile form: none, one from the library, or typed in;
 * a test, hosts that skip it (62) and rotation (57).
 */
import { Activity, ClipboardPaste } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckLine } from "@/components/proxies/ProxyEditDialog";
import { Button, Input, Segmented, Select, Switch, Textarea } from "@/components/ui";
import { errorMessage } from "@/lib/ipc";
import { NO_PROXY, parseProxy, type ProxyKind, type ProxySettings } from "@/lib/profiles";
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

export function ProxyTab({ value, onChange, setError }: { value: ProxySettings; onChange: (p: ProxySettings) => void; setError: (e: string | null) => void }) {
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
    if (s === "none") onChange({ ...NO_PROXY });
    else if (s === "manual") set({ proxyId: null, rotateLink: false, kind: p.kind === "none" ? "http" : p.kind });
    else set({ kind: p.kind === "none" ? "http" : p.kind });
  };

  const pickEntry = (id: string) => {
    const e = library.find((x) => x.id === id);
    if (!e) return set({ proxyId: null });
    set({ proxyId: e.id, kind: e.kind, host: e.host, port: e.port, username: e.username, password: e.password, rotateLink: p.rotateLink && !!e.rotateUrl });
  };

  const test = async () => {
    setTesting(true);
    setTested(null);
    try {
      setTested(await proxiesApi.checkSettings(entry ? { ...p, kind: entry.kind, host: entry.host, port: entry.port, username: entry.username, password: entry.password } : p));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setTesting(false);
    }
  };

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
                    set(parsed);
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
              value={p.kind === "none" ? "http" : p.kind}
              onChange={(kind) => set({ kind })}
              options={[
                { value: "http", label: "HTTP" },
                { value: "https", label: "HTTPS" },
                { value: "socks4", label: "SOCKS4" },
                { value: "socks5", label: "SOCKS5" },
              ]}
            />
          </Row>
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

      {source !== "none" && (
        <>
          <Row label={t("proxies.form.test")}>
            <div className="space-y-2">
              <Button size="sm" disabled={!ready || testing} onClick={() => void test()}>
                <Activity size={14} className={testing ? "animate-pulse" : ""} />
                {testing ? t("proxies.checkingOne") : t("proxies.test")}
              </Button>
              {tested && <CheckLine c={tested} />}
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
    </div>
  );
}
