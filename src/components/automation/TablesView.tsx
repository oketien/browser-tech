/**
 * Data tables: rows recipes read off pages, and input rows a run gives its
 * profiles (accounts, posts…). Edited in place, imported and exported as CSV.
 */
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { ChevronLeft, ChevronRight, Columns3, Download, Eraser, FileUp, MoreHorizontal, Pencil, Plus, Search, Table2, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { askConfirm, askText } from "@/components/Prompt";
import { Button, Checkbox, cx, EmptyState, IconButton, Input, MenuButton } from "@/components/ui";
import { on } from "@/lib/ipc";
import { errorText, formatDateTime } from "@/lib/profiles";
import { type TableInfo, type TablePage, tablesApi } from "@/lib/recipes";
import { useApp } from "@/lib/store";

const PAGE = 100;

export function TablesView({ focus }: { focus: string | null }) {
  const { t } = useTranslation();
  const toast = useApp((s) => s.toast);
  const [tables, setTables] = useState<TableInfo[] | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [page, setPage] = useState<TablePage | null>(null);
  const [offset, setOffset] = useState(0);
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [editing, setEditing] = useState<{ pos: number; col: string; value: string } | null>(null);
  const currentRef = useRef(current);
  currentRef.current = current;

  const fail = useCallback((e: unknown) => toast("error", errorText(e)), [toast]);

  const loadList = useCallback(async () => {
    try {
      const list = await tablesApi.list();
      setTables(list);
      return list;
    } catch (e) {
      fail(e);
      return [];
    }
  }, [fail]);

  const loadRows = useCallback(
    async (key: string | null, off: number, q: string) => {
      if (!key) return setPage(null);
      try {
        setPage(await tablesApi.rows(key, off, PAGE, q));
      } catch (e) {
        fail(e);
      }
    },
    [fail],
  );

  useEffect(() => {
    void loadList().then((list) => {
      const want = focus ? list.find((x) => x.id === focus || x.name === focus) : null;
      setCurrent((c) => want?.id ?? c ?? list[0]?.id ?? null);
    });
  }, [loadList, focus]);

  useEffect(() => {
    setPicked(new Set());
    void loadRows(current, offset, search);
  }, [current, offset, search, loadRows]);

  useEffect(() => {
    const sub = on("tables://changed", () => {
      void loadList();
      void loadRows(currentRef.current, offset, search);
    });
    return () => void sub.then((f) => f());
  }, [loadList, loadRows, offset, search]);

  const act = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (e) {
      fail(e);
    }
  };

  const create = async () => {
    const name = await askText(t("automation.tables.newTitle"), { placeholder: t("automation.tables.namePlaceholder") });
    if (!name?.trim()) return;
    const cols = await askText(t("automation.tables.columnsTitle"), { initial: "profile, email, password", body: t("automation.tables.columnsBody") });
    if (cols === null) return;
    await act(async () => {
      const tb = await tablesApi.create(name.trim(), cols.split(",").map((c) => c.trim()));
      await loadList();
      setCurrent(tb.id);
    });
  };

  const importCsv = async () => {
    const path = await openDialog({ multiple: false, filters: [{ name: "CSV", extensions: ["csv", "tsv", "txt"] }] });
    if (typeof path !== "string") return;
    await act(async () => {
      const tb = await tablesApi.importCsv(path, "");
      await loadList();
      setCurrent(tb.id);
      toast("success", t("automation.tables.imported", { name: tb.name, count: tb.rows }));
    });
  };

  const exportAs = async (tb: TableInfo, format: "csv" | "json" | "jsonl") => {
    const path = await saveDialog({ defaultPath: `${tb.name.replace(/[\\/:*?"<>|]+/g, "-")}.${format}`, filters: [{ name: format.toUpperCase(), extensions: [format] }] });
    if (!path) return;
    await act(async () => {
      const n = await tablesApi.exportTo(tb.id, path, format);
      toast("success", t("automation.tables.exported", { count: n }));
    });
  };

  const commitEdit = async () => {
    if (!editing || !current) return;
    const e = editing;
    setEditing(null);
    const before = page?.rows.find(([p]) => p === e.pos)?.[1][e.col] ?? "";
    if (before !== e.value) await act(() => tablesApi.setCell(current, e.pos, e.col, e.value));
  };

  if (tables && !tables.length) {
    return (
      <div className="flex min-w-0 flex-1 flex-col">
        <EmptyState
          icon={<Table2 size={26} />}
          title={t("automation.tables.emptyTitle")}
          body={t("automation.tables.emptyBody")}
          action={
            <div className="flex gap-2">
              <Button variant="primary" onClick={() => void create()}>
                <Plus size={14} />
                {t("automation.tables.new")}
              </Button>
              <Button onClick={() => void importCsv()}>
                <FileUp size={14} />
                {t("automation.tables.importCsv")}
              </Button>
            </div>
          }
        />
      </div>
    );
  }

  const tb = page?.table ?? tables?.find((x) => x.id === current) ?? null;
  const cols = tb?.columns ?? [];
  const allOnPage = !!page?.rows.length && page.rows.every(([p]) => picked.has(p));

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <aside className="flex w-60 shrink-0 flex-col border-r border-line">
        <div className="flex items-center gap-1 p-3">
          <span className="mr-auto text-xs font-medium text-muted">{t("automation.tables.list")}</span>
          <IconButton label={t("automation.tables.new")} onClick={() => void create()}>
            <Plus size={15} />
          </IconButton>
          <IconButton label={t("automation.tables.importCsv")} onClick={() => void importCsv()}>
            <FileUp size={15} />
          </IconButton>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
          {tables?.map((x) => (
            <button
              key={x.id}
              type="button"
              onClick={() => {
                setCurrent(x.id);
                setOffset(0);
                setSearch("");
              }}
              className={cx("mb-0.5 w-full rounded-lg px-3 py-2 text-left", x.id === current ? "bg-accent/10" : "hover:bg-panel-2")}
            >
              <div className="truncate text-sm font-medium">{x.name}</div>
              <div className="truncate text-xs text-muted">
                {t("automation.tables.rowCount", { count: x.rows })} · {formatDateTime(x.updatedAt)}
              </div>
            </button>
          ))}
        </div>
      </aside>
      {tb ? (
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex flex-wrap items-center gap-2 border-b border-line px-5 py-3">
            <h2 className="mr-2 truncate text-base font-semibold">{tb.name}</h2>
            <span className="text-xs text-muted">{t("automation.tables.summary", { rows: tb.rows, cols: cols.length })}</span>
            <div className="relative ml-auto">
              <Search size={13} className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-muted" />
              <Input
                className="h-8 w-52 pl-7"
                value={search}
                placeholder={t("automation.tables.search")}
                onChange={(e) => {
                  setOffset(0);
                  setSearch(e.target.value);
                }}
              />
            </div>
            <Button size="sm" onClick={() => void act(() => tablesApi.addRow(tb.id))} disabled={!cols.length}>
              <Plus size={13} />
              {t("automation.tables.addRow")}
            </Button>
            {picked.size > 0 && (
              <Button size="sm" variant="danger" onClick={() => void act(() => tablesApi.deleteRows(tb.id, [...picked]))}>
                <Trash2 size={13} />
                {t("automation.tables.deleteRows", { count: picked.size })}
              </Button>
            )}
            <MenuButton
              label={t("common.more")}
              items={[
                { label: t("automation.tables.exportCsv"), icon: <Download size={14} />, onSelect: () => void exportAs(tb, "csv") },
                { label: t("automation.tables.exportJson"), icon: <Download size={14} />, onSelect: () => void exportAs(tb, "json") },
                {
                  label: t("automation.tables.rename"),
                  icon: <Pencil size={14} />,
                  onSelect: async () => {
                    const name = await askText(t("automation.tables.rename"), { initial: tb.name });
                    if (name?.trim()) await act(() => tablesApi.rename(tb.id, name.trim()));
                  },
                },
                {
                  label: t("automation.tables.editColumns"),
                  icon: <Columns3 size={14} />,
                  onSelect: async () => {
                    const text = await askText(t("automation.tables.editColumns"), { initial: cols.join(", "), body: t("automation.tables.editColumnsBody") });
                    if (text !== null) await act(() => tablesApi.setColumns(tb.id, text.split(",").map((c) => c.trim())));
                  },
                },
                { separator: true },
                {
                  label: t("automation.tables.clear"),
                  icon: <Eraser size={14} />,
                  danger: true,
                  onSelect: async () => {
                    if (await askConfirm(t("automation.tables.clearTitle", { name: tb.name }), undefined, { danger: true, confirmLabel: t("automation.tables.clear") }))
                      await act(() => tablesApi.clear(tb.id));
                  },
                },
                {
                  label: t("common.delete"),
                  icon: <Trash2 size={14} />,
                  danger: true,
                  onSelect: async () => {
                    if (!(await askConfirm(t("automation.tables.deleteTitle", { name: tb.name }), undefined, { danger: true, confirmLabel: t("common.delete") }))) return;
                    await act(async () => {
                      await tablesApi.remove(tb.id);
                      const list = await loadList();
                      setCurrent(list[0]?.id ?? null);
                    });
                  },
                },
              ]}
            >
              <MoreHorizontal size={16} />
            </MenuButton>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            {cols.length ? (
              <table className="min-w-full border-separate border-spacing-0 text-sm">
                <thead className="sticky top-0 z-[1] bg-panel text-left text-xs text-muted">
                  <tr>
                    <th className="w-10 border-b border-line px-3 py-2">
                      <Checkbox
                        checked={allOnPage}
                        onChange={(v) => setPicked(new Set(v ? page?.rows.map(([p]) => p) : []))}
                      />
                    </th>
                    <th className="w-12 border-b border-line px-2 py-2 font-medium">#</th>
                    {cols.map((c) => (
                      <th key={c} className="border-b border-line px-2 py-2 font-medium whitespace-nowrap">
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {page?.rows.map(([pos, row]) => (
                    <tr key={pos} className={cx(picked.has(pos) && "bg-accent/5")}>
                      <td className="border-b border-line/60 px-3 py-1">
                        <Checkbox
                          checked={picked.has(pos)}
                          onChange={(v) =>
                            setPicked((s) => {
                              const n = new Set(s);
                              if (v) n.add(pos);
                              else n.delete(pos);
                              return n;
                            })
                          }
                        />
                      </td>
                      <td className="border-b border-line/60 px-2 py-1 text-xs text-muted tabular-nums">{pos + 1}</td>
                      {cols.map((c) => {
                        const isEditing = editing?.pos === pos && editing.col === c;
                        return (
                          <td
                            key={c}
                            className="max-w-xs border-b border-line/60 px-2 py-1"
                            onDoubleClick={() => setEditing({ pos, col: c, value: row[c] ?? "" })}
                            title={isEditing ? undefined : row[c]}
                          >
                            {isEditing ? (
                              <Input
                                autoFocus
                                className="h-7 w-full min-w-32"
                                value={editing.value}
                                onChange={(e) => setEditing({ ...editing, value: e.target.value })}
                                onBlur={() => void commitEdit()}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") void commitEdit();
                                  if (e.key === "Escape") setEditing(null);
                                }}
                              />
                            ) : (
                              <span className={cx("block truncate", c.startsWith("_") && "text-xs text-muted")}>{row[c] ?? ""}</span>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="p-6 text-sm text-muted">{t("automation.tables.noColumns")}</div>
            )}
            {page && !page.rows.length && cols.length > 0 && <div className="p-6 text-center text-sm text-muted">{search ? t("automation.tables.noMatch") : t("automation.tables.noRows")}</div>}
          </div>
          <div className="flex items-center gap-2 border-t border-line px-5 py-2 text-xs text-muted">
            <span className="mr-auto">{t("automation.tables.editHint")}</span>
            {page && page.total > PAGE && (
              <>
                <IconButton label={t("automation.tables.prev")} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                  <ChevronLeft size={14} />
                </IconButton>
                <span className="tabular-nums">
                  {offset + 1}–{Math.min(offset + PAGE, page.total)} / {page.total}
                </span>
                <IconButton label={t("automation.tables.next")} disabled={offset + PAGE >= page.total} onClick={() => setOffset(offset + PAGE)}>
                  <ChevronRight size={14} />
                </IconButton>
              </>
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1" />
      )}
    </div>
  );
}
