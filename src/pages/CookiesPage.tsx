/**
 * Cookies and site data (group G): one profile's cookies and storage, the
 * check over all profiles, and the cookie robot.
 */
import { Cookie as CookieIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckView } from "@/components/cookies/CheckView";
import { CookieEditor } from "@/components/cookies/CookieEditor";
import { ProfileSidebar, useProfileList } from "@/components/cookies/ProfilePickers";
import { RobotView } from "@/components/cookies/RobotView";
import { StorageView } from "@/components/cookies/StorageView";
import { EmptyState, PageHeader, Segmented } from "@/components/ui";
import { useProfiles } from "@/lib/profiles";
import { useApp } from "@/lib/store";

type Tab = "cookies" | "storage" | "check" | "robot";

let lastProfile: string | null = null;
let lastTab: Tab = "cookies";

export function CookiesPage() {
  const { t } = useTranslation();
  // The profile menu opens this page on a profile ("cookies" with that profile's id as the section).
  const section = useApp((s) => s.settingsSection);
  const [tab, setTab] = useState<Tab>(lastTab);
  const [id, setId] = useState<string | null>(section ?? lastProfile);
  const list = useProfileList();
  const profile = useProfiles((s) => (id ? s.profiles[id] : undefined));

  useEffect(() => {
    if (section) {
      setId(section);
      setTab((x) => (x === "storage" ? x : "cookies"));
    }
  }, [section]);
  useEffect(() => {
    lastProfile = id;
    lastTab = tab;
  }, [id, tab]);
  // Nothing chosen yet: the first profile.
  useEffect(() => {
    if ((!id || !profile) && list.length) setId(list[0].id);
  }, [id, profile, list]);

  const perProfile = tab === "cookies" || tab === "storage";
  return (
    <div className="flex h-full flex-col">
      <PageHeader
        title={t("nav.cookies")}
        actions={
          <Segmented<Tab>
            value={tab}
            onChange={setTab}
            options={[
              { value: "cookies", label: t("cookies.tabs.cookies") },
              { value: "storage", label: t("cookies.tabs.storage") },
              { value: "check", label: t("cookies.tabs.check") },
              { value: "robot", label: t("cookies.tabs.robot") },
            ]}
          />
        }
      />
      <div className="flex min-h-0 flex-1">
        {perProfile && !list.length ? (
          <EmptyState icon={<CookieIcon size={26} />} title={t("cookies.noProfilesTitle")} body={t("cookies.noProfilesBody")} />
        ) : perProfile ? (
          <>
            <ProfileSidebar value={profile?.id ?? null} onChange={setId} />
            {profile &&
              (profile.sealed ? (
                <div className="flex flex-1 items-center justify-center text-sm text-muted">{t("cookies.locked")}</div>
              ) : tab === "cookies" ? (
                <CookieEditor key={profile.id} profile={profile} />
              ) : (
                <StorageView key={profile.id} profile={profile} />
              ))}
          </>
        ) : tab === "check" ? (
          <CheckView
            onOpen={(pid) => {
              setId(pid);
              setTab("cookies");
            }}
          />
        ) : (
          <RobotView />
        )}
      </div>
    </div>
  );
}
