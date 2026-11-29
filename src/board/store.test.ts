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
