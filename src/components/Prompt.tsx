/**
 * Ask for a line of text or a yes/no in the app's own dialog. The webviews'
 * window.prompt and confirm are not the same everywhere (macOS shows none).
 */
import { type ReactNode, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { Button, Dialog, Input } from "@/components/ui";

interface Ask {
  kind: "text" | "confirm";
  title: ReactNode;
  body?: ReactNode;
  initial?: string;
  placeholder?: string;
  confirmLabel?: string;
  danger?: boolean;
  password?: boolean;
  /** OK works with the box empty. */
  allowEmpty?: boolean;
  resolve: (v: string | boolean | null) => void;
}

const useAsk = create<{ current: Ask | null }>(() => ({ current: null }));

export function askText(title: ReactNode, opts: { initial?: string; placeholder?: string; body?: ReactNode; confirmLabel?: string; password?: boolean; allowEmpty?: boolean } = {}): Promise<string | null> {
  return new Promise((resolve) => {
    useAsk.setState({ current: { kind: "text", title, ...opts, resolve: (v) => resolve(typeof v === "string" ? v : null) } });
  });
}

export function askConfirm(title: ReactNode, body?: ReactNode, opts: { confirmLabel?: string; danger?: boolean } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    useAsk.setState({ current: { kind: "confirm", title, body, ...opts, resolve: (v) => resolve(v === true) } });
  });
}

export function PromptHost() {
  const { t } = useTranslation();
  const current = useAsk((s) => s.current);
  const [value, setValue] = useState("");
  useEffect(() => setValue(current?.initial ?? ""), [current]);
  if (!current) return null;
  const finish = (v: string | boolean | null) => {
    useAsk.setState({ current: null });
    current.resolve(v);
  };
  const ok = () => finish(current.kind === "text" ? value : true);
  return (
    <Dialog
      open
      onClose={() => finish(null)}
      title={current.title}
      width="max-w-md"
      footer={
        <>
          <Button onClick={() => finish(null)}>{t("common.cancel")}</Button>
          <Button variant={current.danger ? "danger" : "primary"} onClick={ok} disabled={current.kind === "text" && !current.allowEmpty && !value.trim()}>
            {current.confirmLabel ?? t("common.ok")}
          </Button>
        </>
      }
    >
      {current.body && <div className="mb-3 text-sm text-muted">{current.body}</div>}
      {current.kind === "text" && (
        <Input
          autoFocus
          type={current.password ? "password" : "text"}
          className="w-full"
          value={value}
          placeholder={current.placeholder}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (value.trim() || current.allowEmpty)) ok();
          }}
        />
      )}
    </Dialog>
  );
}
