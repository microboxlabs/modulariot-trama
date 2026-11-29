import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyBoard, type BoardDoc } from "../board/document";
import type { Connection } from "../dashboard/server";
import { LiveClient, queryKey, shownStatus, type LiveTransport, type LiveUpdate, type WatchRequest } from "./client";

function fake() {
  const requests: WatchRequest[] = [];
  let push: (u: LiveUpdate) => void = () => {};
  const transport: LiveTransport = {
    watch: async (r) => {
      requests.push(r);
      return r.queries.map((q) => ({ key: q.key, status: "cargando", paused: false, everySeconds: q.everySeconds, origin: "none" }));
    },
    refresh: async () => {},
    read: async () => null,
    listen: async (fn) => ((push = fn), () => {}),
  };
  return { transport, requests, push: (u: LiveUpdate) => push(u) };
}

const CONNECTIONS = [{ id: "c" }, { id: "c2" }] as Connection[];

function board(): BoardDoc {
  const doc = emptyBoard();
  const q = (parameters: BoardDoc["queries"][string]["parameters"], every: number) => ({ connectionId: "c", kind: "SQL" as const, statement: "select v from t", parameters, refresh: { everySeconds: every } });
  doc.queries.q1 = q([{ name: "b", type: "number", value: 2 }, { name: "a", type: "number", value: 1 }], 30);
  doc.queries.q2 = q([{ name: "b", type: "number", value: 2 }, { name: "a", type: "number", value: 1 }], 10);
  doc.queries.blank = { ...q([], 10), statement: " " };
  doc.queries.gone = { ...q([], 10), connectionId: "not-here" };
  const node = (id: string, queryId: string) => ({ id, kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {}, queryId });
  for (const id of ["q1", "q2", "blank", "gone"]) doc.nodes[`n_${id}`] = node(`n_${id}`, id);
  return doc;
}

describe("LiveClient", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("watches one key for equal queries, with the shortest interval and any visibility", async () => {
    const f = fake();
    const live = LiveClient.create(f.transport, async () => CONNECTIONS);
    const doc = board();
    live.setDoc(doc);
    live.setVisible(["q1"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].queries).toEqual([
      { key: queryKey(doc.queries.q2), connectionId: "c", kind: "SQL", statement: "select v from t", parameters: doc.queries.q1.parameters, everySeconds: 10, visible: true, paused: false },
    ]);
    expect(live.state("q1")).toEqual(live.state("q2"));
    expect(live.state("blank")?.status).toBe("sin_definir");
    expect(live.state("gone")?.status).toBe("falta_conexion");
  });

  it("sends the pause kept in the document and runs nothing before the connections are known", async () => {
    const f = fake();
    let release: (l: Connection[]) => void = () => {};
    const live = LiveClient.create(f.transport, () => new Promise((r) => (release = r)));
    const doc = board();
    doc.queries.q1.paused = true;
    doc.queries.q2.paused = true;
    live.setDoc(doc);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.requests.at(-1)?.queries ?? []).toEqual([]);
    release(CONNECTIONS);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.requests.at(-1)?.queries.map((q) => q.paused)).toEqual([true]);
    expect(live.state("q1")?.paused).toBe(true);
  });

  it("keeps the rows it has when an update brings none", async () => {
    const f = fake();
    const live = LiveClient.create(f.transport, async () => CONNECTIONS);
    const doc = board();
    live.setDoc(doc);
    await vi.advanceTimersByTimeAsync(200);
    const key = queryKey(doc.queries.q1);
    const reading = { columns: ["v"], rows: [{ v: 1 }], at: new Date().toISOString(), rowCount: 1, truncated: false };
    f.push({ key, status: "vivo", paused: false, everySeconds: 10, origin: "live", reading, readingAt: reading.at });
    f.push({ key, status: "sin_conexion", paused: false, everySeconds: 10, origin: "live", readingAt: reading.at, error: { at: reading.at, kind: "upstream", stage: "tcp", message: "Could not reach the database" } });
    expect(live.state("q1")).toMatchObject({ status: "sin_conexion", reading });
    f.push({ key: "someone else", status: "vivo", paused: false, everySeconds: 10, origin: "live" });
    expect(live.version).toBe(4);
  });

  it("shows a live query as late after two and a half intervals", () => {
    const at = new Date("2026-11-29T10:00:00Z").getTime();
    const s: LiveUpdate = { key: "k", status: "vivo", paused: false, everySeconds: 10, origin: "live", readingAt: new Date(at).toISOString() };
    expect(shownStatus(s, at + 20_000)).toBe("vivo");
    expect(shownStatus(s, at + 31_000)).toBe("atrasado");
    expect(shownStatus(undefined)).toBe("cargando");
  });
});
