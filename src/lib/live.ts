/**
 * Live view (48), shared sessions (88) and mirroring (47): what the window
 * calls, and the open viewers it shows.
 */
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import i18n from "@/lib/i18n";
import { events, on } from "@/lib/ipc";
import { errorText } from "@/lib/profiles";
import { useApp } from "@/lib/store";

export interface FrameMeta {
  w: number;
  h: number;
  url: string;
  title: string;
  tab: number;
  tabs: { title: string; url: string }[];
  at: number;
  /** A shared session: whether the sharer lets viewers drive. */
  control?: boolean;
}

/** What a viewer sends: mouse positions are fractions (0–1) of the picture. */
export type LiveInput =
  | { t: "move"; x: number; y: number }
  | { t: "down" | "up"; x: number; y: number; button?: string; count?: number }
  | { t: "wheel"; x: number; y: number; dx: number; dy: number }
  | { t: "text"; text: string }
  | { t: "key"; key: string }
  | { t: "tab"; index: number }
  | { t: "nav"; action: "back" | "forward" | "reload" | "goto" | "newTab" | "closeTab"; url?: string };

export interface MyShare {
  id: string;
  control: boolean;
  createdAt: number;
  expiresAt: number;
  viewers: number;
  hostOnline: boolean;
  sentTo: string[];
  profileId: string | null;
  link: string | null;
  here: boolean;
}

export interface InboxShare {
  shareId: string;
  link: string;
  profileName: string;
  from: string;
  fromId: string;
  sentAt: number;
  expiresAt: number;
  control: boolean;
}

export interface MirrorFollower {
  id: string;
  done: number;
  missed: number;
  waiting: number;
  lastError: string;
}

export interface MirrorStatus {
  on: boolean;
  leader?: string;
  scroll?: boolean;
  delay?: [number, number];
  followers?: MirrorFollower[];
}

export const liveApi = {
  open: (profileId: string) => invoke<{ view: string }>("screen_open", { profileId }),
  close: (view: string) => invoke<void>("screen_close", { view }),
  input: (view: string, events: LiveInput[]) => invoke<void>("screen_input", { view, events }),
  closeAll: () => invoke<void>("screen_close_all"),
  shareStart: (profileId: string, control: boolean, minutes: number, invitees: { userId: string; publicKey: string }[]) =>
    invoke<{ id: string; link: string; expiresAt: number; control: boolean; sent: number }>("share_start", { profileId, control, minutes, invitees }),
  shareStop: (id: string) => invoke<void>("share_stop", { id }),
  shareUpdate: (id: string, control: boolean) => invoke<void>("share_update", { id, control }),
  shareList: () => invoke<{ shares: MyShare[] }>("share_list"),
  shareInbox: () => invoke<{ items: InboxShare[] }>("share_inbox"),
  shareDismiss: (id: string) => invoke<void>("share_dismiss", { id }),
  shareJoin: (link: string) => invoke<{ view: string; share: string }>("share_join", { link }),
  mirrorStart: (leader: string, followers: string[], scroll: boolean, delayMs: [number, number]) =>
    invoke<MirrorStatus>("mirror_start", { leader, followers, scroll, delayMs }),
  mirrorStop: () => invoke<void>("mirror_stop"),
  mirrorStatus: () => invoke<MirrorStatus | null>("mirror_status"),
  mirrorRemove: (profileId: string) => invoke<void>("mirror_remove", { profileId }),
};

/** A viewer window in the app: a profile here, or a session someone shares. */
export interface Viewer {
  view: string;
  kind: "local" | "remote";
  title: string;
  profileId?: string;
}

interface LiveStore {
  viewers: Viewer[];
  /** Which viewer is in front. */
  front: string | null;
  mirror: MirrorStatus;
  /** Shares: mine and sent to me, refreshed on server events. */
  mine: MyShare[];
  inbox: InboxShare[];
  shareFor: string | null;
  mirrorOpen: boolean;
  /** Profiles chosen when the mirror dialog was opened. */
  mirrorPick: string[];
  watch: (profileId: string, title: string) => Promise<void>;
  join: (link: string, title?: string) => Promise<void>;
  closeViewer: (view: string) => void;
  refreshShares: () => Promise<void>;
}

export const useLive = create<LiveStore>((set, get) => ({
  viewers: [],
  front: null,
  mirror: { on: false },
  mine: [],
  inbox: [],
  shareFor: null,
  mirrorOpen: false,
  mirrorPick: [],
  watch: async (profileId, title) => {
    const open = get().viewers.find((v) => v.kind === "local" && v.profileId === profileId);
    if (open) {
      set({ front: open.view });
      return;
    }
    try {
      const { view } = await liveApi.open(profileId);
      set((s) => ({ viewers: [...s.viewers, { view, kind: "local", title, profileId }], front: view }));
    } catch (e) {
      useApp.getState().toast("error", errorText(e));
    }
  },
  join: async (link, title) => {
    try {
      const { view } = await liveApi.shareJoin(link);
      set((s) => ({ viewers: [...s.viewers, { view, kind: "remote", title: title || i18n.t("live.shared") }], front: view }));
    } catch (e) {
      useApp.getState().toast("error", errorText(e));
      throw e;
    }
  },
  closeViewer: (view) => {
    set((s) => {
      const viewers = s.viewers.filter((v) => v.view !== view);
      return { viewers, front: s.front === view ? (viewers.at(-1)?.view ?? null) : s.front };
    });
    lastState.delete(view);
    pending.delete(view);
    void liveApi.close(view).catch(() => undefined);
  },
  refreshShares: async () => {
    const [mine, inbox] = await Promise.all([
      liveApi.shareList().then((r) => r.shares, () => get().mine),
      liveApi.shareInbox().then((r) => r.items, () => get().inbox),
    ]);
    set({ mine, inbox });
  },
}));

/** Frames and states of views, for the viewer that shows them. */
type FrameListener = (data: string, meta: FrameMeta) => void;
type StateListener = (state: string, extra: Record<string, unknown>) => void;
const frameListeners = new Map<string, FrameListener>();
const stateListeners = new Map<string, StateListener>();
/** The last state of each view, for a viewer that mounts after it came. */
const lastState = new Map<string, { state: string; extra: Record<string, unknown> }>();
/** A view's newest frame while nothing shows it yet: the first one can come
 *  before the call that opened the view has returned. */
const pending = new Map<string, { data: string; meta: FrameMeta }>();

export function listenView(view: string, frame: FrameListener, state: StateListener) {
  frameListeners.set(view, frame);
  stateListeners.set(view, state);
  const s = lastState.get(view);
  if (s) state(s.state, s.extra);
  const f = pending.get(view);
  pending.delete(view);
  if (f) frame(f.data, f.meta);
  return () => {
    frameListeners.delete(view);
    stateListeners.delete(view);
  };
}

let wired = false;
let sharesTimer: number | null = null;

/** Listen to the engine once, for the whole window. */
export function wireLive() {
  if (wired) return;
  wired = true;
  // Views a previous load of the window had open are not shown any more.
  void liveApi.closeAll().catch(() => undefined);
  void liveApi.mirrorStatus().then((m) => m && useLive.setState({ mirror: m }), () => undefined);
  const refreshSoon = () => {
    if (sharesTimer) window.clearTimeout(sharesTimer);
    sharesTimer = window.setTimeout(() => void useLive.getState().refreshShares(), 300);
  };
  void on<Record<string, unknown> & { type?: string }>(events.engine, (e) => {
    switch (e.type) {
      case "screen-frame":
      {
        const show = frameListeners.get(String(e.view));
        if (show) show(String(e.data), e.meta as FrameMeta);
        else pending.set(String(e.view), { data: String(e.data), meta: e.meta as FrameMeta });
        break;
      }
      case "screen-state": {
        const { type: _t, view, state, ...extra } = e;
        lastState.set(String(view), { state: String(state), extra });
        stateListeners.get(String(view))?.(String(state), extra);
        break;
      }
      case "share":
        if (e.op === "ended" && e.reason === "closed") useApp.getState().toast("info", i18n.t("live.shareEndedClosed"));
        refreshSoon();
        break;
      case "mirror":
        void liveApi.mirrorStatus().then((m) => useLive.setState({ mirror: m ?? { on: false } }), () => undefined);
        if (e.op === "ended" && e.reason !== "stopped") useApp.getState().toast("info", i18n.t(`live.mirror.ended.${String(e.reason)}`, { defaultValue: i18n.t("live.mirror.ended.other") }));
        break;
    }
  });
  let known = new Set<string>();
  let first = true;
  void on("sync://shares", async () => {
    await useLive.getState().refreshShares();
    const inbox = useLive.getState().inbox;
    // Say when someone sends a share, not on every refresh.
    if (!first) {
      for (const it of inbox) {
        if (!known.has(it.shareId)) {
          useApp.getState().toast("info", i18n.t("live.inbox.arrived", { from: it.from, profile: it.profileName }), {
            label: i18n.t("live.inbox.watch"),
            run: () => void useLive.getState().join(it.link, `${it.profileName} · ${it.from}`).catch(() => undefined),
          });
        }
      }
    }
    first = false;
    known = new Set(inbox.map((i) => i.shareId));
  });
  void useLive
    .getState()
    .refreshShares()
    .then(() => {
      known = new Set(useLive.getState().inbox.map((i) => i.shareId));
      first = false;
    });
}

/** A key press as the engine names it ("Control+a", "Enter"), or text to type. */
export function keyEvent(e: KeyboardEvent | React.KeyboardEvent): LiveInput | null {
  const MODS = ["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock", "Process", "Unidentified", "Dead"];
  if (MODS.includes(e.key)) return null;
  const altGr = "getModifierState" in e && e.getModifierState("AltGraph");
  if (e.key.length === 1 && ((!e.ctrlKey && !e.metaKey && !e.altKey) || altGr)) return { t: "text", text: e.key };
  const combo = [e.ctrlKey && "Control", e.altKey && "Alt", e.shiftKey && "Shift", e.metaKey && "Meta"].filter(Boolean) as string[];
  combo.push(e.key === " " ? "Space" : e.key);
  return { t: "key", key: combo.join("+") };
}
