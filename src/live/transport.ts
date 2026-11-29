import { browserTransport } from "./browser";
import type { LiveTransport, LiveUpdate, LookupAnswer } from "./client";
import type { Reading } from "./data";

let lookupSeq = 0;

function nativeTransport(): LiveTransport {
  const call = async <T>(cmd: string, args: Record<string, unknown>) => (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);
  return {
    watch: (request) => call("live_watch", { request }),
    refresh: (key) => call("live_refresh", { key }),
    read: (key) => call("live_read", { key }),
    async lookup(r, signal) {
      const id = `lookup-${++lookupSeq}`;
      const { timeoutSeconds, ...query } = r.query!;
      const cancel = () => void call("live_lookup_cancel", { id });
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const reading = await call<Reading>("live_lookup", { request: { id, board: r.board, query, timeoutSeconds, parameter: r.parameter, value: r.key } });
        return { columns: reading.columns, row: reading.rows[0] ?? null, at: reading.at } satisfies LookupAnswer;
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    async listen(fn) {
      const { listen } = await import("@tauri-apps/api/event");
      return listen<LiveUpdate>("live-update", (e) => fn(e.payload));
    },
  };
}

export const createTransport = (desktop: boolean): LiveTransport => (desktop ? nativeTransport() : browserTransport());
