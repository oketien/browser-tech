import { Blocks, ShieldAlert } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Badge, cx } from "@/components/ui";
import { type Extension, RISK_COLOR, type Risk, worstRisk } from "@/lib/extensions";

export function ExtIcon({ src, size = 32, className }: { src: string | null | undefined; size?: number; className?: string }) {
  return src ? (
    <img src={src} alt="" width={size} height={size} className={cx("shrink-0 rounded-md object-contain", className)} draggable={false} />
  ) : (
    <span className={cx("inline-flex shrink-0 items-center justify-center rounded-md bg-panel-2 text-muted", className)} style={{ width: size, height: size }}>
      <Blocks size={Math.round(size * 0.55)} />
    </span>
  );
}

/** The worst thing the extension may do to the proxy, as a badge. */
export function RiskBadge({ e }: { e: Pick<Extension, "risks"> }) {
  const { t } = useTranslation();
  const r = worstRisk(e);
  if (!r || r.level === "low") return null;
  return (
    <Badge color={RISK_COLOR[r.level]} title={t(`extensions.risk.${r.code}`)}>
      <ShieldAlert size={11} className="mr-0.5 inline" />
      {t(`extensions.riskShort.${r.code}`)}
    </Badge>
  );
}

/** Every risk, explained (details, assign dialog). */
export function RiskList({ risks }: { risks: Risk[] }) {
  const { t } = useTranslation();
  if (!risks.length) return <p className="text-xs text-muted">{t("extensions.noRisks")}</p>;
  return (
    <ul className="space-y-1.5">
      {risks.map((r, i) => (
        <li key={i} className="flex gap-2 text-sm">
          <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full" style={{ background: RISK_COLOR[r.level] }} />
          <span>
            {t(`extensions.risk.${r.code}`)}
            {r.optional && <span className="text-muted"> {t("extensions.riskOptional")}</span>}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function EngineTag({ engine }: { engine: string }) {
  return <Badge color={engine === "camouwolf" ? "#0ea5e9" : "#f97316"}>{engine === "camouwolf" ? "Camouwolf" : "Camoucat"}</Badge>;
}
