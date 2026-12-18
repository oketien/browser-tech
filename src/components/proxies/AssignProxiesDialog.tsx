import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Checkbox, cx, Dialog, Input, Segmented } from "@/components/ui";
import { errorMessage } from "@/lib/ipc";
import { useProfiles } from "@/lib/profiles";
import { flag, proxiesApi, proxyAddress, useProxies, wireProxies } from "@/lib/proxies";
import { useApp } from "@/lib/store";

type Mode = "order" | "unused" | "random";

/**
 * Hands proxies out to profiles (56): from the proxy page with proxies
 * picked, or from the profile list with profiles picked.
 */
export function AssignProxiesDialog({ proxyIds, profileIds, onClose }: { proxyIds?: string[]; profileIds?: string[]; onClose: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const proxies = useProxies((s) => s.list);
  const profilesMap = useProfiles((s) => s.profiles);
  const groups = useProfiles((s) => s.library.groups);
  const [pickedProxies, setPickedProxies] = useState<Set<string>>(new Set(proxyIds ?? []));
  const [pickedProfiles, setPickedProfiles] = useState<Set<string>>(new Set(profileIds ?? []));
  const [mode, setMode] = useState<Mode>("unused");
  const [query, setQuery] = useState("");
  const [onlyAlive, setOnlyAlive] = useState(false);
  const [busy, setBusy] = useState(false);
  // The side that came picked is fixed; the other one is chosen here.
  const choosing: "proxies" | "profiles" = proxyIds ? "profiles" : "proxies";

  useEffect(() => {
    wireProxies();
    void useProxies.getState().refresh();
  }, []);

  const profiles = useMemo(() => Object.values(profilesMap).filter((p) => !p.deletedAt).sort((a, b) => a.name.localeCompare(b.name)), [profilesMap]);
  const q = query.trim().toLowerCase();
  const proxyRows = proxies.filter((p) => (!onlyAlive || p.check?.ok) && (!q || `${p.name} ${p.host} ${p.group} ${p.check?.country ?? ""}`.toLowerCase().includes(q)));
  const profileRows = profiles.filter((p) => !q || `${p.name} ${groups.find((g) => g.id === p.groupId)?.name ?? ""} ${p.tags.join(" ")}`.toLowerCase().includes(q));

  const run = async () => {
    setBusy(true);
    try {
      const r = await proxiesApi.assign({ profileIds: [...pickedProfiles], proxyIds: [...pickedProxies], mode });
      toast("success", t("proxies.assigned", { count: r.updated.length }) + (r.skipped.length ? ` ${t("proxies.assignSkipped", { count: r.skipped.length })}` : ""));
      onClose();
    } catch (e) {
      toast("error", errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (set: (f: (s: Set<string>) => Set<string>) => void, id: string, v: boolean) =>
    set((s) => {
      const n = new Set(s);
      if (v) n.add(id);
      else n.delete(id);
      return n;
    });

  return (
    <Dialog
      open
      onClose={onClose}
      width="max-w-2xl"
      title={t("proxies.assignTitle")}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={busy || !pickedProfiles.size || !pickedProxies.size} onClick={() => void run()}>
            {t("proxies.assignN", { profiles: pickedProfiles.size, proxies: pickedProxies.size })}
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm">
        <div className="flex items-center gap-3">
          <span className="text-xs text-muted">{t("proxies.mode")}</span>
          <Segmented<Mode>
            value={mode}
            onChange={setMode}
            options={[
              { value: "unused", label: t("proxies.modeUnused") },
              { value: "order", label: t("proxies.modeOrder") },
              { value: "random", label: t("proxies.modeRandom") },
            ]}
          />
        </div>
        <p className="text-xs text-muted">{t(`proxies.modeHint.${mode}`)}</p>
        <div className="flex items-center gap-2">
          <Input className="flex-1" placeholder={t("common.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
          {choosing === "proxies" && <Checkbox checked={onlyAlive} onChange={setOnlyAlive} label={t("proxies.onlyAlive")} />}
          <Button
            size="sm"
            onClick={() =>
              choosing === "proxies"
                ? setPickedProxies(new Set(proxyRows.map((p) => p.id)))
                : setPickedProfiles(new Set(profileRows.filter((p) => !p.running && !p.sealed).map((p) => p.id)))
            }
          >
            {t("proxies.pickAll")}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => (choosing === "proxies" ? setPickedProxies(new Set()) : setPickedProfiles(new Set()))}>
            {t("proxies.pickNone")}
          </Button>
        </div>
        <div className="max-h-80 overflow-y-auto rounded-lg border border-line">
          {choosing === "proxies"
            ? proxyRows.map((p) => (
                <Row key={p.id} checked={pickedProxies.has(p.id)} onChange={(v) => toggle(setPickedProxies, p.id, v)}>
                  <span className="flex-1 truncate">{p.name || proxyAddress(p)}</span>
                  <span className="text-xs text-muted">
                    {flag(p.check?.countryCode)} {p.check?.ip ?? ""}
                  </span>
                  <span className={cx("w-16 text-right text-xs", p.check ? (p.check.ok ? "text-success" : "text-danger") : "text-muted")}>
                    {p.check ? (p.check.ok ? t("proxies.ms", { ms: p.check.latencyMs ?? 0 }) : t("proxies.dead")) : "—"}
                  </span>
                  <span className="w-14 text-right text-xs text-muted">{t("proxies.usesN", { count: p.uses })}</span>
                </Row>
              ))
            : profileRows.map((p) => (
                <Row key={p.id} checked={pickedProfiles.has(p.id)} disabled={p.running || p.sealed} onChange={(v) => toggle(setPickedProfiles, p.id, v)}>
                  <span className="flex-1 truncate">{p.name}</span>
                  <span className="text-xs text-muted">{groups.find((g) => g.id === p.groupId)?.name ?? ""}</span>
                  <span className="w-48 truncate text-right font-mono text-xs text-muted">
                    {p.sealed ? t("proxies.locked") : p.running ? t("proxies.running") : p.proxy.host ? `${p.proxy.host}:${p.proxy.port}` : ""}
                  </span>
                </Row>
              ))}
          {(choosing === "proxies" ? proxyRows : profileRows).length === 0 && <p className="p-4 text-center text-xs text-muted">{t("proxies.noMatch")}</p>}
        </div>
      </div>
    </Dialog>
  );
}

function Row({ checked, disabled, onChange, children }: { checked: boolean; disabled?: boolean; onChange: (v: boolean) => void; children: React.ReactNode }) {
  return (
    <label className={cx("flex h-9 cursor-pointer items-center gap-3 border-b border-line/60 px-3 last:border-b-0 hover:bg-panel-2", disabled && "cursor-not-allowed opacity-50")}>
      <Checkbox checked={checked} disabled={disabled} onChange={(v) => onChange(v)} />
      {children}
    </label>
  );
}
