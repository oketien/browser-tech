/**
 * The extension library (70 to 73) as the window sees it. Rust owns the list
 * (extensions.json); this store mirrors it.
 */
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import i18n from "@/lib/i18n";
import { on } from "@/lib/ipc";
import { errorText } from "@/lib/profiles";
import type { EngineId } from "@/lib/ipc";
import { useApp } from "@/lib/store";

export type ExtSource = "cws" | "amo" | "file";
export type RiskCode = "proxy" | "privacy" | "native" | "vpn_like" | "all_traffic";

export interface Risk {
  code: RiskCode;
  level: "high" | "medium" | "low";
  optional?: boolean;
}

export interface Extension {
  id: string;
  engine: EngineId;
  source: ExtSource;
  storeId: string;
  slug: string;
  storeUrl: string;
  filePath: string;
  name: string;
  description: string;
  version: string;
  icon: string | null;
  manifestVersion: number;
  permissions: string[];
  hostPermissions: string[];
  risks: Risk[];
  chromeId: string | null;
  geckoId: string | null;
  fitsEngine: boolean;
  dir: string;
  enabled: boolean;
  autoUpdate: boolean;
  latestVersion: string | null;
  checkedAt: string | null;
  checkError: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** Profiles that chose it themselves. */
  profiles: number;
  /** Group ids that give it to their profiles. */
  groups: string[];
  updateAvailable: boolean;
}

export interface AmoResult {
  guid: string;
  slug: string;
  name: string;
  summary: string;
  icon: string | null;
  users: number;
  rating: number | null;
  version: string;
  url: string;
}

export interface UpdateResult {
  updated: { id: string; name: string; from: string; to: string; newRisks: RiskCode[] }[];
  failed: { id: string; name: string; error: string }[];
}

export const extensionsApi = {
  list: () => invoke<Extension[]>("extensions_list"),
  search: (query: string, page = 1) => invoke<{ count: number; more: boolean; results: AmoResult[] }>("extensions_search", { query, page }),
  add: (input: { source: ExtSource; ref?: string; path?: string; engine?: EngineId; replace?: string }) =>
    invoke<Extension>("extensions_add", { input: { ref: "", path: "", ...input } }),
  set: (input: { ids: string[]; enabled?: boolean; autoUpdate?: boolean; name?: string }) => invoke<void>("extensions_set", { input }),
  remove: (ids: string[]) => invoke<number>("extensions_delete", { ids }),
  assign: (input: { ids: string[]; profileIds: string[]; groupIds: string[]; mode: "add" | "remove" }) =>
    invoke<{ updated: string[]; skipped: string[] }>("extensions_assign", { input }),
  checkUpdates: (ids?: string[]) => invoke<{ entryId: string; latest: string | null; newer: boolean; error?: string }[]>("extensions_check_updates", { ids: ids ?? null }),
  update: (ids: string[]) => invoke<UpdateResult>("extensions_update", { ids }),
};

interface State {
  list: Extension[];
  loaded: boolean;
  refresh: () => Promise<void>;
}

export const useExtensions = create<State>((set) => ({
  list: [],
  loaded: false,
  refresh: async () => {
    try {
      set({ list: await extensionsApi.list(), loaded: true });
    } catch (e) {
      useApp.getState().toast("error", errorText(e));
    }
  },
}));

let wired = false;
/** Follow changes from Rust; once per window. */
export function wireExtensions() {
  if (wired) return;
  wired = true;
  void on("extensions://changed", () => void useExtensions.getState().refresh());
  void on<UpdateResult>("extensions://updated", (r) => {
    const s = useApp.getState();
    if (r.updated.length) s.toast("info", i18n.t("extensions.autoUpdated", { count: r.updated.length, names: r.updated.map((u) => u.name).join(", ") }));
    // An update that asks for more than before: say what, it may take traffic past the proxy now.
    for (const u of r.updated.filter((x) => x.newRisks.length)) {
      s.toast("error", i18n.t("extensions.newRisks", { name: u.name, risks: u.newRisks.map((c) => i18n.t(`extensions.riskShort.${c}`)).join(", ") }));
    }
    void useExtensions.getState().refresh();
  });
}

/** Worst first: what to show as the extension's badge. */
export function worstRisk(e: Pick<Extension, "risks">): Risk | null {
  const order = { high: 0, medium: 1, low: 2 };
  return [...e.risks].filter((r) => !r.optional || r.level === "high").sort((a, b) => order[a.level] - order[b.level])[0] ?? null;
}

export const RISK_COLOR: Record<Risk["level"], string> = { high: "#ef4444", medium: "#f59e0b", low: "#64748b" };

/** Store pages people open from the app. */
export const STORE_HOME: Record<EngineId, string> = {
  camouwolf: "https://chromewebstore.google.com/",
  camoucat: "https://addons.mozilla.org/firefox/extensions/",
};

/** Well-known extensions, with their id in each store. */
export const POPULAR: { name: string; cws?: string; amo?: string }[] = [
  { name: "MetaMask", cws: "nkbihfbeogaeaoehlefnkodbefgpgknn", amo: "ether-metamask" },
  { name: "Phantom", cws: "bfnaelmomeimhlpmgjnjophhpkkoljpa", amo: "phantom-app" },
  { name: "Bitwarden", cws: "nngceckbapebfimnlniiiahkandclblb", amo: "bitwarden-password-manager" },
  { name: "Cookie-Editor", cws: "hlkenndednhfkekhgcdicdfddnkalmdm", amo: "cookie-editor" },
  { name: "Tampermonkey", cws: "dhdgffkkebhmkfjojejmpbldmpobfkfo", amo: "tampermonkey" },
  { name: "Dark Reader", cws: "eimadpbcbfnmbkopoojfekhnkhdbieeh", amo: "darkreader" },
  { name: "Google Translate", cws: "aapbdbdomjkkjkaonfhkkikfgjllcleb" },
  { name: "Grammarly", cws: "kbfnbcaeplbcioakkpcpgfkobkghlhen", amo: "grammarly-1" },
];
