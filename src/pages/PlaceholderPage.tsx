import type { LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { EmptyState, PageHeader } from "@/components/ui";
import type { PageId } from "@/lib/store";

/** Pages whose features come in later groups of the plan. */
const GROUPS: Partial<Record<PageId, string>> = {
  profiles: "C",
  proxies: "F",
  extensions: "H",
  cookies: "G",
  automation: "I",
  browsers: "B",
};

export function PlaceholderPage({ page, icon: Icon }: { page: PageId; icon: LucideIcon }) {
  const { t } = useTranslation();
  const title = t(`nav.${page}`);
  const isProfiles = page === "profiles";
  return (
    <div className="flex h-full flex-col">
      <PageHeader title={title} />
      <div className="min-h-0 flex-1">
        <EmptyState
          icon={<Icon size={26} />}
          title={isProfiles ? t("profiles.emptyTitle") : t("placeholder.title", { page: title })}
          body={isProfiles ? t("profiles.emptyBody") : t("placeholder.body", { group: GROUPS[page] ?? "?" })}
        />
      </div>
    </div>
  );
}
