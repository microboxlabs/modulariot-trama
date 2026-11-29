import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveUpdate, WatchRequest } from "./client";

vi.mock("../dashboard/server", () => ({
  localServer: () => ({ runQuery: async () => ({ columns: ["v"], rows: [{ v: "1" }] }) }),
}));

const { browserTransport } = await import("./browser");

function request(everySeconds: number, paused = false): WatchRequest {
  const q = { key: "k", connectionId: "c", kind: "SQL" as const, statement: "select v from t", parameters: [], everySeconds, visible: true, paused };
  return { board: { id: "b", title: "" }, pageVisible: true, queries: [q] };
}

describe("browser live transport", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("sends a new interval or pause with the next run moved, and waits the new interval", async () => {
    const t = browserTransport();
    const got: LiveUpdate[] = [];
    await t.listen(async (u) => void got.push(u));
    await t.watch(request(10));
    await vi.advanceTimersByTimeAsync(10);
    const live = got.findLast((u) => u.status === "vivo")!;
    expect(live.everySeconds).toBe(10);

    got.length = 0;
    await t.watch(request(300));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ everySeconds: 300, status: "vivo", reading: undefined });
    expect(Date.parse(got[0].nextRunAt!) - Date.parse(live.lastRunAt!)).toBe(300_000);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(got).toHaveLength(1);
    await t.watch(request(300));
    expect(got).toHaveLength(1);
    await t.watch(request(300, true));
    expect(got.at(-1)?.paused).toBe(true);
  });
});
