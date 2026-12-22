import { isMac } from "./platform";

/** Every action a shortcut can trigger, with its built-in combo. */
export const SHORTCUT_ACTIONS = {
  commandPalette: "Mod+K",
  goProfiles: "Mod+1",
  goProxies: "Mod+2",
  goExtensions: "Mod+3",
  goCookies: "Mod+4",
  goAutomation: "Mod+5",
  goBrowsers: "Mod+6",
  goTeams: "Mod+8",
  goLogs: "Mod+7",
  goSettings: "Mod+,",
  goShortcuts: "Mod+/",
  toggleTheme: "Mod+Shift+L",
  toggleSidebar: "Mod+B",
  newProfile: "Mod+N",
  search: "Mod+F",
  zoomIn: "Mod+=",
  zoomOut: "Mod+-",
  zoomReset: "Mod+0",
  hideWindow: "Mod+W",
  quit: "Mod+Q",
} as const;

export type ShortcutAction = keyof typeof SHORTCUT_ACTIONS;

export const ACTION_IDS = Object.keys(SHORTCUT_ACTIONS) as ShortcutAction[];

/** User overrides on top of the defaults. An empty string means "unassigned". */
export function resolveShortcuts(overrides: Record<string, string>): Record<ShortcutAction, string> {
  const out = { ...SHORTCUT_ACTIONS } as Record<ShortcutAction, string>;
  for (const id of ACTION_IDS) {
    if (id in overrides) out[id] = overrides[id];
  }
  return out;
}

const KEY_ALIASES: Record<string, string> = {
  " ": "Space",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Escape: "Esc",
  "+": "=",
};

/** The combo a keyboard event makes, e.g. "Mod+Shift+K". Null for bare modifiers. */
export function comboFromEvent(e: KeyboardEvent): string | null {
  if (["Control", "Meta", "Shift", "Alt", "AltGraph"].includes(e.key)) return null;
  const parts: string[] = [];
  const mod = isMac ? e.metaKey : e.ctrlKey;
  if (mod) parts.push("Mod");
  if (isMac && e.ctrlKey) parts.push("Ctrl");
  if (!isMac && e.metaKey) parts.push("Meta");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  // Use the physical key for letters/digits so layouts and Shift don't change it.
  let key = e.key;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit[0-9]$/.test(e.code)) key = e.code.slice(5);
  else if (e.code === "Equal") key = "=";
  else if (e.code === "Minus") key = "-";
  else if (e.code === "Comma") key = ",";
  else if (e.code === "Slash") key = "/";
  else if (e.code === "Period") key = ".";
  key = KEY_ALIASES[key] ?? key;
  if (key.length === 1) key = key.toUpperCase();
  parts.push(key);
  return parts.join("+");
}

/** A combo as the user reads it on this OS. */
export function formatCombo(combo: string): string {
  if (!combo) return "";
  return combo
    .split("+")
    .map((part) => {
      if (part === "Mod") return isMac ? "⌘" : "Ctrl";
      if (part === "Shift") return isMac ? "⇧" : "Shift";
      if (part === "Alt") return isMac ? "⌥" : "Alt";
      if (part === "Ctrl") return isMac ? "⌃" : "Ctrl";
      if (part === "Meta") return "Win";
      return part;
    })
    .join(isMac ? "" : "+");
}

/** Combos that only make sense with a modifier; a bare letter would fire while typing. */
export function needsModifier(combo: string): boolean {
  const parts = combo.split("+");
  const key = parts[parts.length - 1];
  const hasMod = parts.some((p) => ["Mod", "Ctrl", "Alt", "Meta"].includes(p));
  return !hasMod && !/^F([1-9]|1[0-2])$/.test(key);
}
