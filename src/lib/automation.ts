/**
 * Automation (group I): the local API's state, where a running profile is
 * driven from, and the code samples the window shows.
 */
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { on, type EngineId, type Settings } from "@/lib/ipc";

export interface ApiStatus {
  running: boolean;
  port: number;
  url: string;
  error: string | null;
  requests: number;
}

export interface Automation {
  id: string;
  engine: EngineId;
  playwright: { wsEndpoint: string; browserType: "chromium" | "firefox"; version: string };
  cdp: { url: string; wsEndpoint: string } | null;
}

export const automationApi = {
  status: () => invoke<ApiStatus>("api_status"),
  regenerateToken: () => invoke<Settings>("api_regenerate_token"),
  saveSdk: (kind: "python" | "node", path: string) => invoke<void>("api_save_sdk", { kind, path }),
  endpoints: (id: string) => invoke<Automation>("profile_automation", { id }),
};

interface ApiState {
  status: ApiStatus | null;
  refresh: () => Promise<void>;
}

export const useApiStatus = create<ApiState>((set) => ({
  status: null,
  refresh: async () => set({ status: await automationApi.status() }),
}));

let wired = false;
export function wireApiStatus() {
  if (wired) return;
  wired = true;
  void on<ApiStatus>("api://status", (status) => useApiStatus.setState({ status }));
  void useApiStatus.getState().refresh();
}

/** The Playwright the engine runs: a client must have the same major.minor. */
export const PLAYWRIGHT_LINE = "1.62";

/** Every route, with the key of its description (automation.routes.<key>). */
export const ROUTES: { method: string; path: string; key: string }[] = [
  { method: "GET", path: "/api/v1/status", key: "status" },
  { method: "GET", path: "/api/v1/profiles", key: "list" },
  { method: "POST", path: "/api/v1/profiles", key: "create" },
  { method: "GET", path: "/api/v1/profiles/{id}", key: "get" },
  { method: "PATCH", path: "/api/v1/profiles/{id}", key: "update" },
  { method: "DELETE", path: "/api/v1/profiles/{id}", key: "delete" },
  { method: "POST", path: "/api/v1/profiles/{id}/restore", key: "restore" },
  { method: "POST", path: "/api/v1/profiles/{id}/start", key: "start" },
  { method: "POST", path: "/api/v1/profiles/{id}/stop", key: "stop" },
  { method: "POST", path: "/api/v1/profiles/{id}/kill", key: "kill" },
  { method: "GET", path: "/api/v1/profiles/{id}/automation", key: "automation" },
  { method: "POST", path: "/api/v1/profiles/{id}/open", key: "open" },
  { method: "GET", path: "/api/v1/profiles/{id}/tabs", key: "tabs" },
  { method: "GET", path: "/api/v1/profiles/{id}/cookies", key: "cookies" },
  { method: "POST", path: "/api/v1/profiles/{id}/cookies", key: "setCookies" },
  { method: "POST", path: "/api/v1/profiles/{id}/fingerprint", key: "fingerprint" },
  { method: "GET", path: "/api/v1/running", key: "running" },
  { method: "POST", path: "/api/v1/stop-all", key: "stopAll" },
  { method: "GET", path: "/api/v1/groups", key: "groups" },
  { method: "POST", path: "/api/v1/groups", key: "createGroup" },
  { method: "GET", path: "/api/v1/proxies", key: "proxies" },
  { method: "POST", path: "/api/v1/proxies", key: "addProxy" },
  { method: "POST", path: "/api/v1/proxies/check", key: "checkProxies" },
  { method: "GET", path: "/api/v1/extensions", key: "extensions" },
  { method: "GET", path: "/api/v1/recipes", key: "recipes" },
  { method: "POST", path: "/api/v1/recipes", key: "createRecipe" },
  { method: "GET", path: "/api/v1/recipes/{id}", key: "getRecipe" },
  { method: "PATCH", path: "/api/v1/recipes/{id}", key: "updateRecipe" },
  { method: "DELETE", path: "/api/v1/recipes/{id}", key: "deleteRecipe" },
  { method: "POST", path: "/api/v1/recipes/{id}/run", key: "runRecipe" },
  { method: "GET", path: "/api/v1/runs", key: "runs" },
  { method: "GET", path: "/api/v1/runs/{id}", key: "getRun" },
  { method: "POST", path: "/api/v1/runs/{id}/cancel", key: "cancelRun" },
  { method: "GET", path: "/api/v1/tables", key: "tables" },
  { method: "GET", path: "/api/v1/tables/{id}/rows", key: "tableRows" },
  { method: "POST", path: "/api/v1/tables/{id}/rows", key: "appendRows" },
  { method: "DELETE", path: "/api/v1/tables/{id}", key: "deleteTable" },
  { method: "GET", path: "/api/v1/tasks", key: "tasks" },
  { method: "POST", path: "/api/v1/tasks/{id}/run", key: "runTask" },
  { method: "GET", path: "/api/v1/agent/handoff", key: "agentHandoff" },
  { method: "POST", path: "/api/v1/agent/questions/{id}/answer", key: "answerQuestion" },
  { method: "POST", path: "/api/v1/profiles/{id}/take-control", key: "takeControl" },
  { method: "POST", path: "/api/v1/profiles/{id}/return-control", key: "returnControl" },
  { method: "POST", path: "/mcp", key: "mcp" },
];

export type SampleLang = "python" | "pythonSdk" | "node" | "nodeSdk" | "puppeteer" | "curl";
export const SAMPLE_LANGS: SampleLang[] = ["python", "pythonSdk", "node", "nodeSdk", "puppeteer", "curl"];

export interface SampleInput {
  url: string;
  token: string;
  id: string;
  name: string;
  engine: EngineId;
}

/** Code that opens the profile and drives it, ready to paste. */
export function sample(lang: SampleLang, x: SampleInput): string {
  const api = `${x.url}/api/v1`;
  const type = x.engine === "camouwolf" ? "chromium" : "firefox";
  const other = x.engine === "camouwolf" ? "firefox" : "chromium";
  switch (lang) {
    case "python":
      return `# pip install "playwright==${PLAYWRIGHT_LINE}.*"
import json, urllib.request
from playwright.sync_api import sync_playwright

API = "${api}"
TOKEN = "${x.token}"
PROFILE = "${x.id}"  # ${x.name}

def call(method, path, body=None):
    req = urllib.request.Request(API + path, method=method, data=json.dumps(body or {}).encode(),
                                 headers={"Authorization": "Bearer " + TOKEN, "Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        return json.load(r)

ws = call("POST", f"/profiles/{PROFILE}/start")["automation"]["playwright"]["wsEndpoint"]
with sync_playwright() as p:
    browser = p.${type}.connect(ws)       # ${x.engine === "camouwolf" ? "Camouwolf" : "Camoucat"} profile (the other engine: p.${other})
    context = browser.contexts[0]           # the profile: its cookies, fingerprint, proxy
    page = context.pages[0] if context.pages else context.new_page()
    page.goto("https://example.com")
    print(page.title())
    browser.close()                         # disconnects; the profile stays open
call("POST", f"/profiles/{PROFILE}/stop")
`;
    case "pythonSdk":
      return `# pip install "playwright==${PLAYWRIGHT_LINE}.*"
# camou_manager.py next to this script (Automation > API > Save the SDK)
from playwright.sync_api import sync_playwright
from camou_manager import CamouManager

cm = CamouManager()                         # finds the app by itself
PROFILE = "${x.id}"  # ${x.name}
with sync_playwright() as p:
    browser, context = cm.connect(p, PROFILE)
    page = context.pages[0] if context.pages else context.new_page()
    page.goto("https://example.com")
    print(page.title())
    browser.close()
cm.stop(PROFILE)

# More: cm.profiles(search="Shop"), cm.create_profile(name="Shop 9", engine="camoucat",
#   proxy="socks5://user:pass@1.2.3.4:1080"), cm.cookies(PROFILE), cm.set_cookies(PROFILE, text=open("cookies.txt").read())
`;
    case "node":
      return `// npm i playwright-core@${PLAYWRIGHT_LINE}
import { ${type} } from "playwright-core";

const API = "${api}";
const TOKEN = "${x.token}";
const PROFILE = "${x.id}"; // ${x.name}

const call = async (method, path, body) =>
  (await fetch(API + path, { method, headers: { Authorization: \`Bearer \${TOKEN}\`, "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) })).json();

const { automation } = await call("POST", \`/profiles/\${PROFILE}/start\`);
const browser = await ${type}.connect(automation.playwright.wsEndpoint); // the other engine: ${other}
const context = browser.contexts()[0]; // the profile: its cookies, fingerprint, proxy
const page = context.pages()[0] ?? (await context.newPage());
await page.goto("https://example.com");
console.log(await page.title());
await browser.close(); // disconnects; the profile stays open
await call("POST", \`/profiles/\${PROFILE}/stop\`);
`;
    case "nodeSdk":
      return `// npm i playwright-core@${PLAYWRIGHT_LINE}
// camou-manager.mjs next to this script (Automation > API > Save the SDK)
import * as playwright from "playwright-core";
import { CamouManager } from "./camou-manager.mjs";

const cm = new CamouManager(); // finds the app by itself
const PROFILE = "${x.id}"; // ${x.name}
const { browser, context } = await cm.connect(playwright, PROFILE);
const page = context.pages()[0] ?? (await context.newPage());
await page.goto("https://example.com");
console.log(await page.title());
await browser.close();
await cm.stop(PROFILE);

// More: cm.profiles({ search: "Shop" }), cm.createProfile({ name: "Shop 9", proxy: "socks5://user:pass@1.2.3.4:1080" }),
//   cm.cookies(PROFILE), cm.connectPuppeteer(puppeteer, PROFILE) for Camouwolf profiles
`;
    case "puppeteer":
      return `// npm i puppeteer-core          (Camouwolf profiles only)
import puppeteer from "puppeteer-core";

const API = "${api}";
const TOKEN = "${x.token}";
const PROFILE = "${x.id}"; // ${x.name}

const call = async (method, path, body) =>
  (await fetch(API + path, { method, headers: { Authorization: \`Bearer \${TOKEN}\`, "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) })).json();

// remoteDebugging opens the DevTools port (or turn it on in the profile's settings).
const { automation } = await call("POST", \`/profiles/\${PROFILE}/start\`, { remoteDebugging: true });
const browser = await puppeteer.connect({ browserWSEndpoint: automation.cdp.wsEndpoint, defaultViewport: null });
const page = await browser.newPage();
await page.goto("https://example.com");
console.log(await page.title());
await browser.disconnect(); // the profile stays open

// Playwright of any version works the same way: chromium.connectOverCDP(automation.cdp.url)
`;
    case "curl":
      return `# Profiles
curl -H "Authorization: Bearer ${x.token}" ${api}/profiles

# Open "${x.name}" and get where to connect (automation.playwright.wsEndpoint)
curl -X POST -H "Authorization: Bearer ${x.token}" -H "Content-Type: application/json" \\
  -d '{"headless": false}' ${api}/profiles/${x.id}/start

# Close it
curl -X POST -H "Authorization: Bearer ${x.token}" ${api}/profiles/${x.id}/stop

# A new profile with a proxy (add "group": "<name>" to put it in a group you already have)
curl -X POST -H "Authorization: Bearer ${x.token}" -H "Content-Type: application/json" \\
  -d '{"name": "Shop 9", "engine": "${x.engine}", "proxy": "socks5://user:pass@1.2.3.4:1080"}' \\
  ${api}/profiles

# Windows PowerShell: write curl.exe, and put the JSON in a file: -d "@body.json"
`;
  }
}
