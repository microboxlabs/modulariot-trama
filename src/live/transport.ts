import { browserTransport } from "./browser";
import type { LiveTransport, LiveUpdate } from "./client";

function nativeTransport(): LiveTransport {
  const call = async <T>(cmd: string, args: Record<string, unknown>) => (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);
  return {
    watch: (request) => call("live_watch", { request }),
    refresh: (key) => call("live_refresh", { key }),
    read: (key) => call("live_read", { key }),
    async listen(fn) {
      const { listen } = await import("@tauri-apps/api/event");
      return listen<LiveUpdate>("live-update", (e) => fn(e.payload));
    },
  };
}

export const createTransport = (desktop: boolean): LiveTransport => (desktop ? nativeTransport() : browserTransport());
