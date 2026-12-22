/**
 * Sync (group J1): the account on a Camou Sync server, what is synced, its
 * state, and what the window shows of other devices. Teams (J2): profiles
 * shared with other accounts.
 */
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import i18n from "@/lib/i18n";
import { on } from "@/lib/ipc";
import { useApp } from "@/lib/store";

export interface SyncAccount {
  server: string;
  email: string;
  userId: string;
  name: string;
  isAdmin: boolean;
  /** Plain http to a machine that is not this one. */
  insecure: boolean;
  /** Six digits both devices show when one signs the other in. */
  fingerprint: string;
}

export interface SyncConfig {
  paused: boolean;
  profiles: boolean;
  browserData: boolean;
  proxies: boolean;
  extensions: boolean;
  automation: boolean;
  settings: boolean;
  skipProfiles: string[];
  firstSyncDone: boolean;
}

export type SyncState = "off" | "idle" | "syncing" | "offline" | "error" | "paused" | "signed_out" | "setup";

export interface SyncActivity {
  kind: "transfer" | "upload" | "download";
  label?: string;
  profile?: string;
  done?: number;
  total?: number;
}

export interface SyncStatus {
  state: SyncState;
  lastSync: string | null;
  error: string | null;
  activity: SyncActivity | null;
  conflicts: number;
  pending: number;
  account: SyncAccount | null;
  config: SyncConfig;
  waitingDeviceLogin: boolean;
  teams: TeamInfo[];
  /** Signed in, but the vault that holds the account's key is shut. */
  vaultLocked?: boolean;
}

export type TeamRole = "owner" | "admin" | "member" | "viewer";

export interface TeamInfo {
  id: string;
  name: string;
  role: TeamRole;
  /** Folders a member or viewer is limited to; empty: all. */
  folders: string[];
  ownerId: string;
  keyVersion: number;
  /** This device cannot open the team's key yet. */
  noKey: boolean;
}

export interface TeamMember {
  userId: string;
  name: string;
  email: string;
  publicKey: string;
  fingerprint: string;
  role: TeamRole;
  folders: string[];
  addedAt: string;
  addedBy: string;
  lastSeen: string | null;
  keyVersion: number;
  disabled: boolean;
}

export interface TeamDetails {
  team: { id: string; name: string; ownerId: string; createdAt: string; keyVersion: number; role: TeamRole };
  members: TeamMember[];
}

export interface TeamStats {
  days: number;
  everyone: boolean;
  totals: { opens: number; seconds: number; openNow: number; people: number; profiles: number };
  members: { userId: string; name: string; opens: number; seconds: number; lastAt: number | null; profiles: number; edits: number }[];
  profiles: { objectId: string; opens: number; seconds: number; lastAt: number | null; lastUserId: string; lastUser: string; people: number }[];
  byDay: { day: string; opens: number; seconds: number }[];
}

export interface FoundAccount {
  id: string;
  name: string;
  email: string;
  publicKey: string;
  fingerprint: string;
}

export interface ServerInfo {
  server: string;
  version: string;
  signup: "open" | "invite" | "closed";
  firstUser: boolean;
  quotaBytes: number;
  insecure: boolean;
}

export interface SyncLock {
  objectId: string;
  userId: string;
  userName: string;
  sessionId: string;
  deviceName: string;
  since: string;
  expiresAt: number;
}

export interface SyncDevice {
  id: string;
  current: boolean;
  name: string;
  os: string;
  createdAt: string;
  lastSeen: string;
  lastIp: string;
}

export interface SyncConflict {
  id: string;
  at: string;
  kind: string;
  objectId: string;
  name: string;
  /** Fields both sides changed; [""] when the whole thing was picked. */
  fields: string[];
  kept: "local" | "remote";
  otherVersion: number;
  by: string;
  /** Set for a team's object. */
  team?: string;
  teamName?: string;
}

export interface SyncVersion {
  kind: string;
  id: string;
  version: number;
  deleted: boolean;
  folder: string;
  updatedAt: string;
  updatedBy: { id: string; name: string } | string;
  device: string;
  size: number;
  files: number;
}

export interface SyncSnapshot {
  id: string;
  label: string;
  auto: boolean;
  seq: number;
  createdAt: string;
  createdBy: string;
  objects: number;
}

export interface SyncUsage {
  bytes: number;
  fileChunks: number;
  objectBytes: number;
  objects: number;
  quotaBytes: number;
}

export interface SyncActivityItem {
  seq: number;
  at: string;
  userId: string;
  userName: string;
  device: string;
  action: string;
  kind: string;
  objectId: string;
  detail: Record<string, unknown> | null;
}

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  isAdmin: boolean;
  disabled: boolean;
  createdAt: string;
  devices: number;
  lastSeen: string | null;
  bytes: number;
}

export interface AdminInvite {
  id: string;
  note: string;
  createdAt: string;
  expiresAt: number;
  usedBy: string | null;
}

export const syncApi = {
  status: () => invoke<SyncStatus>("sync_status"),
  serverInfo: (server: string) => invoke<ServerInfo>("sync_server_info", { server }),
  register: (input: { server: string; email: string; name: string; password: string; invite: string }) =>
    invoke<{ account: SyncAccount; recoveryCode: string }>("sync_register", { input }),
  login: (server: string, email: string, password: string) => invoke<SyncAccount>("sync_login", { server, email, password }),
  deviceStart: (server: string) => invoke<{ userCode: string; expiresIn: number; fingerprint: string }>("sync_device_start", { server }),
  deviceCancel: () => invoke<void>("sync_device_cancel"),
  deviceLookup: (code: string) =>
    invoke<{ device: { name: string; os: string }; createdAt: string; fingerprint: string; publicKey: string }>("sync_device_lookup", { code }),
  deviceApprove: (code: string, publicKey: string) => invoke<void>("sync_device_approve", { code, publicKey }),
  deviceDeny: (code: string) => invoke<void>("sync_device_deny", { code }),
  recover: (server: string, email: string, code: string, password: string) =>
    invoke<{ account: SyncAccount; recoveryCode: string | null }>("sync_recover", { server, email, code, password }),
  changePassword: (current: string, password: string, signOutOthers: boolean) =>
    invoke<void>("sync_change_password", { current, password, signOutOthers }),
  logout: () => invoke<void>("sync_logout"),
  deleteAccount: (password: string) => invoke<void>("sync_delete_account", { password }),
  devices: () => invoke<{ devices: SyncDevice[] }>("sync_devices"),
  revokeDevice: (id: string) => invoke<void>("sync_revoke_device", { id }),
  rename: (name: string) => invoke<SyncAccount>("sync_rename", { name }),
  saveConfig: (patch: Partial<SyncConfig>) => invoke<SyncStatus>("sync_config_save", { patch }),
  firstChoice: (uploadExisting: boolean) => invoke<SyncStatus>("sync_first_choice", { uploadExisting }),
  syncNow: (full = false) => invoke<SyncStatus>("sync_now", { full }),
  skipProfiles: (ids: string[], skip: boolean) => invoke<SyncStatus>("sync_skip_profiles", { ids, skip }),
  locks: () => invoke<Record<string, SyncLock>>("sync_locks"),
  forceUnlock: (id: string) => invoke<void>("sync_force_unlock", { id }),
  conflicts: () => invoke<SyncConflict[]>("sync_conflicts"),
  clearConflicts: (id?: string) => invoke<void>("sync_conflicts_clear", { id: id ?? null }),
  versions: (kind: string, id: string, team?: string | null) => invoke<{ versions: SyncVersion[] }>("sync_versions", { kind, id, team: team ?? null }),
  restoreVersion: (kind: string, id: string, version: number, team?: string | null) =>
    invoke<SyncStatus>("sync_restore_version", { kind, id, version, team: team ?? null }),
  snapshots: () => invoke<{ snapshots: SyncSnapshot[] }>("sync_snapshots"),
  createSnapshot: (label: string) => invoke<unknown>("sync_snapshot_create", { label }),
  deleteSnapshot: (id: string) => invoke<void>("sync_snapshot_delete", { id }),
  restoreSnapshot: (id: string) => invoke<{ restored: number }>("sync_snapshot_restore", { id }),
  usage: () => invoke<SyncUsage>("sync_usage"),
  activity: (before?: number, team?: string | null) =>
    /** `everyone`: false for a team's members and viewers, who see their own actions only. */
    invoke<{ items: SyncActivityItem[]; more?: boolean; everyone?: boolean }>("sync_activity", { before: before ?? null, team: team ?? null }),
  teams: () => invoke<TeamInfo[]>("sync_teams"),
  teamCreate: (name: string) => invoke<{ id: string }>("sync_team_create", { name }),
  teamRename: (team: string, name: string) => invoke<TeamInfo[]>("sync_team_rename", { team, name }),
  teamDelete: (team: string) => invoke<TeamInfo[]>("sync_team_delete", { team }),
  teamMembers: (team: string) => invoke<TeamDetails>("sync_team_members", { team }),
  teamLookup: (email: string) => invoke<FoundAccount>("sync_team_lookup", { email }),
  teamAdd: (team: string, userId: string, publicKey: string, role: TeamRole, folders: string[]) =>
    invoke<unknown>("sync_team_add", { team, userId, publicKey, role, folders }),
  teamUpdate: (team: string, userId: string, patch: { role?: TeamRole; folders?: string[] }) =>
    invoke<unknown>("sync_team_update", { team, userId, role: patch.role ?? null, folders: patch.folders ?? null }),
  teamRemove: (team: string, userId: string) => invoke<unknown>("sync_team_remove", { team, userId }),
  teamLeave: (team: string) => invoke<unknown>("sync_team_leave", { team }),
  teamTransfer: (team: string, userId: string) => invoke<TeamInfo[]>("sync_team_transfer", { team, userId }),
  teamStats: (team: string, days: number) => invoke<TeamStats>("sync_team_stats", { team, days }),
  moveProfiles: (ids: string[], team: string | null, group: string | null) =>
    invoke<{ moved: string[]; skipped: string[] }>("sync_move_profiles", { ids, team, group }),
  admin: <T>(method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown) =>
    invoke<T>("sync_admin", { method, path, body: body ?? null }),
};

interface SyncStore {
  status: SyncStatus | null;
  locks: Record<string, SyncLock>;
  /** A new account's recovery code, until the user says it is saved. It
   *  lives here, not in the form, because signing in replaces the form. */
  recoveryCode: string | null;
  refresh: () => Promise<void>;
}

export const useSync = create<SyncStore>((set) => ({
  status: null,
  locks: {},
  recoveryCode: null,
  refresh: async () => {
    const [status, locks] = await Promise.all([syncApi.status(), syncApi.locks()]);
    set({ status, locks });
  },
}));

let wired = false;
/** Listen to the backend once, for the whole window. */
export function wireSync() {
  if (wired) return;
  wired = true;
  void on<SyncStatus>("sync://status", (status) => useSync.setState({ status }));
  void on<Record<string, SyncLock>>("sync://locks", (locks) => useSync.setState({ locks }));
  void on<{ kind: string; objectKind: string; id: string; name: string }>("sync://notice", (n) => {
    if (n.kind === "refused") {
      const { toast } = useApp.getState();
      toast("error", i18n.t("teams.refused", { name: n.name || n.id }));
    }
  });
  void useSync.getState().refresh();
}

/** The device-login result, for whoever waits on it. */
export function onDeviceLogin(fn: (r: { ok: boolean; account?: SyncAccount; error?: string }) => void) {
  return on<{ ok: boolean; account?: SyncAccount; error?: string }>("sync://device-login", fn);
}

/** Whether a profile goes to the server. A team's profile always does. */
export function profileSynced(status: SyncStatus | null, id: string, team?: string | null): boolean {
  return !!status?.account && !!status.config.profiles && (!!team || !status.config.skipProfiles.includes(id));
}

/** This account's place in a team, or null. */
export function teamOf(status: SyncStatus | null, team: string | null | undefined): TeamInfo | null {
  if (!team) return null;
  return status?.teams?.find((t) => t.id === team) ?? null;
}

export function teamManages(t: TeamInfo | null): boolean {
  return !!t && (t.role === "owner" || t.role === "admin");
}

/** May this account put profiles into `folder` ("" for none) of the team? */
export function teamCanFile(t: TeamInfo | null, folder: string): boolean {
  if (!t) return false;
  if (teamManages(t)) return true;
  return t.role === "member" && (t.folders.length === 0 || t.folders.includes(folder));
}

/** May this account change this team profile (not only open it)? */
export function teamCanEdit(status: SyncStatus | null, team: string | null | undefined, folder: string | null | undefined): boolean {
  if (!team) return true;
  return teamCanFile(teamOf(status, team), folder ?? "");
}
