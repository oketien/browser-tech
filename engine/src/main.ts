/**
 * Camou Manager engine: the app starts this with Node and talks to it over
 * stdio (see rpc.ts). It owns everything camoucore does: browser builds,
 * the GeoIP database, and (later) launching profiles.
 */
import { createRequire } from "node:module";
import * as agent from "./agent.js";
import * as agentBrowser from "./agentBrowser.js";
import * as browsers from "./browsers.js";
import * as fingerprint from "./fingerprint.js";
import * as mirror from "./mirror.js";
import * as screen from "./screen.js";
import * as share from "./share.js";
import { BROWSERS_DIR, CACHE_DIR, DATA_DIR, makePrivate } from "./config.js";
import * as geoip from "./geoip.js";
import * as launch from "./launch.js";
import * as links from "./links.js";
import * as logins from "./logins.js";
import * as profileData from "./profileData.js";
import * as cookies from "./cookies.js";
import * as extensions from "./extensions.js";
import * as storage from "./storage.js";
import * as recipes from "./recipes.js";
import * as robot from "./robot.js";
import * as proxycheck from "./proxycheck.js";
import * as tools from "./tools.js";
import * as transfer from "./transfer.js";
import * as tunnels from "./tunnels.js";
import { log, serve } from "./rpc.js";

const require = createRequire(import.meta.url);
const camoucoreVersion = (require("camoucore/package.json") as { version: string }).version;
const playwrightVersion = (require("playwright-core/package.json") as { version: string }).version;
const ownVersion = (require("../package.json") as { version: string }).version;

function telemetryEnabled(): boolean {
  const off = ["0", "false", "off", "no"];
  return !["CAMOUCAT_TELEMETRY", "CAMOUWOLF_TELEMETRY"].some((k) => off.includes((process.env[k] ?? "").toLowerCase()));
}

serve({
  "engine.ping": () => ({ pong: true, at: Date.now() }),
  "engine.info": () => ({
    engineVersion: ownVersion,
    camoucoreVersion,
    playwrightVersion,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    dataDir: DATA_DIR,
    browsersDir: BROWSERS_DIR,
    telemetry: telemetryEnabled(),
    engines: Object.values(browsers.ENGINES).map(browsers.engineInfo),
  }),

  "browsers.available": (p) => browsers.listAvailable(p as { engine: unknown }),
  "browsers.installed": (p) => browsers.listInstalled(p),
  "browsers.install": (p) => browsers.install(p as { engine: unknown }),
  "browsers.cancel": (p) => browsers.cancel(p as { jobId: unknown }),
  "browsers.remove": (p) => browsers.remove(p as { engine: unknown; id: unknown }),
  "browsers.verify": (p) => browsers.verify(p as { engine: unknown; id: unknown }),
  "browsers.checkUpdates": (p) => browsers.checkUpdates(p),
  "browsers.jobs": () => browsers.listJobs(),

  "geoip.sources": () => geoip.sources(),
  "geoip.status": (p) => geoip.status(p),
  "geoip.update": (p) => geoip.update(p),
  "geoip.activate": (p) => geoip.activate(p as { source: unknown }),
  "geoip.lookup": (p) => geoip.lookup(p),

  "fingerprint.osTargets": () => fingerprint.osTargets(),
  "fingerprint.generate": (p) => fingerprint.generate(p as fingerprint.GenerateParams),
  "fingerprint.inspect": (p) => fingerprint.inspect(p as { engine: unknown; dir: unknown }),
  "fingerprint.presets": (p) => fingerprint.presets(p as { os?: unknown }),
  "fingerprint.gpus": (p) => fingerprint.gpus(p as { engine?: unknown; os?: unknown }),
  "fingerprint.properties": (p) => fingerprint.properties(p as { engine?: unknown; executable?: unknown }),
  "fingerprint.check": (p) => fingerprint.check(p as fingerprint.CheckParams),

  "agent.run": (p) => agent.run(p),
  "agent.cancel": (p) => agent.cancel(p),
  "agent.check": (p) => agent.check(p),
  "agent.answer": (p) => agent.answer(p),
  "agent.control": (p) => agent.control(p),
  "net.post": (p) => agent.post(p),

  "browser.tabs": (p) => agentBrowser.tabs(p),
  "browser.navigate": (p) => agentBrowser.navigate(p),
  "browser.snapshot": (p) => agentBrowser.snapshot(p),
  "browser.click": (p) => agentBrowser.click(p),
  "browser.type": (p) => agentBrowser.type(p),
  "browser.select": (p) => agentBrowser.select(p),
  "browser.hover": (p) => agentBrowser.hover(p),
  "browser.press": (p) => agentBrowser.press(p),
  "browser.scroll": (p) => agentBrowser.scroll(p),
  "browser.wait": (p) => agentBrowser.wait(p),
  "browser.screenshot": (p) => agentBrowser.screenshot(p),
  "browser.getText": (p) => agentBrowser.getText(p),
  "browser.focus": (p) => agentBrowser.focus(p),

  "profile.launch": (p) => launch.launch(p),
  "profile.close": (p) => launch.close(p),
  "profile.kill": (p) => launch.kill(p),
  "profile.closeAll": () => launch.closeAll(),
  "profile.list": () => launch.list(),
  "profile.openUrl": (p) => launch.openUrl(p),
  "profile.tabs": (p) => launch.tabs(p),
  "profile.tabAction": (p) => launch.tabAction(p),
  "profile.screenshot": (p) => launch.screenshot(p),
  "profile.setWindow": (p) => launch.setWindow(p),
  "profile.traffic": (p) => launch.traffic(p),
  "profile.rotate": (p) => launch.rotate(p),
  "profile.automation": (p) => launch.automation(p as { id?: unknown }),
  "proxy.check": (p) => proxycheck.check(p as { proxy?: unknown; lookup?: unknown }),
  "proxy.describe": (p) => links.describe(p as { text?: unknown }),
  "tools.status": (p) => tools.status(p as { check?: unknown }),
  "tools.install": (p) => tools.install(p as { tool?: unknown }),
  "tools.ensure": async (p) => ({ path: await tools.ensure(tools.toolId((p as { tool?: unknown }).tool)) }),
  "tools.remove": (p) => tools.remove(p as { tool?: unknown }),

  "cookies.list": (p) => cookies.list(p as cookies.ListParams),
  "cookies.write": (p) => cookies.write(p as cookies.WriteParams),
  "cookies.format": (p) => cookies.format(p as { cookies?: unknown; format?: unknown }),
  "cookies.check": (p) => cookies.check(p as cookies.ListParams),
  "cookies.sites": () => cookies.sites(),
  "storage.origins": (p) => storage.origins(p as storage.Params),
  "storage.localGet": (p) => storage.localGet(p as storage.Params),
  "storage.localSet": (p) => storage.localSet(p as storage.Params),
  "storage.idbList": (p) => storage.idbList(p as storage.Params),
  "storage.idbRead": (p) => storage.idbRead(p as storage.Params),
  "storage.idbWrite": (p) => storage.idbWrite(p as storage.Params),
  "extensions.search": (p) => extensions.search(p as { query?: unknown; lang?: unknown; page?: unknown }),
  "extensions.add": (p) => extensions.add(p as Parameters<typeof extensions.add>[0]),
  "extensions.checkUpdates": (p) => extensions.checkUpdates(p as { items?: unknown }),
  "extensions.prune": (p) => extensions.prune(p as { entryId?: unknown; keep?: unknown }),
  "robot.browse": (p) => robot.browse(p as robot.BrowseParams),
  "robot.cancel": (p) => robot.cancel(p as { jobId?: unknown }),

  "screen.open": (p) => screen.open(p as { id?: unknown }),
  "screen.close": (p) => screen.close(p as { view?: unknown }),
  "screen.input": (p) => screen.input(p as { view?: unknown; events?: unknown }),
  "screen.closeAll": () => screen.closeAll(),
  "share.host": (p) => share.host(p as Parameters<typeof share.host>[0]),
  "share.update": (p) => share.update(p as { share?: unknown; control?: unknown }),
  "share.stop": (p) => share.stop(p as { share?: unknown }),
  "share.list": () => share.list(),
  "share.join": (p) => share.join(p as { url?: unknown; share?: unknown; key?: unknown }),
  "mirror.start": (p) => mirror.start(p as Parameters<typeof mirror.start>[0]),
  "mirror.stop": () => mirror.stop(),
  "mirror.state": () => mirror.state(),
  "mirror.remove": (p) => mirror.remove(p as { id?: unknown }),

  "recipe.recordStart": (p) => recipes.recordStart(p as { id?: unknown; url?: unknown }),
  "recipe.recordStop": (p) => recipes.recordStop(p as { id?: unknown }),
  "recipe.recording": (p) => recipes.recording(p as { id?: unknown }),
  "recipe.run": (p) => recipes.run(p as recipes.RunParams),
  "recipe.cancel": (p) => recipes.cancel(p as { jobId?: unknown }),
  "recipe.probe": (p) => recipes.probe(p as { id?: unknown; selector?: unknown; highlight?: unknown }),
  "recipe.actions": () => [...recipes.ACTIONS],
  "profileData.clear": (p) => profileData.clear(p),
  "profileData.usage": (p) => profileData.usage(p),
  "transfer.readProfile": (p) => transfer.readProfile(p as { engine?: unknown; dir?: unknown }),
  "transfer.sources": () => transfer.sources(),
  "transfer.readSource": (p) => transfer.readSource(p as { key?: unknown }),
  // Saved passwords go from the source straight into the new profile: only counts come back.
  "logins.importSource": (p) => logins.importSource(p as { key?: unknown; engine?: unknown; dir?: unknown }),
  "transfer.parseProfiles": (p) => transfer.parseProfiles(p as { path?: unknown }),
  "transfer.parseCookies": (p) => transfer.parseCookies(String((p as { text?: unknown }).text ?? "")),
});

try {
  browsers.cleanupStaging();
  tunnels.cleanupStale();
  launch.forgetServed();
  // Files that got around the umask in an earlier session (unpacked addons,
  // the browsers' font cache folder) become this user's alone again.
  makePrivate(CACHE_DIR);
} catch (e) {
  log("warn", `cleanup failed: ${e instanceof Error ? e.message : String(e)}`);
}
log("info", `engine ${ownVersion} ready (camoucore ${camoucoreVersion}, node ${process.versions.node})`);
