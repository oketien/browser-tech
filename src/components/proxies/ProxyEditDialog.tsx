import { Activity } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Dialog, Input, Select, Textarea } from "@/components/ui";
import { errorMessage } from "@/lib/ipc";
import { NO_PROXY, parseProxy } from "@/lib/profiles";
import { EMPTY_PROXY, flag, type LibraryKind, type ProxyCheck, type ProxyEntry, proxiesApi } from "@/lib/proxies";
import { useApp } from "@/lib/store";

/** Add or change one proxy of the library. */
export function ProxyEditDialog({ entry, groups, defaultGroup, onClose }: { entry: ProxyEntry | null; groups: string[]; defaultGroup: string; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [e, setE] = useState<ProxyEntry>(entry ?? { ...EMPTY_PROXY, group: defaultGroup });
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<ProxyCheck | null>(null);
  const patch = (p: Partial<ProxyEntry>) => setE((x) => ({ ...x, ...p }));
  const valid = !!e.host.trim() && e.port > 0;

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
      setTested(await proxiesApi.checkSettings({ ...NO_PROXY, kind: e.kind, host: e.host, port: e.port, username: e.username, password: e.password }));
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
        <Labeled label={t("proxies.name")}>
          <Input className="w-full" value={e.name} placeholder={t("proxies.namePlaceholder")} onChange={(x) => patch({ name: x.target.value })} />
        </Labeled>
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
        <Labeled label={t("proxies.rotateUrl")} hint={t("proxies.rotateUrlHint")}>
          <Input className="w-full" value={e.rotateUrl} placeholder="https://provider.example/change-ip?key=…" onChange={(x) => patch({ rotateUrl: x.target.value })} />
        </Labeled>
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

/** One check's result in a line. */
export function CheckLine({ c }: { c: ProxyCheck }) {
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
    </div>
  );
}
