import { describe, expect, it } from "vitest";
import { dropUnusedQueries, emptyBoard, noteNode, parseBoard, queryKey, summarize } from "./document";
import { BoardStore } from "./store";
import { connectionUse, isDefined, keepOneSource, remapConnection, resolveLegacy, setExpanded, sourceOf, viewsOf } from "./query";

describe("BoardStore", () => {
  it("holds edits and undo while a deletion is pending, then resumes after failure", async () => {
    const store = new BoardStore(emptyBoard());
    const initial = store.get();
    const resume = store.pauseEdits();
    await Promise.resolve();
    expect(store.edit((doc) => { doc.title = "Pending"; })).toEqual([]);
    expect(store.undo()).toBe(false);
    expect(store.redo()).toBe(false);
    expect(store.get()).toBe(initial);
    resume();
    store.edit((doc) => { doc.title = "Resumed"; });
    expect(store.get().title).toBe("Resumed");
  });

  it("undoes and redoes an added node", () => {
    const store = new BoardStore(emptyBoard());
    const node = noteNode(0, 0, 1);
    store.edit((d) => {
      d.nodes[node.id] = node;
    });
    expect(Object.keys(store.get().nodes)).toEqual([node.id]);

    expect(store.undo()).toBe(true);
    expect(store.get().nodes).toEqual({});

    expect(store.redo()).toBe(true);
    expect(store.get().nodes[node.id]).toEqual(node);
  });

  it("restores the previous position when a move is undone", () => {
    const store = new BoardStore(emptyBoard());
    const node = noteNode(100, 100, 1);
    store.edit((d) => {
      d.nodes[node.id] = node;
    });
    store.edit((d) => {
      d.nodes[node.id].x = 500;
      d.nodes[node.id].y = 600;
    });
    store.undo();
    expect(store.get().nodes[node.id]).toMatchObject({ x: node.x, y: node.y });
  });

  it("drops the redo history after a new edit", () => {
    const store = new BoardStore(emptyBoard());
    store.edit((d) => {
      d.title = "A";
    });
    store.undo();
    store.edit((d) => {
      d.title = "B";
    });
    expect(store.canRedo).toBe(false);
    expect(store.get().title).toBe("B");
  });

  it("records nothing and notifies nobody for an edit that changes nothing", () => {
    const store = new BoardStore(emptyBoard("X"));
    let calls = 0;
    store.subscribe(() => calls++);
    store.edit((d) => {
      d.title = "X";
    });
    expect(calls).toBe(0);
    expect(store.canUndo).toBe(false);
  });
});

describe("board file", () => {
  it("round-trips through JSON", () => {
    const doc = emptyBoard("Señal");
    const node = noteNode(10, 20, 1);
    doc.nodes[node.id] = node;
    const back = parseBoard(JSON.stringify(doc));
    expect(back).toEqual(doc);
    expect(summarize(back)).toMatchObject({ title: "Señal", nodeCount: 1 });
  });

  it("rejects a file of another format", () => {
    expect(() => parseBoard(JSON.stringify({ version: 2, widgets: [] }))).toThrow();
  });
});

describe("board versions", () => {
  const v3 = (nodes: Record<string, unknown>) =>
    JSON.stringify({ format: "miot-board", version: 3, id: "b_old", title: "Vieja", nodes, edges: {}, frames: {}, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" });
  const v4 = {
    format: "miot-board", version: 4, id: "b_v4", title: "Planta", frames: {}, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
    queries: { q1: { connectionId: "c1", operationId: "temp", parameters: { sala: "A" }, refresh: { everySeconds: 15 } } },
    nodes: {
      n_a: { id: "n_a", kind: "live", x: 400, y: 0, w: 420, h: 240, z: 1, spec: {}, queryId: "q1", view: { kind: "timeseries", spec: { time: "ts", value: "v" } } },
      n_b: { id: "n_b", kind: "live", x: 400, y: 300, w: 260, h: 180, z: 2, spec: {}, queryId: "q1", view: { kind: "indicator", spec: { value: "v" } } },
    },
    edges: {},
  };

  it("opens a v3 board as v5 with no queries", () => {
    const note = noteNode(0, 0, 1);
    const doc = parseBoard(v3({ [note.id]: note }));
    expect(doc.version).toBe(5);
    expect(doc.queries).toEqual({});
    expect(doc.nodes[note.id]).toEqual(note);
  });

  it("turns a v3 binding into a query in a node next to the note", () => {
    const note = { ...noteNode(0, 0, 1), binding: { connection: "c1", operation: "o1", params: { desde: "2026-01-01", n: 3, bad: { x: 1 } } } };
    const doc = parseBoard(v3({ [note.id]: note }));
    expect(doc.nodes[note.id]).not.toHaveProperty("binding");
    const [q] = Object.values(doc.queries);
    expect(q).toMatchObject({ connectionId: "c1", legacy: { operationId: "o1" }, parameters: [{ name: "desde", type: "string", value: "2026-01-01" }, { name: "n", type: "number", value: 3 }] });
    expect(Object.values(doc.nodes).filter((n) => n.kind === "query")).toHaveLength(1);
  });

  it("puts each v4 query in a folded query node with an edge to every node that showed it", () => {
    const doc = parseBoard(JSON.stringify(v4));
    expect(doc.version).toBe(5);
    const holder = doc.nodes.n_q1;
    expect(holder).toMatchObject({ kind: "query", queryId: "q1", w: 280, h: 56, spec: { expanded: false } });
    expect(holder.x + holder.w).toBeLessThan(400);
    expect(doc.nodes.n_a).not.toHaveProperty("queryId");
    expect(Object.values(doc.edges).map((e) => [e.from, e.to])).toEqual([["n_q1", "n_a"], ["n_q1", "n_b"]]);
    expect(doc.queries.q1).toEqual({ connectionId: "c1", kind: "SQL", statement: "", parameters: [{ name: "sala", type: "string", value: "A" }], refresh: { everySeconds: 15 }, legacy: { operationId: "temp" } });
  });

  it("copies the stored operation into a migrated query on open", async () => {
    const doc = parseBoard(JSON.stringify(v4));
    const catalog = {
      connections: async () => [{ id: "c1", kind: "SQL" as const }],
      operations: async () => [{ id: "temp", kind: "SQL" as const, name: "Temperatura", statement: "select ts, v from t where sala = $1", parameters: [{ name: "sala", type: "string" as const, required: true }, { name: "org", type: "string" as const, const: "x" }] }],
    };
    const resolved = await resolveLegacy(doc, catalog);
    expect(resolved.queries.q1).toEqual({
      connectionId: "c1", kind: "SQL", statement: "select ts, v from t where sala = $1", title: "Temperatura", refresh: { everySeconds: 15 },
      parameters: [{ name: "sala", type: "string", required: true, value: "A" }, { name: "org", type: "string", required: true, value: "x" }],
    });
    expect(await resolveLegacy(resolved, catalog)).toBe(resolved);
  });

  it("leaves a migrated query undefined when its operation or connection is gone, and retries when the list fails", async () => {
    const doc = parseBoard(JSON.stringify(v4));
    const gone = await resolveLegacy(doc, { connections: async () => [{ id: "c1", kind: "HTTP_GET" }], operations: async () => [] });
    expect(gone.queries.q1).toMatchObject({ kind: "HTTP_GET", path: "" });
    expect(gone.queries.q1).not.toHaveProperty("legacy");
    expect(isDefined(gone.queries.q1)).toBe(false);
    const missing = await resolveLegacy(doc, { connections: async () => [], operations: async () => [] });
    expect(missing.queries.q1).not.toHaveProperty("legacy");
    const failing = await resolveLegacy(doc, { connections: async () => [{ id: "c1" }], operations: async () => Promise.reject(new Error("busy")) });
    expect(failing.queries.q1.legacy).toEqual({ operationId: "temp" });
  });

  it("round-trips a v5 board", () => {
    const doc = emptyBoard();
    doc.queries.q1 = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 10 }, paused: true };
    doc.nodes.n_q = { id: "n_q", kind: "query", x: 0, y: 0, w: 480, h: 460, z: 1, spec: { expanded: true }, queryId: "q1" };
    expect(parseBoard(JSON.stringify(doc))).toEqual(doc);
  });

  it("rejects a future version", () => {
    expect(() => parseBoard(JSON.stringify({ ...emptyBoard(), version: 6 }))).toThrow();
  });
});

describe("query nodes and undo", () => {
  it("undoes deleting a query node, which dropped its query and left its view without a source", () => {
    const store = new BoardStore(emptyBoard());
    store.edit((d) => {
      d.queries.q1 = { connectionId: "c", kind: "SQL", statement: "select 1 as v", parameters: [], refresh: { everySeconds: 30 } };
      d.nodes.n_q = { id: "n_q", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: { expanded: false }, queryId: "q1" };
      d.nodes.n_v = { id: "n_v", kind: "live", x: 400, y: 0, w: 260, h: 180, z: 2, spec: {}, view: { kind: "indicator", spec: { value: "v" } } };
      d.edges.e1 = { id: "e1", from: "n_q", to: "n_v" };
    });
    expect(sourceOf(store.get(), "n_v")?.id).toBe("n_q");
    store.edit((d) => {
      delete d.nodes.n_q;
      delete d.edges.e1;
      dropUnusedQueries(d);
    });
    expect(store.get().queries).toEqual({});
    expect(sourceOf(store.get(), "n_v")).toBeUndefined();
    store.undo();
    expect(store.get().queries.q1).toBeDefined();
    expect(sourceOf(store.get(), "n_v")?.id).toBe("n_q");
  });

  it("folds and opens a query node keeping its open size, and pauses in the document", () => {
    const store = new BoardStore(emptyBoard());
    store.edit((d) => {
      d.queries.q1 = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 } };
      d.nodes.n_q = { id: "n_q", kind: "query", x: 0, y: 0, w: 520, h: 500, z: 1, spec: { expanded: true }, queryId: "q1" };
    });
    store.edit((d) => setExpanded(d.nodes.n_q, false));
    expect(store.get().nodes.n_q).toMatchObject({ w: 280, h: 56, spec: { expanded: false } });
    store.edit((d) => setExpanded(d.nodes.n_q, true));
    expect(store.get().nodes.n_q).toMatchObject({ w: 520, h: 500 });
    store.edit((d) => void (d.queries.q1.paused = true));
    expect(parseBoard(JSON.stringify(store.get())).queries.q1.paused).toBe(true);
    store.undo();
    store.undo();
    expect(store.get().nodes.n_q.w).toBe(280);
  });
});

describe("query bindings and connections", () => {
  const board = () => {
    const doc = emptyBoard();
    const q = (id: string, connectionId: string) => ({ connectionId, kind: "SQL" as const, statement: `select ${id}`, parameters: [], refresh: { everySeconds: 30 } });
    doc.queries = { q1: q("1", "dev"), q2: q("2", "dev"), q3: q("3", "otra") };
    for (const [i, id] of ["q1", "q2", "q3"].entries()) doc.nodes[`n_${id}`] = { id: `n_${id}`, kind: "query", x: 0, y: i * 100, w: 280, h: 56, z: i, spec: {}, queryId: id };
    doc.nodes.n_v = { id: "n_v", kind: "live", x: 400, y: 0, w: 260, h: 180, z: 9, spec: {}, view: { kind: "indicator", spec: { value: "v" } } };
    doc.edges.e1 = { id: "e1", from: "n_q1", to: "n_v" };
    return doc;
  };

  it("keeps one source per view: a new edge from another query node replaces the old one", () => {
    const store = new BoardStore(board());
    store.edit((d) => {
      d.edges.e2 = { id: "e2", from: "n_v", to: "n_q2" };
      keepOneSource(d, "e2");
    });
    expect(Object.keys(store.get().edges)).toEqual(["e2"]);
    expect(sourceOf(store.get(), "n_v")?.queryId).toBe("q2");
    expect(viewsOf(store.get(), "n_q2").map((v) => v.id)).toEqual(["n_v"]);
  });

  it("moves every query on one connection to another in one step", () => {
    const store = new BoardStore(board());
    const keys = Object.values(store.get().queries).map((q) => q.statement);
    let n = 0;
    store.edit((d) => {
      n = remapConnection(d, "dev", "prod");
    });
    expect(n).toBe(2);
    expect(Object.values(store.get().queries).map((q) => q.connectionId)).toEqual(["prod", "prod", "otra"]);
    expect(Object.values(store.get().queries).map((q) => q.statement)).toEqual(keys);
    store.undo();
    expect(connectionUse(store.get())).toEqual(new Map([["dev", 2], ["otra", 1]]));
  });

  it("keys a query by connection, text and parameters, not by title, interval or pause", () => {
    const q = board().queries.q1;
    expect(queryKey({ ...q, title: "x", paused: true, refresh: { everySeconds: 99 } })).toBe(queryKey(q));
    expect(queryKey({ ...q, connectionId: "prod" })).not.toBe(queryKey(q));
    const two = { ...q, parameters: [{ name: "a", type: "number" as const, value: 1 }, { name: "b", type: "number" as const, value: 2 }] };
    expect(queryKey(two)).not.toBe(queryKey(q));
    expect(queryKey({ ...two, parameters: [...two.parameters].reverse() })).not.toBe(queryKey(two));
  });
});
