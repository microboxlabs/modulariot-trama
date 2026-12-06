import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShareError } from "./api";
import { forReader, ShareFeed, type FeedStatus } from "./feed";

class FakeSource {
  static all: FakeSource[] = [];
  handlers = new Map<string, ((e: Event) => void)[]>();
  onerror: ((e: Event) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeSource.all.push(this);
  }
  addEventListener(name: string, fn: (e: Event) => void) {
    this.handlers.set(name, [...(this.handlers.get(name) ?? []), fn]);
  }
  close() {
    this.closed = true;
  }
  emit(name: string, data: unknown) {
    for (const fn of this.handlers.get(name) ?? []) fn({ data: JSON.stringify(data) } as MessageEvent);
  }
  fail() {
    this.onerror?.(new Event("error"));
  }
}

const last = () => FakeSource.all.at(-1)!;

function feed(ticket: () => Promise<{ ticket: string; expiresInSeconds: number }>) {
  const statuses: FeedStatus[] = [];
  const versions: number[] = [];
  const f = new ShareFeed({
    api: { ticket, eventsUrl: (id, t) => `/api/view/${id}/events?ticket=${t}` },
    shareId: "S",
    onStatus: (s) => statuses.push(s),
    onVersion: (v) => versions.push(v),
    open: (url) => new FakeSource(url),
    delaysMs: [100, 200],
    random: () => 0.5,
  });
  return { f, statuses, versions };
}

describe("ShareFeed", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeSource.all = [];
  });
  afterEach(() => vi.useRealTimers());

  it("opens the stream with a fresh ticket and keeps the rows of each query", async () => {
    let n = 0;
    const { f, statuses } = feed(async () => ({ ticket: `t${++n}`, expiresInSeconds: 60 }));
    const seen: string[] = [];
    await f.listen((u) => seen.push(u.key));
    f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(last().url).toBe("/api/view/S/events?ticket=t1");
    last().emit("ready", { id: "S", version: 1, role: "lector", queries: ["q_1"] });
    expect(statuses.at(-1)).toEqual({ kind: "live" });
    last().emit("update", { key: "q_1", status: "vivo", paused: false, everySeconds: 10, origin: "live", reading: { columns: ["v"], rows: [{ v: 1 }], at: "x", rowCount: 1, truncated: false } });
    last().emit("update", { key: "q_1", status: "vivo", paused: false, everySeconds: 10, origin: "live" });
    expect(seen).toEqual(["q_1", "q_1"]);
    expect((await f.read("q_1"))?.reading?.rows).toEqual([{ v: 1 }]);
    expect(await f.watch({ queries: [{ key: "q_1" }, { key: "q_2" }] })).toHaveLength(1);
  });

  it("reconnects with backoff after an error and resets once ready", async () => {
    let n = 0;
    const { f, statuses } = feed(async () => ({ ticket: `t${++n}`, expiresInSeconds: 60 }));
    f.start();
    await vi.advanceTimersByTimeAsync(0);
    last().fail();
    expect(FakeSource.all[0].closed).toBe(true);
    expect(statuses.at(-1)).toEqual({ kind: "reconnecting", attempt: 1, inMs: 100 });
    await vi.advanceTimersByTimeAsync(100);
    expect(last().url).toContain("ticket=t2");
    last().fail();
    expect(statuses.at(-1)).toEqual({ kind: "reconnecting", attempt: 2, inMs: 200 });
    await vi.advanceTimersByTimeAsync(200);
    last().emit("ready", {});
    last().fail();
    expect(statuses.at(-1)).toEqual({ kind: "reconnecting", attempt: 1, inMs: 100 });
    f.stop();
  });

  it("retries when the ticket request cannot reach the server", async () => {
    let calls = 0;
    const { f, statuses } = feed(async () => {
      if (++calls === 1) throw new ShareError(0, "unreachable", "x");
      return { ticket: "ok", expiresInSeconds: 60 };
    });
    f.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(statuses.at(-1)?.kind).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(100);
    expect(last().url).toContain("ticket=ok");
  });

  it("asks for the new document on version and keeps streaming", async () => {
    const { f, versions } = feed(async () => ({ ticket: "t", expiresInSeconds: 60 }));
    f.start();
    await vi.advanceTimersByTimeAsync(0);
    last().emit("version", { version: 3 });
    expect(versions).toEqual([3]);
    expect(last().closed).toBe(false);
  });

  it("ends without reconnecting on revoked, expired or lost access", async () => {
    for (const [event, data, reason] of [["revoked", { reason: "unpublished" }, "unpublished"], ["revoked", { reason: "access" }, "access"], ["expired", {}, "expired"], ["expired", { reason: "unverified" }, "unverified"]] as const) {
      FakeSource.all = [];
      const { f, statuses } = feed(async () => ({ ticket: "t", expiresInSeconds: 60 }));
      f.start();
      await vi.advanceTimersByTimeAsync(0);
      last().emit(event, data);
      expect(statuses.at(-1)).toEqual({ kind: "ended", reason });
      expect(last().closed).toBe(true);
      last().fail();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(FakeSource.all).toHaveLength(1);
    }
  });

  it("reconnects when the server shuts down", async () => {
    const { f, statuses } = feed(async () => ({ ticket: "t", expiresInSeconds: 60 }));
    f.start();
    await vi.advanceTimersByTimeAsync(0);
    last().emit("revoked", { reason: "shutdown" });
    expect(statuses.at(-1)?.kind).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSource.all).toHaveLength(2);
  });

  it("stops when the ticket is refused", async () => {
    for (const [status, code, reason] of [[401, "x", "unauthenticated"], [403, "x", "forbidden"], [404, "x", "not_found"], [0, "invalid_request", "not_found"]] as const) {
      const { f, statuses } = feed(async () => {
        throw new ShareError(status, code, "x");
      });
      f.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(statuses.at(-1)).toEqual({ kind: "ended", reason });
    }
  });

  it("asks the server for a lookup by node and key only", async () => {
    const calls: unknown[][] = [];
    const f = new ShareFeed({
      api: { ticket: async () => ({ ticket: "t", expiresInSeconds: 60 }), eventsUrl: () => "", lookup: async (...a) => (calls.push(a.slice(0, 3)), { columns: ["m"], row: { m: 1 }, at: "" }) },
      shareId: "S",
    });
    const r = await f.lookup({ board: { id: "b", title: "" }, nodeId: "n_m", key: "C-201", parameter: "unidad" }, new AbortController().signal);
    expect(r.row).toEqual({ m: 1 });
    expect(calls).toEqual([["S", "n_m", "C-201"]]);
  });
});

describe("forReader", () => {
  const rows = { columns: ["v"], rows: [{ v: 1 }], at: "2026-12-05T14:32:00.000Z", rowCount: 1, truncated: false };
  const base = { key: "q", paused: false, everySeconds: 30, origin: "live" as const };

  it("turns a failed run into the last rows and when they were read", () => {
    const prev = { ...base, status: "vivo" as const, reading: rows, readingAt: rows.at };
    const failed = { ...base, status: "sin_conexion" as const, error: { at: "x", kind: "upstream", message: "El servidor no alcanza la base de datos." } };
    const shown = forReader(failed, prev);
    expect(shown).toEqual({ ...base, status: "vivo", origin: "snapshot", reading: rows, readingAt: rows.at });
    expect(forReader(failed, undefined)).toEqual({ ...base, status: "vivo", origin: "snapshot" });
    expect(forReader(prev, undefined)).toBe(prev);
  });
});
