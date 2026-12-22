/**
 * Links the OS hands to the app (it is the default browser, PLAN A13): they
 * open in a profile, as new tabs when it already runs. The remembered profile
 * takes them straight away; otherwise the window asks which profile.
 */
import i18n from "./i18n";
import { errorText, type Profile, profilesApi, useProfiles, withUnlock } from "./profiles";
import { useApp } from "./store";

/** Wait until the profile's entry in the store passes `ok`; false after `ms`. */
function until(id: string, ok: (p: Profile | undefined) => boolean, ms: number): Promise<boolean> {
  if (ok(useProfiles.getState().profiles[id])) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      unsubscribe();
      resolve(false);
    }, ms);
    const unsubscribe = useProfiles.subscribe((s) => {
      if (!ok(s.profiles[id])) return;
      window.clearTimeout(timer);
      unsubscribe();
      resolve(true);
    });
  });
}

/**
 * Open `links` in the profile: as new tabs when it runs, otherwise it opens
 * first. Says how it went in a toast; false when the links did not open.
 */
export async function openLinksIn(id: string, links: string[]): Promise<boolean> {
  const app = useApp.getState();
  let p = useProfiles.getState().profiles[id];
  if (!p || p.deletedAt) return false;
  const name = p.name;
  try {
    // A profile still closing opens again once it is closed.
    if (p.run?.state === "closing") await until(id, (x) => !x?.run, 120_000);
    p = useProfiles.getState().profiles[id];
    if (!p?.run) {
      // A locked profile asks for its password, and that prompt lives on the Profiles page.
      if (p?.sealed) app.navigate("profiles");
      // undefined: it did not open, and withUnlock has said why.
      if (!(await withUnlock(id, () => profilesApi.launch(id)))) return false;
    } else if (p.run.state === "starting") {
      await until(id, (x) => !x?.run || x.run.state !== "starting", 180_000);
    }
    for (const url of links) await profilesApi.control(id, "openUrl", { url });
    app.toast("success", i18n.t("links.opened", { name }));
    return true;
  } catch (e) {
    app.toast("error", i18n.t("links.failed", { name, message: errorText(e) }));
    return false;
  }
}

/** The profile the settings say takes every link, when it still exists. */
async function rememberedProfile(): Promise<string | null> {
  const s = useApp.getState().settings;
  if (!s || s.askProfileForLinks || !s.defaultLinkProfile) return null;
  // Links given at start can come before the profile list has loaded.
  if (!useProfiles.getState().loaded) await useProfiles.getState().refresh();
  const p = useProfiles.getState().profiles[s.defaultLinkProfile];
  return p && !p.deletedAt ? p.id : null;
}

/** Links from the OS: straight into the remembered profile, or ask which profile opens them. */
export async function receiveLinks(links: string[]): Promise<void> {
  if (!links.length) return;
  const id = await rememberedProfile();
  // If that profile cannot open them, ask rather than lose them.
  if (id && (await openLinksIn(id, links))) return;
  useApp.getState().addLinks(links);
  useApp.getState().sound("notify");
}

/**
 * The profile the link dialog starts on: the remembered one, else the one
 * opened last (a running one first), else the first in the list.
 */
export function suggestedLinkProfile(profiles: Profile[], remembered: string | null | undefined): string {
  if (remembered && profiles.some((p) => p.id === remembered)) return remembered;
  const running = profiles.filter((p) => p.run).sort((a, b) => (b.run?.startedAt ?? 0) - (a.run?.startedAt ?? 0));
  if (running.length) return running[0].id;
  const opened = profiles.filter((p) => p.lastOpenedAt).sort((a, b) => (b.lastOpenedAt ?? "").localeCompare(a.lastOpenedAt ?? ""));
  return opened[0]?.id ?? profiles[0]?.id ?? "";
}
