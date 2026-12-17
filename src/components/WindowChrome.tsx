import { getCurrentWindow } from "@tauri-apps/api/window";
import { Copy, Download, Minus, Search, Square, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { isMac } from "@/lib/platform";
import { formatCombo, resolveShortcuts } from "@/lib/shortcuts";
import { useApp } from "@/lib/store";
import { cx, Kbd } from "./ui";

function useMaximized(): boolean {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    const win = getCurrentWindow();
    let unlisten: (() => void) | undefined;
    const sync = () => void win.isMaximized().then(setMaximized).catch(() => {});
    sync();
    void win.onResized(sync).then((u) => {
      unlisten = u;
    });
    return () => unlisten?.();
  }, []);
  return maximized;
}

function WindowButtons({ maximized }: { maximized: boolean }) {
  const { t } = useTranslation();
  const win = getCurrentWindow();
  if (isMac) {
    // macOS order and look: close, minimize, zoom on the left.
    return (
      <div className="group flex items-center gap-2 pl-3.5 pr-2">
        <button
          type="button"
          aria-label={t("titlebar.close")}
          onClick={() => void win.close()}
          className="h-3 w-3 rounded-full bg-[#ff5f57] text-[8px] leading-none text-black/60"
        />
        <button
          type="button"
          aria-label={t("titlebar.minimize")}
          onClick={() => void win.minimize()}
          className="h-3 w-3 rounded-full bg-[#febc2e]"
        />
        <button
          type="button"
          aria-label={maximized ? t("titlebar.restore") : t("titlebar.maximize")}
          onClick={() => void win.toggleMaximize()}
          className="h-3 w-3 rounded-full bg-[#28c840]"
        />
      </div>
    );
  }
  const base = "inline-flex h-10 w-11 items-center justify-center text-muted transition-colors hover:text-fg";
  return (
    <div className="flex items-stretch">
      <button type="button" aria-label={t("titlebar.minimize")} title={t("titlebar.minimize")} onClick={() => void win.minimize()} className={cx(base, "hover:bg-panel-2")}>
        <Minus size={15} />
      </button>
      <button
        type="button"
        aria-label={maximized ? t("titlebar.restore") : t("titlebar.maximize")}
        title={maximized ? t("titlebar.restore") : t("titlebar.maximize")}
        onClick={() => void win.toggleMaximize()}
        className={cx(base, "hover:bg-panel-2")}
      >
        {maximized ? <Copy size={13} className="-scale-x-100" /> : <Square size={12} />}
      </button>
      <button type="button" aria-label={t("titlebar.close")} title={t("titlebar.close")} onClick={() => void win.close()} className={cx(base, "hover:bg-danger hover:text-white")}>
        <X size={16} />
      </button>
    </div>
  );
}

export function TitleBar() {
  const { t } = useTranslation();
  const maximized = useMaximized();
  const settings = useApp((s) => s.settings);
  const update = useApp((s) => s.update);
  const setPaletteOpen = useApp((s) => s.setPaletteOpen);
  const navigate = useApp((s) => s.navigate);
  const combo = settings ? resolveShortcuts(settings.shortcuts).commandPalette : "";

  return (
    <div data-tauri-drag-region className="flex h-10 shrink-0 items-center border-b border-line bg-panel">
      {isMac && <WindowButtons maximized={maximized} />}
      <div data-tauri-drag-region className="flex items-center gap-2 px-3">
        <img src="/logo.svg" alt="" className="pointer-events-none h-5 w-5" draggable={false} />
        <span data-tauri-drag-region className="text-sm font-semibold">
          {t("app.name")}
        </span>
      </div>
      <div data-tauri-drag-region className="flex flex-1 justify-center">
        <button
          type="button"
          onClick={() => setPaletteOpen(true)}
          className="flex h-7 w-full max-w-sm items-center gap-2 rounded-lg border border-line bg-panel-2 px-2.5 text-xs text-muted hover:text-fg"
        >
          <Search size={13} />
          <span className="flex-1 text-left">{t("titlebar.search")}</span>
          {combo && <Kbd>{formatCombo(combo)}</Kbd>}
        </button>
      </div>
      <div data-tauri-drag-region className="flex items-center gap-2 px-2">
        {update?.available && (
          <button
            type="button"
            onClick={() => navigate("settings", "updates")}
            className="flex h-7 items-center gap-1.5 rounded-lg bg-accent/15 px-2.5 text-xs font-medium text-accent"
          >
            <Download size={13} />
            {t("update.available", { version: update.version })}
          </button>
        )}
      </div>
      {!isMac && <WindowButtons maximized={maximized} />}
    </div>
  );
}

type ResizeDirection = Parameters<ReturnType<typeof getCurrentWindow>["startResizeDragging"]>[0];

const HANDLES: { dir: ResizeDirection; className: string }[] = [
  { dir: "North", className: "top-0 left-2 right-2 h-1 cursor-n-resize" },
  { dir: "South", className: "bottom-0 left-2 right-2 h-1 cursor-s-resize" },
  { dir: "West", className: "left-0 top-2 bottom-2 w-1 cursor-w-resize" },
  { dir: "East", className: "right-0 top-2 bottom-2 w-1 cursor-e-resize" },
  { dir: "NorthWest", className: "top-0 left-0 h-2 w-2 cursor-nw-resize" },
  { dir: "NorthEast", className: "top-0 right-0 h-2 w-2 cursor-ne-resize" },
  { dir: "SouthWest", className: "bottom-0 left-0 h-2 w-2 cursor-sw-resize" },
  { dir: "SouthEast", className: "bottom-0 right-0 h-2 w-2 cursor-se-resize" },
];

/** Resize borders for the undecorated window; hidden while maximized. */
export function ResizeHandles() {
  const maximized = useMaximized();
  if (maximized) return null;
  return (
    <>
      {HANDLES.map((h) => (
        <div
          key={h.dir}
          className={cx("fixed z-[60]", h.className)}
          onMouseDown={(e) => {
            if (e.button === 0) void getCurrentWindow().startResizeDragging(h.dir);
          }}
        />
      ))}
    </>
  );
}
