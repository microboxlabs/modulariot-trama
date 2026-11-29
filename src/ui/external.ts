import { isDesktop } from "../storage/storage";

/** Opens an http(s) or mailto link in the system browser (desktop) or a new tab (browser build). */
export function openExternal(url: string) {
  if (!/^(https?:|mailto:)/i.test(url)) return;
  if (isDesktop()) void import("@tauri-apps/plugin-opener").then((m) => m.openUrl(url));
  else window.open(url, "_blank", "noopener");
}
