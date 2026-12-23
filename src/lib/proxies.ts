/**
 * The proxy library (53 to 57) as the window sees it. Rust owns the list
 * (proxies.json); this store mirrors it and follows check results live.
 */
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { errorMessage, on } from "@/lib/ipc";
import { type ProxySettings, type TunnelKind, tunnelLabel } from "@/lib/profiles";
import { useApp } from "@/lib/store";

export type LibraryKind = "http" | "https" | "socks4" | "socks5" | TunnelKind;

export interface ProxyCheck {
  ok: boolean;
  ip: string | null;
  latencyMs: number | null;
  countryCode: string | null;
  country: string | null;
  city: string | null;
  timezone: string | null;
  isp: string | null;
  asn: string | null;
  type: "residential" | "mobile" | "datacenter" | "unknown";
  error: string | null;
  /** Carries UDP (WebRTC, HTTP/3); null or missing: not checked (dead, or checked before this was). */
  udp?: boolean | null;
  /** The address UDP leaves from, as a STUN server saw it. */
  udpIp?: string | null;
  /** Why there is no UDP. */
  udpError?: string | null;
  checkedAt: string;
}

export interface ProxyEntry {
  id: string;
  name: string;
  kind: LibraryKind;
  host: string;
  port: number;
  username: string;
  password: string;
  group: string;
  tags: string[];
  notes: string;
  rotateUrl: string;
  /** A tunnel's link or config. */
  config: string;
  check: ProxyCheck | null;
  createdAt: string | null;
  order: number;
  /** Profiles using it. */
  uses: number;
}

export const EMPTY_PROXY: ProxyEntry = {
  id: "",
  name: "",
  kind: "http",
  host: "",
  port: 0,
  username: "",
  password: "",
  group: "",
  tags: [],
  notes: "",
  rotateUrl: "",
  config: "",
  check: null,
  createdAt: null,
  order: 0,
  uses: 0,
};

export const proxiesApi = {
  list: () => invoke<ProxyEntry[]>("proxies_list"),
  save: (entry: ProxyEntry) => invoke<ProxyEntry>("proxies_save", { entry }),
  remove: (ids: string[]) => invoke<number>("proxies_delete", { ids }),
  setGroup: (ids: string[], group: string) => invoke<void>("proxies_set_group", { ids, group }),
  import: (input: { text: string; kind: string; group: string; rotateUrl: string; name?: string }) =>
    invoke<{ added: number; duplicates: number; bad: { line: number; text: string; error?: string }[] }>("proxies_import", { input }),
  /** What the engine reads in a link or config: its kind, server and name, and what it will not do as the link asks. */
  describe: (text: string) =>
    invoke<{ kind: TunnelKind; protocol: string; name: string; host: string; port: number; warnings?: string[] }>("proxies_describe", { text }),
  readCertificate: (path: string) => invoke<string[]>("proxies_read_certificate", { path }),
  export: (ids: string[], format: "url" | "colon") => invoke<string>("proxies_export", { ids, format }),
  readFile: (path: string) => invoke<string>("proxies_read_file", { path }),
  exportFile: (ids: string[], format: "url" | "colon", path: string) => invoke<number>("proxies_export_file", { ids, format, path }),
  check: (ids: string[], lookup = true) => invoke<{ total: number; alive: number }>("proxies_check", { ids, lookup }),
  checkSettings: (proxy: ProxySettings) => invoke<ProxyCheck>("proxies_check_settings", { proxy }),
  assign: (input: { profileIds: string[]; proxyIds: string[]; mode: "order" | "random" | "unused" }) =>
    invoke<{ updated: string[]; skipped: string[] }>("proxies_assign", { input }),
};

interface State {
  list: ProxyEntry[];
  loaded: boolean;
  /** Ids being checked now. */
  checking: Set<string>;
  progress: { done: number; total: number } | null;
  refresh: () => Promise<void>;
  check: (ids: string[]) => Promise<void>;
}

export const useProxies = create<State>((set, get) => ({
  list: [],
  loaded: false,
  checking: new Set(),
  progress: null,
  refresh: async () => {
    try {
      set({ list: await proxiesApi.list(), loaded: true });
    } catch (e) {
      useApp.getState().toast("error", errorMessage(e));
    }
  },
  check: async (ids) => {
    if (!ids.length) return;
    const checking = new Set(get().checking);
    for (const id of ids) checking.add(id);
    set({ checking, progress: { done: 0, total: ids.length } });
    try {
      await proxiesApi.check(ids);
    } catch (e) {
      useApp.getState().toast("error", errorMessage(e));
    } finally {
      const left = new Set(get().checking);
      for (const id of ids) left.delete(id);
      set({ checking: left, progress: null });
    }
  },
}));

let wired = false;
/** Follow changes from Rust; once per window. */
export function wireProxies() {
  if (wired) return;
  wired = true;
  void on("proxies://changed", () => void useProxies.getState().refresh());
  void on<{ id: string; result: ProxyCheck; done: number; total: number }>("proxies://check", (e) => {
    const s = useProxies.getState();
    const checking = new Set(s.checking);
    checking.delete(e.id);
    useProxies.setState({
      list: s.list.map((p) => (p.id === e.id ? { ...p, check: e.result } : p)),
      checking,
      progress: { done: e.done, total: e.total },
    });
  });
}

export function proxyAddress(p: Pick<ProxyEntry, "kind" | "host" | "port" | "config">): string {
  return `${tunnelLabel(p) ?? p.kind}://${p.host.includes(":") ? `[${p.host}]` : p.host}:${p.port}`;
}

export function flag(code: string | null | undefined): string {
  if (!code || !/^[A-Z]{2}$/i.test(code)) return "";
  return String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

export function groupsOf(list: ProxyEntry[]): string[] {
  return [...new Set(list.map((p) => p.group).filter(Boolean))].sort((a, b) => a.localeCompare(b));
}
