import { ArrowLeft, ArrowRight, Maximize2, Minimize2, MonitorPlay, Plus, RotateCw, X, XSquare } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type FrameMeta, keyEvent, type LiveInput, listenView, liveApi, useLive, type Viewer } from "@/lib/live";
import { cx, IconButton } from "../ui";

const BUTTONS = ["left", "middle", "right"];

/** The open viewers, over the page; one in front, the others a tab away. */
export function LiveViewers() {
  const { t } = useTranslation();
  const viewers = useLive((s) => s.viewers);
  const front = useLive((s) => s.front);
  const close = useLive((s) => s.closeViewer);
  const [small, setSmall] = useState(false);
  useEffect(() => {
    if (front) setSmall(false);
  }, [front]);
  if (!viewers.length) return null;
  if (small) {
    return (
      <button
        type="button"
        onClick={() => setSmall(false)}
        className="fixed bottom-4 right-4 z-[45] flex items-center gap-2 rounded-full border border-line bg-panel px-4 py-2 text-sm shadow-xl hover:bg-panel-2"
      >
        <MonitorPlay size={16} className="text-accent" />
        {t("live.openCount", { count: viewers.length })}
      </button>
    );
  }
  return (
    <div className="fixed inset-0 z-[45] flex flex-col bg-black/60 p-4" onMouseDown={(e) => e.target === e.currentTarget && setSmall(true)}>
      <div className="animate-in flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-2xl">
        <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
          <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
            {viewers.map((v) => (
              <div
                key={v.view}
                className={cx(
                  "flex max-w-56 shrink-0 items-center gap-1 rounded-lg py-1 pl-3 pr-1 text-sm",
                  v.view === front ? "bg-panel-2 font-medium" : "text-muted hover:bg-panel-2/60",
                )}
              >
                <button type="button" className="min-w-0 truncate" title={v.title} onClick={() => useLive.setState({ front: v.view })}>
                  {v.kind === "remote" && <span className="mr-1 text-accent">●</span>}
                  {v.title}
                </button>
                <IconButton label={t("live.closeView")} className="h-6 w-6" onClick={() => close(v.view)}>
                  <X size={13} />
                </IconButton>
              </div>
            ))}
          </div>
          <IconButton label={t("live.minimize")} onClick={() => setSmall(true)}>
            <Minimize2 size={15} />
          </IconButton>
        </div>
        <div className="relative min-h-0 flex-1">
          {viewers.map((v) => (
            <div key={v.view} className={cx("absolute inset-0 flex flex-col", v.view !== front && "hidden")}>
              <Screen viewer={v} active={v.view === front} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function Screen({ viewer, active }: { viewer: Viewer; active: boolean }) {
  const { t } = useTranslation();
  const canvas = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const [meta, setMeta] = useState<FrameMeta | null>(null);
  const [state, setState] = useState<{ state: string; extra: Record<string, unknown> }>({ state: viewer.kind === "local" ? "live" : "connecting", extra: {} });
  const [url, setUrl] = useState("");
  const [editingUrl, setEditingUrl] = useState(false);
  const [full, setFull] = useState(false);
  const control = viewer.kind === "local" || meta?.control === true;
  const controlRef = useRef(control);
  controlRef.current = control;

  // Pictures: decoded off the main path, the newest one drawn, none queued.
  useEffect(() => {
    let next: string | null = null;
    let drawing = false;
    const draw = async () => {
      drawing = true;
      while (next) {
        const data = next;
        next = null;
        try {
          const bin = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
          const bmp = await createImageBitmap(new Blob([bin], { type: "image/jpeg" }));
          const c = canvas.current;
          if (c) {
            if (c.width !== bmp.width || c.height !== bmp.height) {
              c.width = bmp.width;
              c.height = bmp.height;
            }
            c.getContext("2d")?.drawImage(bmp, 0, 0);
          }
          bmp.close();
        } catch {
          /* a damaged picture: the next one replaces it */
        }
      }
      drawing = false;
    };
    return listenView(
      viewer.view,
      (data, m) => {
        next = data;
        setMeta(m);
        setState((s) => (s.state === "live" ? s : { state: "live", extra: {} }));
        if (!drawing) void draw();
      },
      (st, extra) => setState({ state: st, extra }),
    );
  }, [viewer.view]);

  useEffect(() => {
    if (!editingUrl) setUrl(meta?.url ?? "");
  }, [meta?.url, editingUrl]);

  // Input goes in order: what comes while a call is out waits for the next one.
  const queue = useRef<LiveInput[]>([]);
  const sending = useRef(false);
  const send = (ev: LiveInput) => {
    if (!controlRef.current) return;
    queue.current.push(ev);
    if (sending.current) return;
    const flush = async () => {
      sending.current = true;
      while (queue.current.length) {
        const batch = queue.current.splice(0, 200);
        await liveApi.input(viewer.view, batch).catch(() => undefined);
      }
      sending.current = false;
    };
    void flush();
  };

  const at = (e: { clientX: number; clientY: number }) => {
    const r = canvas.current!.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)), y: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)) };
  };
  const lastMove = useRef(0);
  const held = useRef(false);
  const wheel = useRef<{ x: number; y: number; dx: number; dy: number } | null>(null);

  // The wheel needs a listener that may stop the page from scrolling.
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const onWheel = (e: WheelEvent) => {
      if (!controlRef.current) return;
      e.preventDefault();
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
      if (!wheel.current) {
        wheel.current = { ...at(e), dx: 0, dy: 0 };
        window.setTimeout(() => {
          const w = wheel.current;
          wheel.current = null;
          if (w) send({ t: "wheel", ...w });
        }, 50);
      }
      wheel.current.dx += e.deltaX * scale;
      wheel.current.dy += e.deltaY * scale;
    };
    c.addEventListener("wheel", onWheel, { passive: false });
    return () => c.removeEventListener("wheel", onWheel);
  }, []);

  useEffect(() => {
    if (active && control) keys.current?.focus({ preventScroll: true });
  }, [active, control]);

  const ended = state.state === "ended";
  const pill =
    state.state === "live"
      ? { cls: "bg-success/15 text-success", text: viewer.kind === "remote" ? (control ? t("live.state.control") : t("live.state.viewOnly")) : t("live.state.live") }
      : state.state === "waiting"
        ? { cls: "bg-warning/15 text-warning", text: t("live.state.waiting") }
        : state.state === "error"
          ? { cls: "bg-danger/15 text-danger", text: t("live.state.badKey") }
          : ended
            ? { cls: "bg-danger/15 text-danger", text: t(`live.state.ended_${String(state.extra.reason ?? "closed")}`, { defaultValue: t("live.state.ended_closed") }) }
            : { cls: "bg-panel-2 text-muted", text: t("live.state.connecting") };

  return (
    <>
      <div className="flex items-center gap-1 border-b border-line px-2 py-1.5">
        <IconButton label={t("live.back")} disabled={!control || ended} onClick={() => send({ t: "nav", action: "back" })}>
          <ArrowLeft size={15} />
        </IconButton>
        <IconButton label={t("live.forward")} disabled={!control || ended} onClick={() => send({ t: "nav", action: "forward" })}>
          <ArrowRight size={15} />
        </IconButton>
        <IconButton label={t("live.reload")} disabled={!control || ended} onClick={() => send({ t: "nav", action: "reload" })}>
          <RotateCw size={15} />
        </IconButton>
        <select
          className="h-8 max-w-52 rounded-lg border border-line bg-panel px-2 text-sm disabled:opacity-50"
          value={meta?.tab ?? 0}
          disabled={!control || ended || !meta}
          title={t("live.tabs")}
          onChange={(e) => send({ t: "tab", index: Number(e.target.value) })}
        >
          {(meta?.tabs ?? []).map((tab, i) => (
            <option key={i} value={i}>
              {(tab.title || tab.url || "—").slice(0, 60)}
            </option>
          ))}
        </select>
        <input
          className="h-8 min-w-0 flex-1 rounded-lg border border-line bg-panel px-2.5 text-sm outline-none focus:border-accent disabled:opacity-60"
          value={url}
          spellCheck={false}
          disabled={!control || ended}
          onFocus={() => setEditingUrl(true)}
          onBlur={() => setEditingUrl(false)}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            let u = url.trim();
            if (!u) return;
            if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u) && !/^(about|data|chrome|file):/i.test(u)) u = `${/^(localhost|127\.|\[?::1|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(u) ? "http" : "https"}://${u}`;
            send({ t: "nav", action: "goto", url: u });
            (e.target as HTMLInputElement).blur();
          }}
        />
        <IconButton label={t("live.newTab")} disabled={!control || ended} onClick={() => send({ t: "nav", action: "newTab" })}>
          <Plus size={15} />
        </IconButton>
        <IconButton label={t("live.closeTab")} disabled={!control || ended || (meta?.tabs.length ?? 0) < 2} onClick={() => send({ t: "nav", action: "closeTab" })}>
          <XSquare size={15} />
        </IconButton>
        <span className={cx("ml-1 shrink-0 rounded-full px-2.5 py-0.5 text-xs font-medium", pill.cls)}>{pill.text}</span>
        <IconButton label={full ? t("live.fit") : t("live.actualSize")} onClick={() => setFull((f) => !f)}>
          {full ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </IconButton>
      </div>
      <div className={cx("relative flex min-h-0 flex-1 bg-black/40", full ? "overflow-auto" : "items-center justify-center overflow-hidden")}>
        <canvas
          ref={canvas}
          tabIndex={-1}
          className={cx("outline-none", !meta && "hidden", full ? "" : "max-h-full max-w-full", control ? "cursor-default" : "cursor-not-allowed")}
          onContextMenu={(e) => e.preventDefault()}
          onPointerMove={(e) => {
            const now = performance.now();
            if (now - lastMove.current < (held.current ? 16 : 40)) return;
            lastMove.current = now;
            send({ t: "move", ...at(e) });
          }}
          onPointerDown={(e) => {
            if (!controlRef.current) return;
            e.preventDefault();
            keys.current?.focus({ preventScroll: true });
            held.current = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            send({ t: "down", ...at(e), button: BUTTONS[e.button] ?? "left", count: e.detail || 1 });
          }}
          onPointerUp={(e) => {
            if (!controlRef.current) return;
            held.current = false;
            send({ t: "up", ...at(e), button: BUTTONS[e.button] ?? "left", count: e.detail || 1 });
            // A click makes Chromium bring its own window forward (Linux,
            // X11): the person is working here, so this window takes it back.
            if (viewer.kind === "local") for (const ms of [150, 500]) window.setTimeout(() => void getCurrentWindow().setFocus().catch(() => undefined), ms);
          }}
        />
        <textarea
          ref={keys}
          aria-label={t("live.keyboard")}
          className="pointer-events-none absolute left-0 top-0 h-px w-px opacity-0"
          autoComplete="off"
          spellCheck={false}
          onKeyDown={(e) => {
            if (!controlRef.current || e.nativeEvent.isComposing) return;
            // Escape still leaves the viewer only when it is not for the page.
            const ev = keyEvent(e);
            if (!ev) return;
            e.preventDefault();
            e.stopPropagation();
            send(ev);
          }}
          onCompositionEnd={(e) => {
            if (e.data) send({ t: "text", text: e.data });
            e.currentTarget.value = "";
          }}
          onInput={(e) => {
            if (!(e.nativeEvent as InputEvent).isComposing) e.currentTarget.value = "";
          }}
          onPaste={(e) => {
            const text = e.clipboardData.getData("text/plain");
            if (text) {
              e.preventDefault();
              send({ t: "text", text });
            }
          }}
        />
        {!meta && (
          <div className="absolute inset-0 flex items-center justify-center p-6 text-center text-sm text-muted">
            {ended ? pill.text : state.state === "error" ? t("live.badKeyHint") : t("live.waitingPicture")}
          </div>
        )}
        {meta && ended && (
          <div className="absolute inset-x-0 top-3 mx-auto w-fit rounded-full bg-danger px-4 py-1.5 text-sm font-medium text-white shadow-lg">{pill.text}</div>
        )}
      </div>
    </>
  );
}
