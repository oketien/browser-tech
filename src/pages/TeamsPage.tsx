/**
 * Teams (group J2): profiles shared with other accounts on the same sync
 * server. People, their roles and the folders they reach, what happened,
 * and who used which profile.
 */
import { Building2, Copy, Crown, Eye, FolderPlus, LogOut, MonitorPlay, Pencil, RefreshCw, Square, Trash2, UserPlus, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm, askText } from "@/components/Prompt";
import { Badge, Button, Card, Checkbox, cx, Dialog, EmptyState, IconButton, Input, PageHeader, Segmented, Select } from "@/components/ui";
import { errorText, formatDateTime, profilesApi, useProfiles } from "@/lib/profiles";
import { liveApi, useLive } from "@/lib/live";
import { useApp } from "@/lib/store";
import {
  type FoundAccount,
  type SyncActivityItem,
  syncApi,
  type TeamDetails,
  type TeamInfo,
  type TeamMember,
  type TeamRole,
  type TeamStats,
  teamManages,
  useSync,
  wireSync,
} from "@/lib/sync";

const ROLES: TeamRole[] = ["admin", "member", "viewer"];

function duration(seconds: number, t: (k: string, o?: Record<string, unknown>) => string): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (h > 0) return t("teams.stats.hm", { h, m });
  return t("teams.stats.m", { m: Math.max(m, seconds > 0 ? 1 : 0) });
}

function RoleBadge({ role }: { role: TeamRole }) {
  const { t } = useTranslation();
  const color = role === "owner" ? "#f59e0b" : role === "admin" ? "#6d5efc" : role === "member" ? "#10b981" : undefined;
  return (
    <Badge color={color}>
      {role === "owner" && <Crown size={10} />}
      {t(`teams.roles.${role}`)}
    </Badge>
  );
}

/** The team's folders: its groups. */
function useTeamFolders(team: string) {
  const groups = useProfiles((s) => s.library.groups);
  return useMemo(() => groups.filter((g) => g.team === team), [groups, team]);
}

function FolderPicker({ team, value, onChange }: { team: string; value: string[]; onChange: (v: string[]) => void }) {
  const { t } = useTranslation();
  const folders = useTeamFolders(team);
  return (
    <div className="flex flex-col items-start gap-1.5">
      <Checkbox checked={value.length === 0} onChange={() => onChange([])} label={t("teams.folders.all")} />
      {folders.map((f) => (
        <Checkbox
          key={f.id}
          checked={value.includes(f.id)}
          onChange={(on) => onChange(on ? [...value, f.id] : value.filter((x) => x !== f.id))}
          label={
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full" style={{ backgroundColor: f.color }} />
              {f.name}
            </span>
          }
        />
      ))}
      {folders.length === 0 && <p className="text-xs text-muted">{t("teams.folders.noneYet")}</p>}
    </div>
  );
}

/* ------------------------------------------------------------ add someone */

function AddMemberDialog({ team, isOwner, onClose, onAdded }: { team: string; isOwner: boolean; onClose: () => void; onAdded: () => void }) {
  const { t } = useTranslation();
  const [email, setEmail] = useState("");
  const [found, setFound] = useState<FoundAccount | null>(null);
  const [role, setRole] = useState<TeamRole>("member");
  const [folders, setFolders] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const look = async () => {
    setBusy(true);
    setError(null);
    try {
      setFound(await syncApi.teamLookup(email));
    } catch (e) {
      setFound(null);
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  const add = async () => {
    if (!found) return;
    setBusy(true);
    setError(null);
    try {
      await syncApi.teamAdd(team, found.id, found.publicKey, role, role === "admin" ? [] : folders);
      onAdded();
      onClose();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={t("teams.members.add")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" disabled={!found || busy} onClick={() => void add()}>
            {t("teams.members.addConfirm")}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex gap-2">
          <Input
            className="flex-1"
            type="email"
            autoFocus
            value={email}
            placeholder={t("teams.members.emailPlaceholder")}
            onChange={(e) => {
              setEmail(e.target.value);
              setFound(null);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && email.includes("@")) void look();
            }}
          />
          <Button onClick={() => void look()} disabled={busy || !email.includes("@")}>
            {t("teams.members.find")}
          </Button>
        </div>
        {found && (
          <>
            <div className="rounded-lg border border-line px-3 py-2.5 text-sm">
              <div className="font-medium">{found.name || found.email}</div>
              <div className="text-xs text-muted">{found.email}</div>
              <div className="mt-1.5 text-xs">
                {t("teams.members.keyCheck")} <span className="font-mono font-semibold">{found.fingerprint}</span>
              </div>
              <p className="mt-1 text-[11px] text-muted">{t("teams.members.keyCheckHint")}</p>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-sm">{t("teams.members.role")}</span>
              <Select
                value={role}
                onChange={setRole}
                options={ROLES.filter((r) => isOwner || r !== "admin").map((r) => ({ value: r, label: t(`teams.roles.${r}`) }))}
              />
            </div>
            <p className="text-xs text-muted">{t(`teams.roleHints.${role}`)}</p>
            {role !== "admin" && (
              <div>
                <div className="mb-1.5 text-sm">{t("teams.members.folders")}</div>
                <FolderPicker team={team} value={folders} onChange={setFolders} />
              </div>
            )}
          </>
        )}
        {error && <p className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p>}
      </div>
    </Dialog>
  );
}

function FoldersDialog({ team, member, onClose, onSaved }: { team: string; member: TeamMember; onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [folders, setFolders] = useState(member.folders);
  const save = async () => {
    try {
      await syncApi.teamUpdate(team, member.userId, { folders });
      onSaved();
      onClose();
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  return (
    <Dialog
      open
      onClose={onClose}
      title={t("teams.members.foldersOf", { name: member.name || member.email })}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="primary" onClick={() => void save()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <FolderPicker team={team} value={folders} onChange={setFolders} />
    </Dialog>
  );
}

/* ------------------------------------------------------------ tabs */

function Members({ info, details, reload }: { info: TeamInfo; details: TeamDetails; reload: () => void }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const me = useSync((s) => s.status?.account?.userId);
  const folders = useTeamFolders(info.id);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<TeamMember | null>(null);
  const manages = teamManages(info);
  const isOwner = info.role === "owner";
  const run = async (f: () => Promise<unknown>) => {
    try {
      await f();
      reload();
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  const canTouch = (m: TeamMember) => manages && m.role !== "owner" && m.userId !== me && (isOwner || m.role !== "admin");
  const folderNames = (ids: string[]) =>
    ids.length === 0 ? t("teams.folders.all") : ids.map((id) => folders.find((f) => f.id === id)?.name ?? "?").join(", ");
  return (
    <Card>
      <div className="flex items-center justify-between gap-4 border-b border-line px-5 py-3">
        <p className="text-xs text-muted">{t("teams.members.explain")}</p>
        {manages && (
          <Button size="sm" variant="primary" onClick={() => setAdding(true)}>
            <UserPlus size={13} /> {t("teams.members.add")}
          </Button>
        )}
      </div>
      <ul className="divide-y divide-line">
        {details.members.map((m) => (
          <li key={m.userId} className="flex items-center justify-between gap-4 px-5 py-3">
            <div className="min-w-0 text-sm">
              <div className="flex items-center gap-2">
                <span className="truncate font-medium">{m.name || m.email}</span>
                {m.userId === me && <span className="text-xs text-muted">({t("teams.members.you")})</span>}
                {m.disabled && <Badge>{t("teams.members.disabled")}</Badge>}
              </div>
              <div className="mt-0.5 truncate text-xs text-muted">
                {m.email} · {t("teams.members.keyCheck")} <span className="font-mono">{m.fingerprint}</span>
                {m.role !== "owner" && m.role !== "admin" && <> · {t("teams.members.reach", { folders: folderNames(m.folders) })}</>}
                {m.lastSeen && <> · {t("teams.members.lastSeen", { at: formatDateTime(m.lastSeen) })}</>}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {canTouch(m) ? (
                <Select
                  value={m.role}
                  onChange={(role) => void run(() => syncApi.teamUpdate(info.id, m.userId, { role }))}
                  options={ROLES.filter((r) => isOwner || r !== "admin").map((r) => ({ value: r, label: t(`teams.roles.${r}`) }))}
                  className="h-7 text-xs"
                />
              ) : (
                <RoleBadge role={m.role} />
              )}
              {canTouch(m) && m.role !== "admin" && (
                <Button size="sm" variant="ghost" onClick={() => setEditing(m)}>
                  {t("teams.members.folders")}
                </Button>
              )}
              {isOwner && m.userId !== me && !m.disabled && (
                <IconButton
                  label={t("teams.members.makeOwner")}
                  onClick={async () => {
                    if (await askConfirm(t("teams.members.makeOwnerConfirm", { name: m.name || m.email }), t("teams.members.makeOwnerBody")))
                      void run(() => syncApi.teamTransfer(info.id, m.userId));
                  }}
                >
                  <Crown size={13} />
                </IconButton>
              )}
              {canTouch(m) && (
                <IconButton
                  label={t("teams.members.remove")}
                  onClick={async () => {
                    if (await askConfirm(t("teams.members.removeConfirm", { name: m.name || m.email }), t("teams.members.removeBody"), { danger: true }))
                      void run(() => syncApi.teamRemove(info.id, m.userId));
                  }}
                >
                  <X size={14} />
                </IconButton>
              )}
            </div>
          </li>
        ))}
      </ul>
      {adding && <AddMemberDialog team={info.id} isOwner={isOwner} onClose={() => setAdding(false)} onAdded={reload} />}
      {editing && <FoldersDialog team={info.id} member={editing} onClose={() => setEditing(null)} onSaved={reload} />}
    </Card>
  );
}

function Folders({ info }: { info: TeamInfo }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const folders = useTeamFolders(info.id);
  const profiles = useProfiles((s) => s.profiles);
  const manages = teamManages(info);
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const p of Object.values(profiles)) if (p.team === info.id && !p.deletedAt) c[p.groupId ?? ""] = (c[p.groupId ?? ""] ?? 0) + 1;
    return c;
  }, [profiles, info.id]);
  const create = async () => {
    const name = await askText(t("teams.folders.create"), { placeholder: t("teams.folders.namePlaceholder") });
    if (!name?.trim()) return;
    try {
      await profilesApi.saveGroup({ name: name.trim(), team: info.id });
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  return (
    <Card>
      <div className="flex items-center justify-between gap-4 border-b border-line px-5 py-3">
        <p className="text-xs text-muted">{t("teams.folders.explain")}</p>
        {manages && (
          <Button size="sm" onClick={() => void create()}>
            <FolderPlus size={13} /> {t("teams.folders.create")}
          </Button>
        )}
      </div>
      <ul className="divide-y divide-line">
        <li className="flex items-center justify-between px-5 py-2.5 text-sm">
          <span className="text-muted">{t("teams.folders.none")}</span>
          <span className="text-xs text-muted">{t("teams.profilesCount", { count: counts[""] ?? 0 })}</span>
        </li>
        {folders.map((f) => (
          <li key={f.id} className="flex items-center justify-between gap-4 px-5 py-2.5 text-sm">
            <span className="flex min-w-0 items-center gap-2">
              <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: f.color }} />
              <span className="truncate">{f.name}</span>
            </span>
            <span className="flex shrink-0 items-center gap-1">
              <span className="text-xs text-muted">{t("teams.profilesCount", { count: counts[f.id] ?? 0 })}</span>
              {manages && (
                <IconButton
                  label={t("profiles.actions.rename")}
                  onClick={async () => {
                    const name = await askText(t("profiles.actions.rename"), { initial: f.name });
                    if (name?.trim()) void profilesApi.saveGroup({ id: f.id, name: name.trim() }).catch((e) => toast("error", errorText(e)));
                  }}
                >
                  <Pencil size={13} />
                </IconButton>
              )}
            </span>
          </li>
        ))}
      </ul>
    </Card>
  );
}

function Activity({ info, details }: { info: TeamInfo; details: TeamDetails | null }) {
  const { t } = useTranslation();
  const profiles = useProfiles((s) => s.profiles);
  const groups = useProfiles((s) => s.library.groups);
  const lastSync = useSync((s) => s.status?.lastSync);
  const [items, setItems] = useState<SyncActivityItem[]>([]);
  const [more, setMore] = useState(false);
  const [everyone, setEveryone] = useState(teamManages(info));
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(
    (before?: number) =>
      syncApi.activity(before, info.id).then(
        (r) => {
          setItems((old) => (before ? [...old, ...r.items] : r.items));
          setMore(r.items.length >= 200);
          setEveryone(r.everyone !== false);
          setError(null);
        },
        // Said as it is: an empty list would claim nothing happened.
        (e) => setError(errorText(e)),
      ),
    [info.id],
  );
  useEffect(() => void load(), [load, lastSync]);
  const nameOf = (a: SyncActivityItem) => {
    if (a.kind === "profile" || a.kind === "preview" || a.kind === "data") return profiles[a.objectId]?.name ?? "";
    if (a.kind === "group") return groups.find((g) => g.id === a.objectId)?.name ?? "";
    if (a.kind === "member") {
      const m = details?.members.find((x) => x.userId === a.objectId);
      return m?.name || m?.email || (a.detail?.name as string | undefined) || "";
    }
    return (a.detail?.name as string | undefined) ?? "";
  };
  const scope = <p className="text-xs text-muted">{everyone ? t("teams.activity.everyone") : t("teams.activity.onlyYou")}</p>;
  if (error && items.length === 0) return <p className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p>;
  if (items.length === 0)
    return (
      <div className="space-y-2">
        {scope}
        <Card className="px-5 py-4 text-xs text-muted">{t("sync.activityLog.none")}</Card>
      </div>
    );
  return (
    <div className="space-y-2">
      {scope}
      {error && <p className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p>}
      <Card>
        <ul className="divide-y divide-line text-xs">
          {items.map((a) => (
            <li key={a.seq} className="flex items-center justify-between gap-4 px-5 py-2">
              <span className="min-w-0 truncate">
                <span className="font-medium">{a.userName || "—"}</span>{" "}
                {t(`teams.actions.${a.action}`, { defaultValue: t(`sync.activityLog.actions.${a.action}`, { defaultValue: a.action }) })}{" "}
                {a.kind !== "team" && a.kind !== "member" && t(`sync.objectKinds.${a.kind}`, { defaultValue: a.kind })}{" "}
                <span className="text-muted">{nameOf(a)}</span>
                {typeof a.detail?.role === "string" && <span className="text-muted"> ({t(`teams.roles.${a.detail.role}`)})</span>}
              </span>
              <span className="shrink-0 text-muted">{[a.device, formatDateTime(a.at)].filter(Boolean).join(" · ")}</span>
            </li>
          ))}
        </ul>
        {more && (
          <div className="border-t border-line px-5 py-2 text-center">
            <Button size="sm" variant="ghost" onClick={() => void load(items[items.length - 1]?.seq)}>
              {t("teams.activity.more")}
            </Button>
          </div>
        )}
      </Card>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: ReactNode }) {
  return (
    <Card className="px-4 py-3">
      <div className="text-xs text-muted">{label}</div>
      <div className="mt-1 text-xl font-semibold tabular-nums">{value}</div>
    </Card>
  );
}

function Stats({ info }: { info: TeamInfo }) {
  const { t } = useTranslation();
  const profiles = useProfiles((s) => s.profiles);
  const [days, setDays] = useState("30");
  const [stats, setStats] = useState<TeamStats | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    syncApi.teamStats(info.id, Number(days)).then(
      (s) => {
        setStats(s);
        setError(null);
      },
      (e) => setError(errorText(e)),
    );
  }, [info.id, days]);
  const tt = t as unknown as (k: string, o?: Record<string, unknown>) => string;
  const peak = Math.max(1, ...(stats?.byDay.map((d) => d.seconds) ?? [1]));
  const at = (ms: number | null) => (ms ? formatDateTime(new Date(ms).toISOString()) : "—");
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <p className="text-xs text-muted">{stats?.everyone ? t("teams.stats.everyone") : t("teams.stats.onlyYou")}</p>
        <Segmented
          value={days}
          onChange={setDays}
          options={["7", "30", "90"].map((d) => ({ value: d, label: t("teams.stats.days", { count: Number(d) }) }))}
        />
      </div>
      {error && <p className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p>}
      {stats && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={t("teams.stats.opens")} value={stats.totals.opens} />
            <Stat label={t("teams.stats.time")} value={duration(stats.totals.seconds, tt)} />
            <Stat label={t("teams.stats.people")} value={stats.totals.people} />
            <Stat label={t("teams.stats.openNow")} value={stats.totals.openNow} />
          </div>
          <Card className="px-5 py-4">
            <div className="mb-3 text-xs font-semibold uppercase tracking-wide text-muted">{t("teams.stats.byDay")}</div>
            {stats.byDay.length === 0 ? (
              <p className="text-xs text-muted">{t("teams.stats.nothing")}</p>
            ) : (
              <div className="flex h-28 items-end gap-1">
                {stats.byDay.map((d) => (
                  <div
                    key={d.day}
                    className="min-w-1 flex-1 rounded-t bg-accent/70 hover:bg-accent"
                    style={{ height: `${Math.max(4, (d.seconds / peak) * 100)}%` }}
                    title={`${d.day}: ${t("teams.stats.opensCount", { count: d.opens })} · ${duration(d.seconds, tt)}`}
                  />
                ))}
              </div>
            )}
          </Card>
          <Card>
            <div className="border-b border-line px-5 py-2.5 text-xs font-semibold uppercase tracking-wide text-muted">{t("teams.stats.byPerson")}</div>
            <table className="w-full text-sm">
              <thead className="text-left text-xs text-muted">
                <tr>
                  <th className="px-5 py-2 font-medium">{t("teams.stats.person")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("teams.stats.opens")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("teams.stats.time")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("teams.stats.profiles")}</th>
                  <th className="px-3 py-2 text-right font-medium">{t("teams.stats.edits")}</th>
                  <th className="px-5 py-2 text-right font-medium">{t("teams.stats.last")}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {stats.members.map((m) => (
                  <tr key={m.userId}>
                    <td className="px-5 py-2">{m.name}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m.opens}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{duration(m.seconds, tt)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m.profiles}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{m.edits}</td>
                    <td className="px-5 py-2 text-right text-xs text-muted">{at(m.lastAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
          <Card>
            <div className="border-b border-line px-5 py-2.5 text-xs font-semibold uppercase tracking-wide text-muted">{t("teams.stats.byProfile")}</div>
            {stats.profiles.length === 0 ? (
              <p className="px-5 py-3 text-xs text-muted">{t("teams.stats.nothing")}</p>
            ) : (
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-muted">
                  <tr>
                    <th className="px-5 py-2 font-medium">{t("teams.stats.profile")}</th>
                    <th className="px-3 py-2 text-right font-medium">{t("teams.stats.opens")}</th>
                    <th className="px-3 py-2 text-right font-medium">{t("teams.stats.time")}</th>
                    <th className="px-3 py-2 text-right font-medium">{t("teams.stats.people")}</th>
                    <th className="px-5 py-2 text-right font-medium">{t("teams.stats.lastBy")}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {stats.profiles.map((p) => (
                    <tr key={p.objectId}>
                      <td className="px-5 py-2">{profiles[p.objectId]?.name ?? <span className="text-muted">{p.objectId.slice(0, 8)}</span>}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{p.opens}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{duration(p.seconds, tt)}</td>
                      <td className="px-3 py-2 text-right tabular-nums">{p.people}</td>
                      <td className="px-5 py-2 text-right text-xs text-muted">
                        {p.lastUser} · {at(p.lastAt)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </Card>
        </>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ page */

type Tab = "members" | "folders" | "activity" | "stats";

function TeamView({ info }: { info: TeamInfo }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [tab, setTab] = useState<Tab>("members");
  const [details, setDetails] = useState<TeamDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const keyVersion = info.keyVersion;
  const reload = useCallback(() => {
    syncApi.teamMembers(info.id).then(
      (d) => {
        setDetails(d);
        setError(null);
      },
      (e) => setError(errorText(e)),
    );
  }, [info.id]);
  useEffect(() => reload(), [reload, keyVersion, info.role]);
  const isOwner = info.role === "owner";
  const act = async (f: () => Promise<unknown>) => {
    try {
      await f();
    } catch (e) {
      toast("error", errorText(e));
    }
  };
  return (
    <div className="mx-auto max-w-4xl space-y-4 p-6">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h2 className="truncate text-xl font-semibold">{info.name}</h2>
            <RoleBadge role={info.role} />
          </div>
          <p className="mt-1 text-xs text-muted">
            {details && t("teams.peopleCount", { count: details.members.length })}
            {info.noKey && <span className="ml-2 text-warning">{t("teams.noKey")}</span>}
          </p>
        </div>
        <div className="flex shrink-0 gap-1">
          {teamManages(info) && (
            <IconButton
              label={t("profiles.actions.rename")}
              onClick={async () => {
                const name = await askText(t("teams.rename"), { initial: info.name });
                if (name?.trim()) void act(() => syncApi.teamRename(info.id, name.trim()));
              }}
            >
              <Pencil size={14} />
            </IconButton>
          )}
          {!isOwner && (
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                if (await askConfirm(t("teams.leaveConfirm", { name: info.name }), t("teams.leaveBody"), { danger: true })) void act(() => syncApi.teamLeave(info.id));
              }}
            >
              <LogOut size={13} /> {t("teams.leave")}
            </Button>
          )}
          {isOwner && (
            <Button
              size="sm"
              variant="ghost"
              className="text-danger"
              onClick={async () => {
                const typed = await askText(t("teams.deleteConfirm", { name: info.name }), { body: t("teams.deleteBody"), placeholder: info.name });
                if (typed == null) return;
                if (typed.trim() !== info.name) {
                  toast("error", t("teams.deleteMismatch"));
                  return;
                }
                void act(() => syncApi.teamDelete(info.id));
              }}
            >
              <Trash2 size={13} /> {t("teams.delete")}
            </Button>
          )}
        </div>
      </div>
      <Segmented
        value={tab}
        onChange={setTab}
        options={(["members", "folders", "activity", "stats"] as Tab[]).map((x) => ({ value: x, label: t(`teams.tabs.${x}`) }))}
      />
      {error && <p className="rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{error}</p>}
      {tab === "members" && details && <Members info={info} details={details} reload={reload} />}
      {tab === "folders" && <Folders info={info} />}
      {tab === "activity" && <Activity info={info} details={details} />}
      {tab === "stats" && <Stats info={info} />}
    </div>
  );
}

const SHARES = "__shares";

/** Shared sessions: open a link, the ones sent to this account, and this account's own. */
function SharesView() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const mine = useLive((s) => s.mine);
  const inbox = useLive((s) => s.inbox);
  const profiles = useProfiles((s) => s.profiles);
  const [link, setLink] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    void useLive.getState().refreshShares();
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const left = (at: number) => Math.max(0, Math.round((at * 1000 - now) / 60000));
  const join = async (url: string, title?: string) => {
    try {
      await useLive.getState().join(url.trim(), title);
      setLink("");
    } catch {
      /* said by join */
    }
  };
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4 p-5">
      <p className="text-sm text-muted">{t("live.sessions.explain")}</p>
      <Card className="p-4">
        <h3 className="mb-2 text-sm font-semibold">{t("live.sessions.openLink")}</h3>
        <div className="flex gap-2">
          <Input
            className="min-w-0 flex-1 font-mono text-xs"
            placeholder="https://…/s/…#k=…"
            value={link}
            spellCheck={false}
            onChange={(e) => setLink(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && link.trim() && void join(link)}
          />
          <Button variant="primary" disabled={!link.trim()} onClick={() => void join(link)}>
            <Eye size={14} />
            {t("live.sessions.watch")}
          </Button>
        </div>
      </Card>
      <Card className="p-4">
        <h3 className="mb-2 text-sm font-semibold">{t("live.sessions.inbox")}</h3>
        {inbox.length === 0 ? (
          <p className="text-sm text-muted">{t("live.sessions.inboxEmpty")}</p>
        ) : (
          <div className="divide-y divide-line">
            {inbox.map((it) => (
              <div key={it.shareId} className="flex items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{it.profileName}</div>
                  <div className="truncate text-xs text-muted">
                    {t("live.sessions.from", { name: it.from })} · {t("live.share.left", { count: left(it.expiresAt) })}
                    {it.control && <> · {t("live.state.control")}</>}
                  </div>
                </div>
                <Button size="sm" variant="primary" onClick={() => void join(it.link, `${it.profileName} · ${it.from}`)}>
                  <Eye size={13} />
                  {t("live.sessions.watch")}
                </Button>
                <IconButton label={t("live.sessions.dismiss")} onClick={() => void liveApi.shareDismiss(it.shareId).catch((e) => toast("error", errorText(e)))}>
                  <X size={14} />
                </IconButton>
              </div>
            ))}
          </div>
        )}
      </Card>
      <Card className="p-4">
        <h3 className="mb-2 text-sm font-semibold">{t("live.sessions.mine")}</h3>
        {mine.length === 0 ? (
          <p className="text-sm text-muted">{t("live.sessions.mineEmpty")}</p>
        ) : (
          <div className="divide-y divide-line">
            {mine.map((s) => (
              <div key={s.id} className="flex items-center gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm font-medium">{(s.profileId && profiles[s.profileId]?.name) || t("live.sessions.elsewhere")}</div>
                  <div className="truncate text-xs text-muted">
                    {t("live.share.viewers", { count: s.viewers })} · {t("live.share.left", { count: left(s.expiresAt) })} ·{" "}
                    {s.control ? t("live.state.control") : t("live.state.viewOnly")}
                  </div>
                </div>
                {s.link && (
                  <IconButton
                    label={t("live.share.copy")}
                    onClick={() => {
                      void navigator.clipboard.writeText(s.link ?? "");
                      toast("success", t("live.share.copied"));
                    }}
                  >
                    <Copy size={14} />
                  </IconButton>
                )}
                {s.profileId && (
                  <Button size="sm" onClick={() => useLive.setState({ shareFor: s.profileId })}>
                    {t("live.sessions.manage")}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="danger"
                  onClick={async () => {
                    await liveApi.shareStop(s.id).catch((e) => toast("error", errorText(e)));
                    await useLive.getState().refreshShares();
                  }}
                >
                  <Square size={12} />
                  {t("live.share.stop")}
                </Button>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

export function TeamsPage() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const navigate = useApp((s) => s.navigate);
  const status = useSync((s) => s.status);
  const teams = status?.teams ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inboxCount = useLive((s) => s.inbox.length);
  useEffect(() => wireSync(), []);
  useEffect(() => {
    if (status?.account) void syncApi.teams().catch(() => undefined);
  }, [status?.account]);
  const sharesOpen = selected === SHARES;
  const current = sharesOpen ? null : (teams.find((x) => x.id === selected) ?? teams[0] ?? null);

  const create = async () => {
    const name = await askText(t("teams.create"), { placeholder: t("teams.namePlaceholder"), body: t("teams.createBody") });
    if (!name?.trim()) return;
    setBusy(true);
    try {
      const r = await syncApi.teamCreate(name.trim());
      setSelected(r.id);
    } catch (e) {
      toast("error", errorText(e));
    } finally {
      setBusy(false);
    }
  };

  if (!status?.account) {
    return (
      <EmptyState
        icon={<Building2 size={26} />}
        title={t("teams.signInTitle")}
        body={t("teams.signInBody")}
        action={
          <Button variant="primary" onClick={() => navigate("settings", "sync")}>
            {t("teams.goSync")}
          </Button>
        }
      />
    );
  }

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("nav.teams")}
        actions={
          <>
            <IconButton label={t("sync.now")} onClick={() => void syncApi.teams().catch((e) => toast("error", errorText(e)))}>
              <RefreshCw size={15} />
            </IconButton>
            <Button variant="primary" onClick={() => void create()} disabled={busy}>
              {t("teams.create")}
            </Button>
          </>
        }
      />
      <div className="flex min-h-0 flex-1">
          <div className="w-56 shrink-0 space-y-0.5 overflow-y-auto border-r border-line p-2">
            <button
              type="button"
              onClick={() => setSelected(SHARES)}
              className={cx(
                "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm",
                sharesOpen ? "bg-panel-2 font-medium" : "text-muted hover:bg-panel-2/60 hover:text-fg",
              )}
            >
              <MonitorPlay size={14} className="shrink-0" />
              <span className="flex-1 truncate">{t("live.sessions.title")}</span>
              {inboxCount > 0 && <span className="rounded-full bg-accent px-1.5 text-[10px] font-semibold text-white">{inboxCount}</span>}
            </button>
            <div className="my-1.5 border-t border-line" />
            {teams.map((x) => (
              <button
                key={x.id}
                type="button"
                onClick={() => setSelected(x.id)}
                className={cx(
                  "flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm",
                  current?.id === x.id ? "bg-panel-2 font-medium" : "text-muted hover:bg-panel-2/60 hover:text-fg",
                )}
              >
                <Building2 size={14} className="shrink-0" />
                <span className="flex-1 truncate">{x.name}</span>
                <span className="text-[10px] uppercase text-muted">{t(`teams.roles.${x.role}`)}</span>
              </button>
            ))}
          </div>
          <div className="min-w-0 flex-1 overflow-y-auto">
            {sharesOpen ? (
              <SharesView />
            ) : current ? (
              <TeamView key={current.id} info={current} />
            ) : (
              <EmptyState icon={<Building2 size={26} />} title={t("teams.noneTitle")} body={t("teams.noneBody")} />
            )}
          </div>
        </div>
    </div>
  );
}
