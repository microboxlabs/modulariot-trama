import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveUpdate, WatchRequest } from "./client";

const sim = vi.hoisted(() => ({ fail: false, running: 0, most: 0, calls: 0, timeouts: [] as (number | undefined)[] }));

vi.mock("../dashboard/server", () => ({
  localServer: () => ({
    runQuery: async (_c: string, q: { statement?: string }, _p: unknown, _l: unknown, o?: { timeoutSeconds?: number }) => {
      sim.calls++;
      sim.timeouts.push(o?.timeoutSeconds);
      sim.running++;
      sim.most = Math.max(sim.most, sim.running);
      await new Promise((r) => setTimeout(r, Number(/wait (\d+)/.exec(q.statement ?? "")?.[1] ?? 0)));
      sim.running--;
      if (sim.fail) throw Object.assign(new Error("The statement did not finish within 20 seconds"), { kind: "limit", stage: "timeout" });
      return { columns: ["v"], rows: [{ v: "1" }], rowCount: 1, truncated: false };
    },
  }),
}));

const { browserTransport } = await import("./browser");
const { seed } = await import("./seed");

function query(key: string, statement: string, everySeconds = 10, paused = false) {
  return { key, connectionId: "c", kind: "SQL" as const, statement, parameters: [], everySeconds, timeoutSeconds: 20, visible: true, paused };
}

function request(everySeconds: number, paused = false): WatchRequest {
  return { board: { id: "b", title: "" }, pageVisible: true, queries: [query("k", "select v from t", everySeconds, paused)] };
}

const many = (...queries: ReturnType<typeof query>[]): WatchRequest => ({ board: { id: "b", title: "" }, pageVisible: true, queries });

describe("browser live transport", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal("window", globalThis);
    Object.assign(sim, { fail: false, running: 0, most: 0, calls: 0, timeouts: [] });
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

  it("keeps the rows as late after a timeout, and the error while it retries", async () => {
    const t = browserTransport();
    const got: LiveUpdate[] = [];
    await t.listen(async (u) => void got.push(u));
    await t.watch(many(query("k", "wait 0"), query("bare", "wait 1")));
    await vi.advanceTimersByTimeAsync(10);
    sim.fail = true;
    await vi.advanceTimersByTimeAsync(10_000);
    const late = (await t.read("k"))!;
    expect(late).toMatchObject({ status: "atrasado", error: { stage: "timeout" } });
    expect(late.reading?.rows).toHaveLength(1);

    await t.watch(many(query("bare2", "wait 1")));
    await vi.advanceTimersByTimeAsync(10);
    expect((await t.read("bare2"))?.status).toBe("error");
    got.length = 0;
    await vi.advanceTimersByTimeAsync(20_000);
    const retry = got.find((u) => u.key === "bare2" && u.runningSince);
    expect(retry).toMatchObject({ status: "error", error: { stage: "timeout" } });
    expect(sim.timeouts.every((s) => s === 20)).toBe(true);
  });

  it("runs two queries per connection, queues the rest and does not start a run twice", async () => {
    const t = browserTransport();
    const got: LiveUpdate[] = [];
    await t.listen(async (u) => void got.push(u));
    await t.watch(many(query("a", "wait 1000 a"), query("b", "wait 1000 b"), query("c", "wait 1000 c")));
    await vi.advanceTimersByTimeAsync(10);
    expect(got.some((u) => u.queued)).toBe(true);
    void t.refresh("a");
    await vi.advanceTimersByTimeAsync(3000);
    expect(sim.most).toBe(2);
    expect(sim.calls).toBe(3);
    expect(["a", "b", "c"].every((k) => got.some((u) => u.key === k && u.status === "vivo"))).toBe(true);
  });

  it("takes rows that ran in the query editor", async () => {
    const t = browserTransport();
    const got: LiveUpdate[] = [];
    await t.listen(async (u) => void got.push(u));
    await t.watch(many(query("k", "wait 5000")));
    seed("k", { columns: ["v"], rows: [{ v: "editor" }], rowCount: 1, truncated: false });
    expect(got.at(-1)).toMatchObject({ status: "vivo", reading: { rows: [{ v: "editor" }] } });
  });

  it("does not start a queued query that was paused or removed while it waited", async () => {
    const t = browserTransport();
    await t.watch(many(query("a", "wait 1000 a"), query("b", "wait 1000 b"), query("c", "wait 1000 c"), query("d", "wait 1000 d")));
    await vi.advanceTimersByTimeAsync(10);
    await t.watch(many(query("a", "wait 1000 a"), query("b", "wait 1000 b"), query("c", "wait 1000 c", 10, true)));
    await vi.advanceTimersByTimeAsync(3000);
    expect(sim.calls).toBe(2);
  });

  it("keeps a reading seeded during a run that then fails", async () => {
    const t = browserTransport();
    await t.watch(many(query("k", "wait 1000")));
    await vi.advanceTimersByTimeAsync(10);
    seed("k", { columns: ["v"], rows: [{ v: "editor" }], rowCount: 1, truncated: false });
    sim.fail = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(await t.read("k")).toMatchObject({ status: "atrasado", reading: { rows: [{ v: "editor" }] } });
  });
});
