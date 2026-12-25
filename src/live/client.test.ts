import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyBoard, type BoardDoc } from "../board/document";
import type { Connection } from "../dashboard/server";
import { metaLine } from "../board/querynode";
import { waitingLines } from "../board/live";
import { boardStatus, failureMessage, LiveClient, queryKey, runText, shownStatus, type LiveTransport, type LiveUpdate, type LookupRequest, type WatchRequest } from "./client";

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
    doc.queries.q1.refresh.timeoutSeconds = 60;
    live.setDoc(doc);
    live.setVisible(["q1"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.requests).toHaveLength(1);
    expect(f.requests[0].queries).toEqual([
      { key: queryKey(doc.queries.q2), connectionId: "c", kind: "SQL", statement: "select v from t", parameters: doc.queries.q1.parameters, everySeconds: 10, timeoutSeconds: 60, visible: true, paused: false },
    ]);
    expect(live.state("q1")).toEqual(live.state("q2"));
    expect(live.state("blank")?.status).toBe("sin_definir");
    expect(live.state("gone")?.status).toBe("falta_conexion");
  });

  it("never runs a query on a connection read only by data preparation, and says so without an error", async () => {
    const f = fake();
    const live = LiveClient.create(f.transport, async () => [...CONNECTIONS, { id: "sap", name: "S/4HANA", type: "SAP_ODATA" }] as Connection[]);
    const doc = board();
    doc.queries.sap = { connectionId: "sap", kind: "ODATA", statement: "API_SALES_ORDER_SRV/A_SalesOrder", parameters: [], refresh: { everySeconds: 60 } };
    doc.nodes.n_sap = { id: "n_sap", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {}, queryId: "sap" };
    live.setDoc(doc);
    live.setVisible(["sap", "q1"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(f.requests.flatMap((r) => r.queries.map((q) => q.connectionId))).toEqual(["c"]);
    const state = live.state("sap");
    expect(state?.status).toBe("al_preparar");
    expect(await live.readOrRun(doc.queries.sap, 50)).toBeNull();
    expect(f.requests).toHaveLength(1);
    expect(waitingLines("al_preparar", state)[0]).toBe("Se lee al preparar los datos");
    expect(metaLine({ connection: { name: "S/4HANA", type: "SAP_ODATA" }, status: "al_preparar", state, now: 0, query: doc.queries.sap })).toBe("S/4HANA · se lee al preparar los datos");
    expect(boardStatus([{ status: "al_preparar", paused: false }, { status: "vivo", paused: false }])).toEqual({ label: "En vivo", tone: "ok" });
  });

  it("leaves to data preparation a query whose nodes only feed preparation sources", async () => {
    const f = fake();
    const live = LiveClient.create(f.transport, async () => CONNECTIONS);
    const doc = board();
    doc.nodes.src = { id: "src", kind: "source", x: 400, y: 0, w: 280, h: 104, z: 1, spec: {} };
    doc.edges.e1 = { id: "e1", from: "n_q1", to: "src" };
    doc.queries.q1.statement = "select w from t";
    live.setDoc(doc);
    live.setVisible(["q1", "q2"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(live.state("q1")?.status).toBe("al_preparar");
    expect(f.requests[0].queries.map((q) => q.statement)).toEqual(["select v from t"]);
    doc.nodes.n_q1b = { ...doc.nodes.n_q1, id: "n_q1b" };
    live.setDoc({ ...doc });
    expect(live.state("q1")?.status).not.toBe("al_preparar");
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

  it("reports the connection type once, the first time a live run returns rows", async () => {
    const f = fake();
    const onRows = vi.fn();
    const live = LiveClient.create(f.transport, async () => [{ id: "c", type: "MYSQL" }] as Connection[], { onRows });
    const doc = board();
    live.setDoc(doc);
    await vi.advanceTimersByTimeAsync(200);
    const key = queryKey(doc.queries.q1);
    const at = new Date().toISOString();
    const reading = (n: number) => ({ columns: ["v"], rows: Array.from({ length: n }, (_, v) => ({ v })), at, rowCount: n, truncated: false });
    f.push({ key, status: "vivo", paused: false, everySeconds: 10, origin: "cache", reading: reading(1) });
    f.push({ key, status: "vivo", paused: false, everySeconds: 10, origin: "live", reading: reading(0) });
    expect(onRows).not.toHaveBeenCalled();
    f.push({ key, status: "vivo", paused: false, everySeconds: 10, origin: "live", reading: reading(2) });
    f.push({ key, status: "vivo", paused: false, everySeconds: 10, origin: "live", reading: reading(3) });
    expect(onRows.mock.calls).toEqual([["MYSQL"]]);
  });

  it("keeps a run's first event that came before the answer to watch, and takes the cached rows from that answer", async () => {
    const doc = board();
    const key = queryKey(doc.queries.q1);
    const reading = { columns: ["v"], rows: [{ v: 1 }], at: "2026-11-29T08:00:00.000Z", rowCount: 1, truncated: false };
    let push: (u: LiveUpdate) => void = () => {};
    const transport: LiveTransport = {
      watch: async (r) => {
        if (!r.queries.length) return [];
        push({ key, status: "atrasado", paused: false, everySeconds: 10, origin: "cache", readingAt: reading.at, runningSince: new Date().toISOString() });
        return [{ key, status: "atrasado", paused: false, everySeconds: 10, origin: "cache", readingAt: reading.at, reading }];
      },
      refresh: async () => {},
      read: async () => null,
      listen: async (fn) => ((push = fn), () => {}),
    };
    const live = LiveClient.create(transport, async () => CONNECTIONS);
    live.setDoc(doc);
    await vi.advanceTimersByTimeAsync(200);
    const s = live.state("q1")!;
    expect(s.reading).toEqual(reading);
    expect(s.runningSince).toBeDefined();
  });

  it("runs a query that never ran when a reader asks for its rows, and waits for them", async () => {
    const f = fake();
    const refreshed: string[] = [];
    f.transport.refresh = async (key) => void refreshed.push(key);
    const live = LiveClient.create(f.transport, async () => CONNECTIONS);
    const doc = board();
    live.setDoc(doc);
    await vi.advanceTimersByTimeAsync(200);
    const key = queryKey(doc.queries.q1);
    const reading = { columns: ["v"], rows: [{ v: 1 }], at: "2026-11-29T08:00:00.000Z", rowCount: 1, truncated: false };
    const answers = Promise.all([live.readOrRun(doc.queries.q1), live.readOrRun(doc.queries.q2)]);
    await vi.advanceTimersByTimeAsync(10);
    expect(refreshed).toEqual([key]);
    f.push({ key, status: "cargando", paused: false, everySeconds: 10, origin: "none", runningSince: reading.at });
    f.push({ key, status: "vivo", paused: false, everySeconds: 10, origin: "live", reading, readingAt: reading.at });
    expect((await answers).map((s) => s?.reading)).toEqual([reading, reading]);
    await live.readOrRun(doc.queries.q1);
    expect(await live.readOrRun({ ...doc.queries.q1, statement: "select 2" })).toBeNull();
    expect(refreshed).toHaveLength(1);
  });

  it("does not run a paused query, and stops waiting for a first run after the limit", async () => {
    const f = fake();
    const refreshed: string[] = [];
    f.transport.refresh = async (key) => void refreshed.push(key);
    const live = LiveClient.create(f.transport, async () => CONNECTIONS);
    const doc = board();
    live.setDoc(doc);
    await vi.advanceTimersByTimeAsync(200);
    expect((await live.readOrRun({ ...doc.queries.q1, paused: true }))?.status).toBe("cargando");
    expect(refreshed).toEqual([]);
    const answer = live.readOrRun(doc.queries.q1, 5000);
    await vi.advanceTimersByTimeAsync(5000);
    expect((await answer)?.status).toBe("cargando");
    expect(refreshed).toHaveLength(1);
  });

  it("says how long a run takes once it passes 3 s, and how to raise a time limit", () => {
    const at = Date.parse("2026-11-29T10:00:00Z");
    const s: LiveUpdate = { key: "k", status: "cargando", paused: false, everySeconds: 10, origin: "none", runningSince: new Date(at).toISOString() };
    expect(runText(s, at + 2000)).toBeNull();
    expect(runText(s, at + 14_400)).toBe("Consultando… 14 s");
    expect(runText({ ...s, queued: true }, at)).toBe("En cola…");
    const timeout = { at: "", kind: "limit", stage: "timeout", message: "The statement did not finish within 20 seconds" };
    expect(failureMessage(timeout)).toBe("La consulta no terminó en 20 s. Sube el límite de tiempo en el nodo de consulta, hasta 120 s.");
    expect(failureMessage({ ...timeout, message: "The statement did not finish within 120 seconds" })).toMatch(/^La consulta no terminó en 120 s, el máximo/);
    expect(failureMessage({ at: "", kind: "upstream", message: "The database refused the statement" })).toBe("The database refused the statement");
  });

  it("shows a live query as late after two and a half intervals", () => {
    const at = new Date("2026-11-29T10:00:00Z").getTime();
    const s: LiveUpdate = { key: "k", status: "vivo", paused: false, everySeconds: 10, origin: "live", readingAt: new Date(at).toISOString() };
    expect(shownStatus(s, at + 20_000)).toBe("vivo");
    expect(shownStatus(s, at + 31_000)).toBe("atrasado");
    expect(shownStatus(undefined)).toBe("cargando");
  });

  it("runs a lookup with one parameter bound to the key, reuses it briefly and keeps the stored value", async () => {
    const f = fake();
    const asked: LookupRequest[] = [];
    f.transport.lookup = async (r) => (asked.push(r), { columns: ["modelo"], row: { modelo: "Furgón" }, at: "" });
    const live = LiveClient.create(f.transport, async () => CONNECTIONS);
    const doc = board();
    live.setDoc(doc);
    const signal = new AbortController().signal;
    expect((await live.lookup("q1", "a", "n_map", "C-201", signal)).row).toEqual({ modelo: "Furgón" });
    await live.lookup("q1", "a", "n_map", "C-201", signal);
    await live.lookup("q1", "a", "n_map", "C-202", signal);
    expect(asked.map((r) => r.key)).toEqual(["C-201", "C-202"]);
    expect(asked[0]).toMatchObject({ nodeId: "n_map", parameter: "a", query: { connectionId: "c", statement: "select v from t", parameters: doc.queries.q1.parameters } });
    expect(doc.queries.q1.parameters.find((p) => p.name === "a")?.value).toBe(1);
    await expect(live.lookup("q1", "otro", "n_map", "C-201", signal)).rejects.toThrow(/otro/);
    await expect(live.lookup("nada", "a", "n_map", "C-201", signal)).rejects.toThrow();
    vi.advanceTimersByTime(31_000);
    await live.lookup("q1", "a", "n_map", "C-201", signal);
    expect(asked).toHaveLength(3);
  });

  it("sends only the node and the key for a shared board", async () => {
    const f = fake();
    const asked: LookupRequest[] = [];
    f.transport.lookup = async (r) => (asked.push(r), { columns: [], row: null, at: "" });
    const live = LiveClient.create(f.transport, async () => [], { remote: true });
    live.setDoc(board());
    await live.lookup("q1", "a", "n_map", "C-201", new AbortController().signal);
    expect(asked[0].query).toBeUndefined();
    expect(asked[0]).toMatchObject({ nodeId: "n_map", key: "C-201" });
  });
});
