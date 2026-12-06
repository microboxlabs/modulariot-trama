import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardDoc, BoardQuery } from "../board/document";
import type { QueryState } from "../live/client";
import type { Reading } from "../live/data";
import { ShareError } from "./api";
import { ShareSync } from "./sync";

const query = (statement: string): BoardQuery => ({ connectionId: "c", kind: "SQL", statement, parameters: [], refresh: { everySeconds: 30 } });
const reading = (at: string): Reading => ({ columns: ["v"], rows: [{ v: 1 }], at, rowCount: 1, truncated: false });

function setup() {
  const doc = { queries: { q_1: query("select 1"), q_2: query("select 2 edited") } } as unknown as BoardDoc;
  const states = new Map<string, QueryState>();
  const listeners = new Set<() => void>();
  const sent: Record<string, Reading>[] = [];
  const putData = vi.fn(async (_id: string, data: Record<string, Reading>) => {
    sent.push(data);
    return Object.keys(data);
  });
  const sync = new ShareSync({
    api: { putData },
    shareId: "S",
    published: { q_1: query("select 1"), q_2: query("select 2") },
    live: { subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)), state: (id) => states.get(id) },
    doc: () => doc,
    everyMs: 10_000,
  });
  const read = (id: string, at: string) => {
    states.set(id, { key: id, status: "vivo", paused: false, everySeconds: 30, origin: "live", reading: reading(at) });
    for (const fn of listeners) fn();
  };
  return { sync, read, sent, putData };
}

describe("ShareSync", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("sends new rows of unchanged published queries, at most every interval", async () => {
    const { sync, read, sent } = setup();
    sync.start();
    read("q_1", "2026-12-05T14:32:00.000Z");
    read("q_2", "2026-12-05T14:32:00.000Z");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ q_1: reading("2026-12-05T14:32:00.000Z") }]);
    read("q_1", "2026-12-05T14:32:30.000Z");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent.at(-1)).toEqual({ q_1: reading("2026-12-05T14:32:30.000Z") });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sent).toHaveLength(2);
    sync.stop();
  });

  it("stops when the share is gone", async () => {
    const { sync, read, putData } = setup();
    putData.mockRejectedValueOnce(new ShareError(404, "not_found", "No existe"));
    sync.start();
    read("q_1", "2026-12-05T14:32:00.000Z");
    await vi.advanceTimersByTimeAsync(0);
    read("q_1", "2026-12-05T14:33:00.000Z");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(putData).toHaveBeenCalledTimes(1);
  });
});
