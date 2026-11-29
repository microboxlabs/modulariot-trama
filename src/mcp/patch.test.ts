import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { emptyBoard, noteNode, type BoardDoc } from "../board/document";
import { BoardStore } from "../board/store";
import { applyPlan, planPatch, revision, touchedNodes, type Plan } from "./patch";

function seq() {
  let i = 0;
  return (prefix: string) => `${prefix}_${++i}`;
}

function board(): BoardDoc {
  const doc = emptyBoard("Prueba");
  const a = { ...noteNode(0, 0, 1), id: "n_a" };
  const b = { ...noteNode(300, 0, 2), id: "n_b" };
  doc.nodes = { n_a: a, n_b: b };
  doc.edges = { e_ab: { id: "e_ab", from: "n_a", to: "n_b" } };
  return doc;
}

function plan(doc: BoardDoc, ops: unknown): Plan {
  const r = planPatch(doc, ops, seq());
  if ("problems" in r) throw new Error(JSON.stringify(r.problems));
  return r.plan;
}

const problems = (doc: BoardDoc, ops: unknown) => {
  const r = planPatch(doc, ops, seq());
  return "problems" in r ? r.problems.map((p) => [p.index, p.code]) : [];
};

describe("planPatch", () => {
  it("adds notes with refs and connects them in one patch", () => {
    const doc = board();
    const p = plan(doc, [
      { op: "add_node", ref: "x", x: 0, y: 300, text: "Uno" },
      { op: "add_node", ref: "y", x: 300, y: 300, w: 260, h: 90, text: "Dos" },
      { op: "add_edge", from: "x", to: "y" },
      { op: "add_edge", from: "n_a", to: "x" },
    ]);
    expect(p.created).toEqual({ x: "n_1", y: "n_2" });
    const next = produce(doc, (d) => applyPlan(d, p));
    expect(next.nodes.n_1).toMatchObject({ kind: "note", x: 0, y: 300, w: 220, h: 140, z: 3, spec: { text: "Uno" } });
    expect(next.nodes.n_2).toMatchObject({ w: 260, h: 90, z: 4 });
    expect(Object.values(next.edges).map((e) => [e.from, e.to])).toEqual([
      ["n_a", "n_b"],
      ["n_1", "n_2"],
      ["n_a", "n_1"],
    ]);
    expect(touchedNodes(p)).toEqual(["n_1", "n_2", "n_a"]);
  });

  it("updates only the given fields and removes nodes with their edges", () => {
    const doc = board();
    const next = produce(doc, (d) =>
      applyPlan(d, plan(doc, [{ op: "update_node", id: "n_a", x: 40.4, text: "Nuevo" }, { op: "remove_node", id: "n_b" }])),
    );
    expect(next.nodes.n_a).toMatchObject({ x: 40, y: -70, w: 220, spec: { text: "Nuevo" } });
    expect(next.nodes.n_b).toBeUndefined();
    expect(next.edges).toEqual({});
  });

  it("renames the board and removes edges", () => {
    const doc = board();
    const next = produce(doc, (d) =>
      applyPlan(d, plan(doc, [{ op: "set_title", title: "  Ventas  " }, { op: "remove_edge", id: "e_ab" }])),
    );
    expect(next.title).toBe("Ventas");
    expect(next.edges).toEqual({});
  });

  it("reports every invalid operation by index and applies nothing", () => {
    const doc = board();
    expect(
      problems(doc, [
        { op: "add_node", x: 0, y: 0, w: 40, text: "pequeña" },
        { op: "update_node", id: "n_zz", x: 1 },
        { op: "add_edge", from: "n_a", to: "n_a" },
        { op: "add_edge", from: "n_b", to: "n_a" },
        { op: "remove_edge", id: "e_none" },
        { op: "explode" },
        { op: "add_node", x: "1", y: 0, text: "x" },
        { op: "update_node", id: "n_a" },
        { op: "add_node", x: 0, y: 0, text: "x", color: "red" },
        { op: "set_title", title: "   " },
      ]),
    ).toEqual([
      [0, "too_small"],
      [1, "unknown_node"],
      [2, "self_edge"],
      [3, "duplicate_edge"],
      [4, "unknown_edge"],
      [5, "invalid_op"],
      [6, "invalid_number"],
      [7, "nothing_to_update"],
      [8, "unknown_field"],
      [9, "invalid_title"],
    ]);
  });

  it("checks each operation against the board as earlier ones left it", () => {
    const doc = board();
    expect(problems(doc, [{ op: "remove_node", id: "n_b" }, { op: "add_edge", from: "n_a", to: "n_b" }])).toEqual([
      [1, "unknown_node"],
    ]);
    expect(problems(doc, [{ op: "remove_node", id: "n_b" }, { op: "remove_edge", id: "e_ab" }])).toEqual([
      [1, "unknown_edge"],
    ]);
    expect(problems(doc, [{ op: "add_node", ref: "n_a", x: 0, y: 0, text: "" }])).toEqual([[0, "duplicate_ref"]]);
    expect(problems(doc, [])).toEqual([[-1, "empty_patch"]]);
    expect(problems(doc, "nope")).toEqual([[-1, "empty_patch"]]);
  });
});

describe("revision", () => {
  it("changes with content and ignores key order and save time", () => {
    const doc = board();
    const r = revision(doc);
    expect(revision({ ...doc, updatedAt: "2030-01-01T00:00:00Z" })).toBe(r);
    const reordered = { ...doc, nodes: { n_b: doc.nodes.n_b, n_a: doc.nodes.n_a } };
    expect(revision(reordered)).toBe(r);
    expect(revision(produce(doc, (d) => void (d.nodes.n_a.x = 1)))).not.toBe(r);
    expect(revision(produce(doc, (d) => void (d.title = "Otro")))).not.toBe(r);
  });
});

describe("agent steps in the store", () => {
  it("is one undo entry that carries its origin", () => {
    const doc = board();
    const store = new BoardStore(doc);
    const p = plan(doc, [
      { op: "add_node", ref: "x", x: 0, y: 300, text: "Uno" },
      { op: "add_edge", from: "n_a", to: "x" },
    ]);
    store.edit((d) => applyPlan(d, p), { agent: "Claude Code", summary: "Añadí una nota" });
    expect(store.peekUndo()).toEqual({ agent: "Claude Code", summary: "Añadí una nota" });
    expect(store.undo()).toBe(true);
    expect(revision(store.get())).toBe(revision(doc));
    expect(store.peekRedo()?.agent).toBe("Claude Code");
    expect(store.canUndo).toBe(false);
  });
});

describe("queries and live nodes in a patch", () => {
  const catalog = new Map([["c1/temp", [{ name: "sala", type: "string", required: true }, { name: "org", type: "string", const: "x" }]]]);
  const run = (doc: BoardDoc, ops: unknown) => planPatch(doc, ops, seq(), catalog);

  it("adds a query and two live nodes sharing it, by ref", () => {
    const doc = emptyBoard();
    const r = run(doc, [
      { op: "add_query", ref: "q", connectionId: "c1", operationId: "temp", parameters: { sala: "A" }, everySeconds: 15 },
      { op: "add_node", ref: "a", kind: "live", x: 0, y: 0, queryId: "q", view: { kind: "timeseries", spec: { time: "ts", value: "v" } } },
      { op: "add_node", kind: "live", x: 500, y: 0, queryId: "q", view: { kind: "indicator", spec: { value: "v" } } },
    ]);
    if ("problems" in r) throw new Error(JSON.stringify(r.problems));
    const next = produce(doc, (d) => applyPlan(d, r.plan));
    expect(next.queries.q_1).toEqual({ connectionId: "c1", operationId: "temp", parameters: { sala: "A" }, refresh: { everySeconds: 15 } });
    expect(next.nodes.n_2).toMatchObject({ kind: "live", w: 420, h: 240, queryId: "q_1", view: { kind: "timeseries", spec: { series: null } } });
    expect(next.nodes.n_3).toMatchObject({ w: 260, h: 180, queryId: "q_1" });
  });

  it("refuses unknown operations, parameters, intervals, specs and fields", () => {
    const doc = emptyBoard();
    const codes = (ops: unknown) => {
      const r = run(doc, ops);
      return "problems" in r ? r.problems.map((p) => p.code) : [];
    };
    expect(codes([{ op: "add_query", connectionId: "c1", operationId: "nope" }])).toEqual(["unknown_operation"]);
    expect(codes([{ op: "add_query", connectionId: "c1", operationId: "temp", parameters: {} }])).toEqual(["missing_parameter"]);
    expect(codes([{ op: "add_query", connectionId: "c1", operationId: "temp", parameters: { sala: 1, org: "y", x: 1 } }])).toEqual([
      "invalid_parameter", "const_parameter", "unknown_parameter", "missing_parameter",
    ]);
    expect(codes([{ op: "add_query", connectionId: "c1", operationId: "temp", parameters: { sala: "A" }, everySeconds: 5 }])).toEqual(["invalid_interval"]);
    expect(codes([{ op: "add_query", connectionId: "c1", operationId: "temp", parameters: { sala: "A" }, url: "x" }])).toEqual(["unknown_field"]);
    expect(codes([
      { op: "add_query", ref: "q", connectionId: "c1", operationId: "temp", parameters: { sala: "A" } },
      { op: "add_node", kind: "live", x: 0, y: 0, queryId: "q", view: { kind: "timeseries", spec: { value: "v", color: "red" } } },
      { op: "add_node", kind: "live", x: 0, y: 0, queryId: "zz", view: { kind: "pie", spec: {} } },
    ])).toEqual(["invalid_spec", "unknown_query", "invalid_kind"]);
  });

  it("changes a view kind keeping shared fields, and drops a query its last node released", () => {
    const doc = emptyBoard();
    doc.queries.q1 = { connectionId: "c1", operationId: "temp", parameters: { sala: "A" }, refresh: { everySeconds: 30 } };
    doc.nodes.n1 = { id: "n1", kind: "live", x: 0, y: 0, w: 420, h: 240, z: 1, spec: {}, queryId: "q1", view: { kind: "timeseries", spec: { time: "ts", value: "v", series: null, label: "T", unit: "°C" } } };
    const r = run(doc, [{ op: "update_node", id: "n1", view: { kind: "indicator" } }, { op: "update_query", id: "q1", everySeconds: 60 }]);
    if ("problems" in r) throw new Error(JSON.stringify(r.problems));
    const next = produce(doc, (d) => applyPlan(d, r.plan));
    expect(next.nodes.n1.view).toEqual({ kind: "indicator", spec: { value: "v", time: "ts", label: "T", unit: "°C", sparkline: true, decimals: null } });
    expect(next.queries.q1.refresh.everySeconds).toBe(60);
    expect(touchedNodes(r.plan, next)).toEqual(["n1"]);
    expect(problems(next, [{ op: "remove_query", id: "q1" }])).toEqual([[0, "query_in_use"]]);
    const removal = run(next, [{ op: "remove_node", id: "n1" }]);
    if ("problems" in removal) throw new Error(JSON.stringify(removal.problems));
    expect(produce(next, (d) => applyPlan(d, removal.plan)).queries).toEqual({});
  });

  it("counts queries in the revision", () => {
    const doc = emptyBoard();
    const before = revision(doc);
    doc.queries.q = { connectionId: "c", operationId: "o", parameters: {}, refresh: { everySeconds: 10 } };
    expect(revision(doc)).not.toBe(before);
  });
});
