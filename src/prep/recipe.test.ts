import { describe, expect, it } from "vitest";
import { emptyBoard, type BoardDoc } from "../board/document";
import { prepNode, type PrepKind } from "../board/prep";
import { deriveRecipe } from "./recipe";

const specs: Record<PrepKind, (name: string) => Record<string, unknown>> = {
  source: (name) => ({ name, title: name, origin: { type: "file" } }),
  step: (name) => ({ name, title: name, technique: "clean", says: "Limpia.", language: "sql", code: "select 1" }),
  table: (name) => ({ name, description: "Una fila por viaje." }),
};

/** A board with `nodes` as [id, kind, name] and `edges` as [from, to]. */
function board(nodes: [string, PrepKind, string][], edges: [string, string][]): BoardDoc {
  const doc = emptyBoard("Retornos");
  doc.id = "b_1";
  nodes.forEach(([id, kind, name], i) => (doc.nodes[id] = { ...prepNode(kind, specs[kind](name) as never, i * 400, 0, i), id }));
  edges.forEach(([from, to], i) => (doc.edges[`e${i}`] = { id: `e${i}`, from, to }));
  return doc;
}

const codes = (doc: BoardDoc, published: { name: string; board: string }[] = []) => deriveRecipe(doc, published).problems.map((p) => [p.node, p.code]);

const happy = () =>
  board(
    [["t", "table", "viajes"], ["p", "step", "viajes_limpios"], ["s", "source", "viajes_tms"], ["r", "source", "recepciones"]],
    [["s", "p"], ["r", "p"], ["p", "t"]],
  );

describe("deriveRecipe", () => {
  it("lists prep nodes after their inputs with their specs, leaving out board fields", () => {
    const { recipe, problems } = deriveRecipe(happy());
    expect(problems).toEqual([]);
    expect(recipe).toMatchObject({ version: 1, board: "b_1", queries: {} });
    expect(recipe.nodes.map((n) => [n.id, n.kind, n.name, n.inputs])).toEqual([
      ["s", "source", "viajes_tms", []],
      ["r", "source", "recepciones", []],
      ["p", "step", "viajes_limpios", ["s", "r"]],
      ["t", "table", "viajes", ["p"]],
    ]);
    expect(recipe.nodes[3].spec).toEqual(specs.table("viajes"));
  });

  it("takes the query of a query source from its query node", () => {
    const doc = board([["s", "source", "recepciones"]], []);
    doc.nodes.s.spec.origin = { type: "query" };
    expect(codes(doc)).toEqual([["s", "source_needs_query"]]);
    doc.queries.q1 = { connectionId: "erp", kind: "SQL", statement: "select * from recepciones where d > $1", parameters: [{ name: "d", type: "string", value: "2026-01-01" }], refresh: { everySeconds: 60 } };
    doc.nodes.nq = { id: "nq", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 9, spec: {}, queryId: "q1" };
    doc.edges.e = { id: "e", from: "nq", to: "s" };
    const { recipe, problems } = deriveRecipe(doc);
    expect(problems).toEqual([]);
    expect(recipe.nodes[0].spec).toMatchObject({ origin: { type: "query", queryId: "q1" } });
    expect(recipe.queries).toEqual({ q1: { connectionId: "erp", text: "select * from recepciones where d > $1", parameters: [{ name: "d", type: "string", value: "2026-01-01" }] } });
    expect(doc.nodes.s.spec.origin).toEqual({ type: "query" });
  });

  it("reports bad and duplicate names", () => {
    expect(codes(board([["a", "source", "Viajes"], ["b", "source", "1x"]], []))).toEqual([["a", "bad_name"], ["b", "bad_name"]]);
    expect(codes(board([["a", "source", "viajes"], ["b", "table", "viajes"]], [["a", "b"]]))).toEqual([["a", "duplicate_name"], ["b", "duplicate_name"]]);
  });

  it("reports specs that do not parse", () => {
    const doc = happy();
    doc.nodes.p.spec.technique = "magic";
    expect(codes(doc)).toEqual([["p", "invalid_spec"]]);
  });

  it("reports cycles", () => {
    const doc = board([["s", "source", "a"], ["p", "step", "b"], ["q", "step", "c"]], [["s", "p"], ["p", "q"], ["q", "p"]]);
    expect(codes(doc)).toEqual([["p", "cycle"], ["q", "cycle"]]);
    expect(deriveRecipe(doc).recipe.nodes.map((n) => n.id)).toEqual(["s", "p", "q"]);
  });

  it("reports a source with an input, and a file source with a query node", () => {
    expect(codes(board([["s", "source", "a"], ["r", "source", "b"]], [["s", "r"]]))).toEqual([["r", "source_has_input"]]);
    const doc = board([["s", "source", "a"]], []);
    doc.queries.q1 = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 } };
    doc.nodes.nq = { id: "nq", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 9, spec: {}, queryId: "q1" };
    doc.edges.e = { id: "e", from: "nq", to: "s" };
    expect(codes(doc)).toEqual([["s", "source_has_input"]]);
  });

  it("reports a step without inputs and a main that is not an input", () => {
    expect(codes(board([["p", "step", "a"]], []))).toEqual([["p", "step_needs_input"]]);
    const doc = happy();
    doc.nodes.p.spec.main = "recepciones";
    expect(codes(doc)).toEqual([]);
    doc.nodes.p.spec.main = "otra";
    expect(codes(doc)).toEqual([["p", "unknown_main"]]);
  });

  it("reports a table without exactly one source or step input, or with an output", () => {
    expect(codes(board([["t", "table", "a"]], []))).toEqual([["t", "table_one_input"]]);
    expect(codes(board([["s", "source", "a"], ["r", "source", "b"], ["t", "table", "c"]], [["s", "t"], ["r", "t"]]))).toEqual([["t", "table_one_input"]]);
    expect(codes(board([["s", "source", "a"], ["t", "table", "b"], ["u", "table", "c"]], [["s", "t"], ["t", "u"]]))).toEqual([
      ["t", "table_has_output"],
      ["u", "table_one_input"],
    ]);
  });

  it("reports a table name another board publishes", () => {
    expect(codes(happy(), [{ name: "viajes", board: "b_1" }])).toEqual([]);
    expect(codes(happy(), [{ name: "viajes", board: "b_2" }])).toEqual([["t", "table_name_taken"]]);
  });

  it("ignores notes, views and edges between them", () => {
    const doc = happy();
    doc.nodes.n = { id: "n", kind: "note", x: 0, y: 0, w: 220, h: 140, z: 9, spec: { text: "" } };
    doc.edges.x = { id: "x", from: "n", to: "t" };
    expect(deriveRecipe(doc).recipe.nodes.find((n) => n.id === "t")!.inputs).toEqual(["p"]);
    expect(deriveRecipe(emptyBoard()).recipe.nodes).toEqual([]);
  });
});
