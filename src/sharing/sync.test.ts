import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BoardDoc, BoardQuery } from "../board/document";
import type { QueryState } from "../live/client";
import type { Reading } from "../live/data";
import { ShareError } from "./api";
import type { ShareDetail } from "./contract";
import { desktopQueries, ShareSync } from "./sync";

const query = (statement: string): BoardQuery => ({ connectionId: "c", kind: "SQL", statement, parameters: [], refresh: { everySeconds: 30 } });
const reading = (at: string): Reading => ({ columns: ["v"], rows: [{ v: 1 }], at, rowCount: 1, truncated: false });

function setup() {
  const doc = { queries: { q_1: query("select 1"), q_2: query("select 2 edited"), q_3: query("select 3") } } as unknown as BoardDoc;
  const states = new Map<string, QueryState>();
  const listeners = new Set<() => void>();
  const sent: Record<string, Reading>[] = [];
  const putData = vi.fn(async (_id: string, data: Record<string, Reading>) => {
    sent.push(data);
    return Object.keys(data);
  });
  const published = { q_1: query("select 1"), q_2: query("select 2"), q_3: query("select 3") };
  const reload = vi.fn(async (): Promise<Record<string, BoardQuery>> => published);
  const sync = new ShareSync({
    api: { putData },
    shareId: "S",
    published,
    reload,
    live: { subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)), state: (id) => states.get(id) },
    doc: () => doc,
    everyMs: 10_000,
  });
  const read = (id: string, at: string) => {
    states.set(id, { key: id, status: "vivo", paused: false, everySeconds: 30, origin: "live", reading: reading(at) });
    for (const fn of listeners) fn();
  };
  return { sync, read, sent, putData, reload };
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

  it("reads the queries to send again when the server stores only some, and stops sending the others", async () => {
    const { sync, read, sent, putData, reload } = setup();
    putData.mockImplementationOnce(async (_id, data) => {
      sent.push(data);
      return ["q_1"];
    });
    reload.mockResolvedValueOnce({ q_1: query("select 1") });
    sync.start();
    read("q_1", "2026-12-05T14:32:00.000Z");
    read("q_3", "2026-12-05T14:32:00.000Z");
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ q_1: reading("2026-12-05T14:32:00.000Z"), q_3: reading("2026-12-05T14:32:00.000Z") }]);
    expect(reload).toHaveBeenCalledTimes(1);
    read("q_1", "2026-12-05T14:32:30.000Z");
    read("q_3", "2026-12-05T14:32:30.000Z");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent.at(-1)).toEqual({ q_1: reading("2026-12-05T14:32:30.000Z") });
    expect(reload).toHaveBeenCalledTimes(1);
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

describe("desktopQueries", () => {
  it("keeps the desktop queries the published board has", async () => {
    const api = {
      detail: async () => ({ desktopQueries: ["q_1", "q_9"], runnerQueries: [{ query: "q_2", runner: "R", runnerName: "Bodega" }] }) as unknown as ShareDetail,
      publishedBoard: async () => ({ queries: { q_1: query("select 1"), q_2: query("select 2") } }) as unknown as BoardDoc,
    };
    expect(await desktopQueries(api, "S")).toEqual({ q_1: query("select 1") });
  });
});
