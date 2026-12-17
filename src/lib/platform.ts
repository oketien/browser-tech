/** "macos", "windows", "linux"; read once from the user agent. */
export const platform: "macos" | "windows" | "linux" = (() => {
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("mac")) return "macos";
  if (ua.includes("win")) return "windows";
  return "linux";
})();

export const isMac = platform === "macos";
