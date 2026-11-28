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
