/**
 * Automation (group I): recipes and their runs, scheduled tasks, data
 * tables, the AI agent, and the local API (with MCP) and code samples.
 */
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentView } from "@/components/automation/AgentView";
import { ApiView } from "@/components/automation/ApiView";
import { RecipesView } from "@/components/automation/RecipesView";
import { RunsView } from "@/components/automation/RunsView";
import { TablesView } from "@/components/automation/TablesView";
import { TasksView } from "@/components/automation/TasksView";
import { PageHeader, Segmented } from "@/components/ui";
import { OPEN_CHAT_EVENT, wantedChat } from "@/lib/agent";
import type { RunRequest } from "@/lib/recipes";

type Tab = "recipes" | "agent" | "tasks" | "runs" | "tables" | "api";
let lastTab: Tab = "recipes";

export function AutomationPage() {
  const { t } = useTranslation();
  const [tab, setTabState] = useState<Tab>(() => {
    if (wantedChat()) lastTab = "agent";
    return lastTab;
  });
  const [prefill, setPrefill] = useState<RunRequest | null>(null);
  const [table, setTable] = useState<string | null>(null);
  const setTab = (x: Tab) => {
    lastTab = x;
    setTabState(x);
  };
  // A notice about the AI agent opens its tab (lib/agent.ts openChat).
  useEffect(() => {
    const show = () => {
      lastTab = "agent";
      setTabState("agent");
    };
    window.addEventListener(OPEN_CHAT_EVENT, show);
    return () => window.removeEventListener(OPEN_CHAT_EVENT, show);
  }, []);
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("nav.automation")}
        actions={
          <Segmented<Tab>
            value={tab}
            onChange={setTab}
            options={(["recipes", "agent", "tasks", "runs", "tables", "api"] as Tab[]).map((value) => ({ value, label: t(`automation.tabs.${value}`) }))}
          />
        }
      />
      <div className="flex min-h-0 flex-1">
        {tab === "recipes" && (
          <RecipesView
            onShowRuns={() => setTab("runs")}
            onSchedule={(r) => {
              setPrefill(r);
              setTab("tasks");
            }}
          />
        )}
        {tab === "agent" && <AgentView />}
        {tab === "tasks" && <TasksView prefill={prefill} onPrefillUsed={() => setPrefill(null)} onShowRuns={() => setTab("runs")} onShowChats={() => setTab("agent")} />}
        {tab === "runs" && (
          <RunsView
            onOpenTable={(name) => {
              setTable(name);
              setTab("tables");
            }}
          />
        )}
        {tab === "tables" && <TablesView focus={table} />}
        {tab === "api" && <ApiView />}
      </div>
    </div>
  );
}
