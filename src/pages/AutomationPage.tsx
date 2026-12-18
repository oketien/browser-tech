/**
 * Automation (group I): the local API and code samples now; recipes,
 * schedules, the MCP server and the AI agent join as tabs.
 */
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ApiView } from "@/components/automation/ApiView";
import { PageHeader, Segmented } from "@/components/ui";

type Tab = "api";
let lastTab: Tab = "api";

export function AutomationPage() {
  const { t } = useTranslation();
  const [tab, setTabState] = useState<Tab>(lastTab);
  const setTab = (x: Tab) => {
    lastTab = x;
    setTabState(x);
  };
  return (
    <div className="flex h-full flex-col">
      <PageHeader title={t("nav.automation")} actions={<Segmented<Tab> value={tab} onChange={setTab} options={[{ value: "api", label: t("automation.tabs.api") }]} />} />
      <div className="flex min-h-0 flex-1">{tab === "api" && <ApiView />}</div>
    </div>
  );
}
