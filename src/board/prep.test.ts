import { describe, expect, it } from "vitest";
import { instantiate, copySelection } from "./clipboard";
import { emptyBoard, type BoardDoc } from "./document";
import { isPrepNode, parsePrepSpec, PREP_SIZE, prepNode, prepSpecOf, SHEET, uniqueName } from "./prep";
import { edgeFlow, isExpanded, keepOneSource, outputsOf, setExpanded, sourceOf } from "./query";

const source = { name: "viajes_tms", title: "Viajes del TMS", origin: { type: "file" as const } };
const step = { name: "viajes_limpios", title: "Limpiar fechas", technique: "clean" as const, says: "Deja una fecha por viaje.", language: "sql" as const, code: "select * from viajes_tms" };

function chain(): BoardDoc {
  const doc = emptyBoard("Retornos");
  doc.queries.q = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 } };
  doc.nodes.nq = { id: "nq", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {}, queryId: "q" };
  doc.nodes.s = { ...prepNode("source", { ...source, origin: { type: "query" } }, 0, 0, 2), id: "s" };
  doc.nodes.f = { ...prepNode("source", { ...source, name: "plan" }, 0, 200, 3), id: "f" };
  doc.nodes.p = { ...prepNode("step", step, 400, 0, 4), id: "p" };
  doc.nodes.t = { ...prepNode("table", { name: "viajes", description: "Un viaje por fila." }, 800, 0, 5), id: "t" };
  doc.edges = {
    qs: { id: "qs", from: "nq", to: "s" },
    sp: { id: "sp", from: "s", to: "p" },
    fp: { id: "fp", from: "f", to: "p" },
    pt: { id: "pt", from: "p", to: "t" },
  };
  return doc;
}

describe("prep nodes", () => {
  it("are folded nodes of their kind's size with a spec that parses", () => {
    const n = prepNode("step", step, 10.4, 20.6, 3);
    expect(n).toMatchObject({ kind: "step", x: 10, y: 21, w: 320, h: 132, spec: { ...step, expanded: false } });
    expect(isPrepNode(n)).toBe(true);
    expect(prepSpecOf(n)).toEqual(step);
    expect(PREP_SIZE.source).toEqual({ w: 300, h: 104 });
    expect(PREP_SIZE.table).toEqual({ w: 300, h: 150 });
  });

  it("open as a sheet and fold back to their fixed size, as a query node does", () => {
    const n = prepNode("table", { name: "viajes", description: "" }, 0, 0, 1);
    setExpanded(n, true);
    expect([isExpanded(n), n.w, n.h]).toEqual([true, SHEET.w, SHEET.h]);
    n.w = 900;
    setExpanded(n, false);
    expect([isExpanded(n), n.w, n.h]).toEqual([false, 300, 150]);
    setExpanded(n, true);
    expect(n.w).toBe(900);
    expect(prepSpecOf(n)).toEqual({ name: "viajes", description: "" });
  });

  it("refuses specs of another shape", () => {
    expect("problem" in parsePrepSpec("source", { ...source, name: "Viajes" })).toBe(true);
    expect("problem" in parsePrepSpec("source", { ...source, origin: { type: "query", queryId: "q" } })).toBe(true);
    expect("problem" in parsePrepSpec("source", { ...source, example: { rows: [[1]] } })).toBe(true);
    const typed = { ...source, expects: { columns: [{ name: "id", type: "text" }] } };
    expect("spec" in parsePrepSpec("source", { ...typed, example: { rows: [["a"], ["b"]] } })).toBe(true);
    expect("problem" in parsePrepSpec("source", { ...typed, example: { rows: [["a", 1]] } })).toBe(true);
    expect("problem" in parsePrepSpec("source", { ...typed, example: { rows: Array.from({ length: 51 }, () => ["a"]) } })).toBe(true);
    expect("problem" in parsePrepSpec("step", { ...step, says: "x".repeat(201) })).toBe(true);
    expect("problem" in parsePrepSpec("step", { ...step, checks: [{ type: "condition", sql: "x > 0" }] })).toBe(true);
    expect("problem" in parsePrepSpec("table", { name: "t" })).toBe(true);
  });

  it("make unique names that still fit the name rule", () => {
    expect(uniqueName("viajes", new Set())).toBe("viajes");
    expect(uniqueName("viajes", new Set(["viajes", "viajes_2"]))).toBe("viajes_3");
    expect(uniqueName("a".repeat(63), new Set(["a".repeat(63)]))).toBe(`${"a".repeat(61)}_2`);
  });
});

describe("prep feed rules", () => {
  it("carry rows from a query node to a source and along sources and steps", () => {
    const doc = chain();
    for (const id of ["qs", "sp", "fp", "pt"]) expect(edgeFlow(doc, id), id).not.toBeNull();
    expect(outputsOf(doc, "nq").map((n) => n.id)).toEqual(["s"]);
    expect(outputsOf(doc, "f").map((n) => n.id)).toEqual(["p"]);
    expect(sourceOf(doc, "s")?.id).toBe("nq");
  });

  it("carry nothing against the edge's direction or out of a table", () => {
    const doc = chain();
    doc.edges = { ps: { id: "ps", from: "p", to: "s" }, tp: { id: "tp", from: "t", to: "p" }, sq: { id: "sq", from: "s", to: "nq" }, qp: { id: "qp", from: "nq", to: "p" } };
    for (const id of Object.keys(doc.edges)) expect(edgeFlow(doc, id), id).toBeNull();
  });

  it("keep every input of a step and the newest query of a source", () => {
    const doc = chain();
    doc.queries.q2 = { ...doc.queries.q };
    doc.nodes.nq2 = { ...doc.nodes.nq, id: "nq2", queryId: "q2" };
    doc.edges.q2s = { id: "q2s", from: "nq2", to: "s" };
    keepOneSource(doc, "q2s");
    expect(doc.edges.qs).toBeUndefined();
    keepOneSource(doc, "fp");
    expect(Object.keys(doc.edges)).toEqual(["sp", "fp", "pt", "q2s"]);
  });
});

describe("prep nodes on the clipboard", () => {
  it("paste under names no prep node of the board has", () => {
    const doc = chain();
    const pasted = instantiate(copySelection(doc, ["f", "p"]), 24, 24, 9, doc);
    expect(pasted.nodes.map((n) => n.spec.name)).toEqual(["plan_2", "viajes_limpios_2"]);
    expect(pasted.edges).toHaveLength(1);
    const elsewhere = instantiate(copySelection(doc, ["f"]), 0, 0, 0, emptyBoard());
    expect(elsewhere.nodes[0].spec.name).toBe("plan");
  });
});
