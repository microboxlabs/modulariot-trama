import { describe, expect, it } from "vitest";
import { emptyBoard, noteNode, parseBoard, summarize } from "./document";
import { BoardStore } from "./store";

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

  it("opens a v3 board as v4 with no queries", () => {
    const note = noteNode(0, 0, 1);
    const doc = parseBoard(v3({ [note.id]: note }));
    expect(doc.version).toBe(4);
    expect(doc.queries).toEqual({});
    expect(doc.nodes[note.id]).toEqual(note);
  });

  it("turns a v3 binding into a query and drops it from the node", () => {
    const note = { ...noteNode(0, 0, 1), binding: { connection: "c1", operation: "o1", params: { desde: "2026-01-01", n: 3, bad: { x: 1 } } } };
    const doc = parseBoard(v3({ [note.id]: note }));
    expect(doc.nodes[note.id]).not.toHaveProperty("binding");
    expect(Object.values(doc.queries)).toEqual([
      { connectionId: "c1", operationId: "o1", parameters: { desde: "2026-01-01", n: 3 }, refresh: { everySeconds: 30 } },
    ]);
  });

  it("round-trips a v4 board with a shared query", () => {
    const doc = emptyBoard();
    doc.queries.q1 = { connectionId: "c", operationId: "o", parameters: {}, refresh: { everySeconds: 10 } };
    for (const id of ["n_a", "n_b"]) {
      doc.nodes[id] = { id, kind: "live", x: 0, y: 0, w: 360, h: 220, z: 1, spec: {}, queryId: "q1", view: { kind: "indicator", spec: { value: "v" } } };
    }
    expect(parseBoard(JSON.stringify(doc))).toEqual(doc);
  });

  it("rejects a future version", () => {
    expect(() => parseBoard(JSON.stringify({ ...emptyBoard(), version: 5 }))).toThrow();
  });
});

describe("live nodes and undo", () => {
  it("undoes a deletion that also dropped the node's query, and a view change", async () => {
    const { dropUnusedQueries } = await import("./document");
    const store = new BoardStore(emptyBoard());
    const view = { kind: "indicator", spec: { value: "v" } };
    store.edit((d) => {
      d.queries.q1 = { connectionId: "c", operationId: "o", parameters: {}, refresh: { everySeconds: 30 } };
      d.nodes.n1 = { id: "n1", kind: "live", x: 0, y: 0, w: 260, h: 180, z: 1, spec: {}, queryId: "q1", view };
    });
    store.edit((d) => {
      d.nodes.n1.view = { kind: "timeseries", spec: { time: "t", value: "v" } };
    });
    store.edit((d) => {
      delete d.nodes.n1;
      dropUnusedQueries(d);
    });
    expect(store.get().queries).toEqual({});
    store.undo();
    expect(store.get().queries.q1).toBeDefined();
    expect(store.get().nodes.n1.view?.kind).toBe("timeseries");
    store.undo();
    expect(store.get().nodes.n1.view).toEqual(view);
    store.edit((d) => {
      d.queries.q1.refresh.everySeconds = 60;
    });
    store.undo();
    expect(store.get().queries.q1.refresh.everySeconds).toBe(30);
  });
});
