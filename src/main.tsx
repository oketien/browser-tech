import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { setLanguage } from "./lib/i18n";
import App from "./App";
import { api } from "./lib/ipc";
import { useApp } from "./lib/store";

window.addEventListener("error", (e) => {
  void api.log("error", `window error: ${e.message} at ${e.filename}:${e.lineno}`);
});
window.addEventListener("unhandledrejection", (e) => {
  void api.log("error", `unhandled rejection: ${String(e.reason?.stack ?? e.reason)}`);
});

// The browser's own context menu (Reload, Inspect) does not belong in the app.
if (!import.meta.env.DEV) {
  window.addEventListener("contextmenu", (e) => {
    const target = e.target as HTMLElement;
    if (!target.closest("input, textarea, .selectable")) e.preventDefault();
  });
}

async function boot() {
  const [info, settings] = await Promise.all([api.appInfo(), api.getSettings()]);
  // A language outside the main bundle loads before the first render, so the
  // window does not open in Vietnamese and then switch.
  await setLanguage(settings.language);
  useApp.getState().init(info, settings);
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
  // Show the window once React has committed the first render, so it never
  // flashes empty. Not requestAnimationFrame: a hidden window gets no frames.
  setTimeout(() => void api.frontendReady(), 30);
}

void boot().catch((e) => {
  void api.log("error", `boot failed: ${String(e?.stack ?? e)}`);
  void api.frontendReady();
  document.getElementById("root")!.textContent = `Camou Manager could not start: ${String(e)}`;
});
