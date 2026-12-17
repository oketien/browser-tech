import { FileArchive, FolderOpen, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, cx, Dialog, Input, PageHeader, Segmented, Select, Switch } from "@/components/ui";
import { api, errorMessage, events, type LogEntry, type LogFile, on } from "@/lib/ipc";
import { useApp } from "@/lib/store";

const LEVELS = ["ERROR", "WARN", "INFO", "DEBUG", "TRACE"] as const;
const MAX_LIVE = 2000;

const levelColor: Record<string, string> = {
  ERROR: "text-danger",
  WARN: "text-warning",
  INFO: "text-accent",
  DEBUG: "text-muted",
  TRACE: "text-muted",
};

/** A file line from the formatter: "<rfc3339>  LEVEL target: message". */
function parseFileLine(line: string): LogEntry {
  const m = /^(\S+)\s+(ERROR|WARN|INFO|DEBUG|TRACE)\s+([^:\s]+(?:::[^:\s]+)*):\s?(.*)$/.exec(line);
  if (!m) return { ts: "", level: "", target: "", message: line };
  return { ts: m[1], level: m[2], target: m[3], message: m[4] };
}

function shortTime(ts: string): string {
  const m = /T(\d\d:\d\d:\d\d(?:\.\d+)?)/.exec(ts);
  return m ? m[1].slice(0, 12) : ts;
}

export function LogsPage() {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const setReportOpen = useApp((s) => s.setReportOpen);
  const [mode, setMode] = useState<"live" | "files">("live");
  const [live, setLive] = useState<LogEntry[]>([]);
  const [files, setFiles] = useState<LogFile[]>([]);
  const [file, setFile] = useState("");
  const [fileLines, setFileLines] = useState<LogEntry[]>([]);
  const [filter, setFilter] = useState("");
  const [level, setLevel] = useState("all");
  const [autoscroll, setAutoscroll] = useState(true);
  const [confirmClear, setConfirmClear] = useState(false);
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void api.logEntries().then(setLive);
    const un = on<LogEntry>(events.log, (entry) => setLive((prev) => [...prev.slice(-(MAX_LIVE - 1)), entry]));
    return () => void un.then((f) => f());
  }, []);

  const loadFiles = async () => {
    const list = await api.logFiles();
    setFiles(list);
    if (!file && list[0]) setFile(list[0].name);
  };

  useEffect(() => {
    if (mode === "files") void loadFiles();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  useEffect(() => {
    if (mode !== "files" || !file) return;
    void api
      .readLogFile(file, 5000)
      .then((lines) => setFileLines(lines.map(parseFileLine)))
      .catch((e) => toast("error", errorMessage(e)));
  }, [mode, file, toast]);

  const rows = mode === "live" ? live : fileLines;
  const shown = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return rows.filter((r) => {
      if (level !== "all") {
        const want = LEVELS.indexOf(level as (typeof LEVELS)[number]);
        const got = LEVELS.indexOf(r.level as (typeof LEVELS)[number]);
        if (got === -1 || got > want) return false;
      }
      return !needle || r.message.toLowerCase().includes(needle) || r.target.toLowerCase().includes(needle);
    });
  }, [rows, filter, level]);

  useEffect(() => {
    if (autoscroll) bottom.current?.scrollIntoView({ block: "end" });
  }, [shown, autoscroll]);

  const clear = async () => {
    setConfirmClear(false);
    await api.clearLogs();
    setLive([]);
    setFileLines([]);
    void loadFiles();
  };

  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("logs.title")}
        actions={
          <>
            <Button size="sm" onClick={() => void api.openAppFolder("logs").catch((e) => toast("error", errorMessage(e)))}>
              <FolderOpen size={14} />
              {t("logs.openFolder")}
            </Button>
            <Button size="sm" onClick={() => setReportOpen(true)}>
              <FileArchive size={14} />
              {t("logs.exportReport")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirmClear(true)}>
              <Trash2 size={14} />
              {t("logs.clear")}
            </Button>
          </>
        }
      />
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-6 py-2.5">
        <Segmented
          value={mode}
          onChange={setMode}
          options={[
            { value: "live", label: t("logs.live") },
            { value: "files", label: t("logs.files") },
          ]}
        />
        {mode === "files" && (
          <>
            <Select
              value={file}
              onChange={setFile}
              options={files.map((f) => ({ value: f.name, label: `${f.name.replace("camou-manager.log.", "")} · ${Math.ceil(f.size / 1024)} KB` }))}
              label={t("logs.files")}
            />
            <Button size="sm" variant="ghost" onClick={() => void loadFiles()} aria-label={t("common.refresh")}>
              <RefreshCw size={14} />
            </Button>
          </>
        )}
        <Input data-page-search value={filter} onChange={(e) => setFilter(e.target.value)} placeholder={t("logs.filter")} className="h-8 w-56" />
        <Select
          value={level}
          onChange={setLevel}
          options={[{ value: "all", label: t("logs.levelAll") }, ...LEVELS.map((l) => ({ value: l, label: l }))]}
          className="h-8"
        />
        <label className="ml-auto flex items-center gap-2 text-xs text-muted">
          <Switch checked={autoscroll} onChange={setAutoscroll} label={t("logs.autoscroll")} />
          {t("logs.autoscroll")}
        </label>
        <span className="text-xs text-muted">{t("logs.lines", { count: shown.length })}</span>
      </div>
      <div className="selectable min-h-0 flex-1 overflow-y-auto bg-bg px-4 py-2 font-mono text-[12px] leading-5">
        {shown.length === 0 ? (
          <div className="py-10 text-center font-sans text-sm text-muted">{t("logs.empty")}</div>
        ) : (
          shown.map((r, i) => (
            <div key={`${r.ts}-${i}`} className="flex gap-3 whitespace-pre-wrap break-all rounded px-1 hover:bg-panel-2">
              <span className="shrink-0 text-muted">{shortTime(r.ts)}</span>
              <span className={cx("w-11 shrink-0 font-semibold", levelColor[r.level] ?? "")}>{r.level}</span>
              <span className="w-40 shrink-0 truncate text-muted" title={r.target}>
                {r.target.replace(/^camou_manager_lib::?/, "") || "app"}
              </span>
              <span className="flex-1">{r.message}</span>
            </div>
          ))
        )}
        <div ref={bottom} />
      </div>
      <Dialog
        open={confirmClear}
        onClose={() => setConfirmClear(false)}
        title={t("logs.clear")}
        footer={
          <>
            <Button onClick={() => setConfirmClear(false)}>{t("common.cancel")}</Button>
            <Button variant="danger" onClick={() => void clear()}>
              {t("logs.clear")}
            </Button>
          </>
        }
      >
        <p className="text-sm text-muted">{t("logs.clearConfirm")}</p>
      </Dialog>
    </div>
  );
}
