import { produce } from "immer";
import { describe, expect, it } from "vitest";
import { emptyBoard, noteNode, type BoardDoc } from "../board/document";
import { KINDS } from "../board/kinds";
import reference from "../../src-tauri/src/mcp/reference.md?raw";
import rust from "../../src-tauri/src/mcp/tools.rs?raw";
import { BoardStore } from "../board/store";
import { sourceOf, viewsOf } from "../board/query";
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

describe("filter nodes", () => {
  function fed(): BoardDoc {
    const doc = emptyBoard("Flota");
    doc.queries.q = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 } };
    doc.nodes.nq = { id: "nq", kind: "query", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {}, queryId: "q" };
    doc.nodes.nv = { id: "nv", kind: "live", x: 800, y: 0, w: 520, h: 320, z: 2, spec: {}, view: { kind: "table", spec: {} } };
    doc.edges.e = { id: "e", from: "nq", to: "nv" };
    return doc;
  }

  it("puts a filter between a query and its view and updates its conditions", () => {
    const doc = fed();
    const p = plan(doc, [
      { op: "add_node", ref: "f", kind: "filter", x: 360, y: 0, filter: { conditions: [{ op: "contains", column: "unidad", label: "Patente" }] } },
      { op: "add_edge", from: "nq", to: "f" },
      { op: "add_edge", from: "f", to: "nv" },
    ]);
    const next = produce(doc, (d) => applyPlan(d, p));
    expect(next.nodes.n_1).toMatchObject({ kind: "filter", w: 380, h: 96, spec: { conditions: [{ op: "contains", column: "unidad", value: "", label: "Patente" }], text: "" } });
    expect(next.edges.e).toBeUndefined();
    expect(sourceOf(next, "nv")?.id).toBe("nq");
    const q = plan(next, [{ op: "update_node", id: "n_1", filter: { text: "norte" } }]);
    const after = produce(next, (d) => applyPlan(d, q));
    expect(after.nodes.n_1.spec).toEqual({ conditions: [{ op: "contains", column: "unidad", value: "", label: "Patente" }], text: "norte" });
  });

  it("refuses conditions of another shape and filters on other nodes", () => {
    const doc = fed();
    expect(problems(doc, [{ op: "add_node", kind: "filter", x: 0, y: 0, filter: { conditions: [{ op: "like", column: "a" }] } }])).toEqual([[0, "invalid_filter"]]);
    expect(problems(doc, [{ op: "add_node", kind: "filter", x: 0, y: 0, filter: { sql: "x" } }])).toEqual([[0, "invalid_filter"]]);
    expect(problems(doc, [{ op: "update_node", id: "nv", filter: { text: "a" } }])).toEqual([[0, "unknown_field"]]);
  });

  it("lists filter nodes in the tool schema and the reference", () => {
    expect(rust).toContain(`"kind": { "const": "filter" }`);
    for (const op of ["contains", "equals", "in", "range", "is", "state"]) expect(reference).toContain(`| \`${op}\` |`);
  });
});

describe("prep nodes", () => {
  const source = { name: "viajes_tms", title: "Viajes del TMS", origin: { type: "file" } };
  const step = { name: "viajes_limpios", title: "Limpiar fechas", technique: "clean", says: "Deja una fecha por viaje.", language: "sql", code: "select * from viajes_tms" };
  const table = { name: "viajes", description: "Un viaje por fila." };

  function prepared(): BoardDoc {
    const doc = emptyBoard("Retornos");
    const p = plan(doc, [
      { op: "add_node", ref: "s", kind: "source", x: 0, y: 0, spec: source },
      { op: "add_node", ref: "p", kind: "step", x: 400, y: 0, spec: step },
      { op: "add_node", ref: "t", kind: "table", x: 800, y: 0, spec: table },
      { op: "add_edge", from: "s", to: "p" },
      { op: "add_edge", from: "p", to: "t" },
    ]);
    return produce(doc, (d) => applyPlan(d, p));
  }

  it("adds a source, a step and a table, folded at their sizes, and chains them", () => {
    const doc = prepared();
    expect(doc.nodes.n_1).toMatchObject({ kind: "source", w: 300, h: 104, spec: { ...source, expanded: false } });
    expect(doc.nodes.n_2).toMatchObject({ kind: "step", w: 320, h: 132, spec: { ...step, expanded: false } });
    expect(doc.nodes.n_3).toMatchObject({ kind: "table", w: 300, h: 150, spec: { ...table, expanded: false } });
    expect(Object.values(doc.edges).map((e) => [e.from, e.to])).toEqual([["n_1", "n_2"], ["n_2", "n_3"]]);
    const open = plan(emptyBoard(), [{ op: "add_node", kind: "step", x: 0, y: 0, spec: step, expanded: true, w: 900 }]);
    expect(open.steps[0]).toMatchObject({ node: { w: 900, h: 520, spec: { expanded: true } } });
  });

  it("changes a spec field by field, removes optional fields with null, and opens the node", () => {
    const doc = prepared();
    const p = plan(doc, [
      { op: "update_node", id: "n_2", spec: { main: "viajes_tms", key: ["viaje_id"] }, expanded: true },
      { op: "update_node", id: "n_1", spec: { expects: { columns: [{ name: "viaje_id", type: "text" }] }, example: { rows: [["V-1"], ["V-2"]] } } },
    ]);
    const next = produce(doc, (d) => applyPlan(d, p));
    expect(next.nodes.n_2.spec).toMatchObject({ ...step, main: "viajes_tms", key: ["viaje_id"], expanded: true });
    expect([next.nodes.n_2.w, next.nodes.n_2.h]).toEqual([860, 520]);
    const q = plan(next, [{ op: "update_node", id: "n_2", spec: { key: null, main: null }, expanded: false }]);
    const after = produce(next, (d) => applyPlan(d, q));
    expect(after.nodes.n_2.spec).toEqual({ ...step, expanded: false, openSize: { w: 860, h: 520 } });
    expect([after.nodes.n_2.w, after.nodes.n_2.h]).toEqual([320, 132]);
  });

  it("refuses bad names, duplicate names and specs of another shape", () => {
    const doc = prepared();
    expect(problems(doc, [{ op: "add_node", kind: "source", x: 0, y: 0, spec: { ...source, name: "Viajes TMS" } }])).toEqual([[0, "bad_name"]]);
    expect(problems(doc, [{ op: "add_node", kind: "table", x: 0, y: 0, spec: { ...table, name: "viajes_tms" } }])).toEqual([[0, "duplicate_name"]]);
    expect(problems(doc, [{ op: "update_node", id: "n_3", spec: { name: "viajes_limpios" } }])).toEqual([[0, "duplicate_name"]]);
    expect(problems(doc, [{ op: "update_node", id: "n_3", spec: { name: "viajes" } }])).toEqual([]);
    expect(problems(doc, [{ op: "add_node", kind: "step", x: 0, y: 0, spec: { ...step, name: "otro", language: "r" } }])).toEqual([[0, "invalid_spec"]]);
    expect(problems(doc, [{ op: "add_node", kind: "step", x: 0, y: 0 }])).toEqual([[0, "missing_field"]]);
    expect(problems(doc, [{ op: "add_node", kind: "table", x: 0, y: 0, w: 400, spec: { ...table, name: "otra" } }])).toEqual([[0, "unknown_field"]]);
    expect(problems(doc, [{ op: "update_node", id: "n_1", text: "x" }])).toEqual([[0, "unknown_field"]]);
    expect(problems(board(), [{ op: "update_node", id: "n_a", spec: { name: "x" } }])).toEqual([[0, "unknown_field"]]);
  });

  it("refuses edges that break the structure of a preparation", () => {
    const doc = prepared();
    let i = 3;
    const more = planPatch(doc, [
      { op: "add_node", kind: "source", x: 0, y: 200, spec: { ...source, name: "recepciones" } },
      { op: "add_node", kind: "step", x: 400, y: 200, spec: { ...step, name: "otro_paso" } },
      { op: "add_node", kind: "step", x: 800, y: 200, spec: { ...step, name: "tercer_paso" } },
    ], (prefix) => `${prefix}_${++i}`);
    if (!("plan" in more)) throw new Error("plan");
    const d = produce(doc, (x) => applyPlan(x, more.plan));
    expect(problems(d, [{ op: "add_edge", from: "n_1", to: "n_4" }])).toEqual([[0, "source_has_input"]]);
    expect(problems(d, [{ op: "add_edge", from: "n_4", to: "n_3" }])).toEqual([[0, "table_one_input"]]);
    expect(problems(d, [{ op: "add_edge", from: "n_3", to: "n_5" }])).toEqual([[0, "table_has_output"]]);
    const loop = [{ op: "add_edge", from: "n_2", to: "n_5" }, { op: "add_edge", from: "n_5", to: "n_6" }, { op: "add_edge", from: "n_6", to: "n_2" }];
    expect(problems(d, loop)).toEqual([[2, "cycle"]]);
    expect(problems(d, [{ op: "add_edge", from: "n_4", to: "n_2" }])).toEqual([]);
  });

  it("feeds a query source from a query node, and refuses one for a file source", () => {
    const doc = emptyBoard("Recepciones");
    const catalog = new Map([["erp", "SQL" as const]]);
    const ops = (origin: string) => [
      { op: "add_query", ref: "q", connectionId: "erp", statement: "select * from recepciones" },
      { op: "add_node", ref: "nq", kind: "query", x: 0, y: 0, queryId: "q" },
      { op: "add_node", ref: "s", kind: "source", x: 400, y: 0, spec: { ...source, name: "recepciones", origin: { type: origin } } },
      { op: "add_edge", from: "nq", to: "s" },
    ];
    const ok = planPatch(doc, ops("query"), seq(), catalog);
    expect("plan" in ok).toBe(true);
    const r = planPatch(doc, ops("file"), seq(), catalog);
    expect("problems" in r && r.problems.map((p) => [p.index, p.code])).toEqual([[3, "source_has_input"]]);
  });

  it("lists the prep kinds in the tool schema", () => {
    for (const kind of ["source", "step", "table"]) expect(rust).toContain(`prep_node_schema("${kind}"`);
  });
});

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

  it("sets note style fields and drops the defaults", () => {
    const doc = board();
    const p = plan(doc, [
      { op: "add_node", ref: "x", x: 0, y: 300, text: "# Hola", background: "yellow", font: "sans", size: "large" },
      { op: "update_node", id: "n_a", align: "center", background: "blue" },
    ]);
    let next = produce(doc, (d) => applyPlan(d, p));
    expect(next.nodes.n_1.spec).toEqual({ text: "# Hola", background: "yellow", size: "large" });
    expect(next.nodes.n_a.spec).toMatchObject({ align: "center", background: "blue" });
    next = produce(next, (d) => applyPlan(d, plan(next, [{ op: "update_node", id: "n_a", background: "default", align: "left" }])));
    expect(next.nodes.n_a.spec).toEqual({ text: "" });
  });

  it("refuses unknown style values and style on other node kinds", () => {
    expect(problems(board(), [{ op: "update_node", id: "n_a", background: "#ff0000" }])).toEqual([[0, "invalid_style"]]);
    expect(problems(board(), [{ op: "add_node", x: 0, y: 0, text: "x", font: "Comic Sans" }])).toEqual([[0, "invalid_style"]]);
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

describe("palettes in a patch", () => {
  const live = { op: "add_node", ref: "v", kind: "live", x: 0, y: 0, view: { kind: "indicator", spec: { value: "v" } } };

  it("sets the board's palette, a view's own, and clears both with null", () => {
    const doc = board();
    const first = plan(doc, [{ op: "set_palette", palette: "mar" }, { ...live, palette: "viva" }]);
    const next = produce(doc, (d) => applyPlan(d, first));
    const id = first.created.v;
    expect([next.palette, next.nodes[id].spec.palette]).toEqual(["mar", "viva"]);
    expect(revision(next)).not.toBe(revision(doc));
    const cleared = produce(next, (d) => applyPlan(d, plan(next, [{ op: "set_palette", palette: null }, { op: "update_node", id, palette: null }])));
    expect("palette" in cleared).toBe(false);
    expect(cleared.nodes[id].spec).toEqual({});
  });

  it("refuses unknown palettes and palettes on notes", () => {
    expect(problems(board(), [{ op: "set_palette", palette: "arcoiris" }, { op: "set_palette" }, { op: "update_node", id: "n_a", palette: "mar" }, { ...live, palette: 3 }]))
      .toEqual([[0, "invalid_palette"], [1, "invalid_palette"], [2, "unknown_field"], [3, "invalid_palette"]]);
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

describe("queries, query nodes and live nodes in a patch", () => {
  const catalog = new Map<string, "SQL" | "HTTP_GET" | undefined>([["c1", "SQL"], ["c2", "SQL"], ["api", "HTTP_GET"], ["bq", undefined]]);
  const run = (doc: BoardDoc, ops: unknown) => planPatch(doc, ops, seq(), catalog);
  const codes = (doc: BoardDoc, ops: unknown) => {
    const r = run(doc, ops);
    return "problems" in r ? r.problems.map((p) => p.code) : [];
  };
  const temp = { op: "add_query", ref: "q", connectionId: "c1", statement: "select ts, v from t where sala = $1", parameters: [{ name: "sala", type: "string", required: true, value: "A" }], everySeconds: 15 };

  it("adds a query, its node and two views connected to it, by ref", () => {
    const doc = emptyBoard();
    const r = run(doc, [
      temp,
      { op: "add_node", ref: "qn", kind: "query", x: 0, y: 0, queryId: "q" },
      { op: "add_node", ref: "a", kind: "live", x: 400, y: 0, view: { kind: "timeseries", spec: { time: "ts", value: "v" } } },
      { op: "add_node", ref: "b", kind: "live", x: 400, y: 300, view: { kind: "indicator", spec: { value: "v" } } },
      { op: "add_edge", from: "qn", to: "a" },
      { op: "add_edge", from: "b", to: "qn" },
    ]);
    if ("problems" in r) throw new Error(JSON.stringify(r.problems));
    const next = produce(doc, (d) => applyPlan(d, r.plan));
    expect(next.queries.q_1).toEqual({ connectionId: "c1", kind: "SQL", statement: temp.statement, parameters: temp.parameters, refresh: { everySeconds: 15 } });
    expect(next.nodes.n_2).toMatchObject({ kind: "query", w: 280, h: 56, queryId: "q_1", spec: { expanded: false } });
    expect(next.nodes.n_3).toMatchObject({ kind: "live", w: 420, h: 240, view: { kind: "timeseries", spec: { series: null } } });
    expect(next.nodes.n_3).not.toHaveProperty("queryId");
    expect(viewsOf(next, "n_2").map((v) => v.id).sort()).toEqual(["n_3", "n_4"]);
  });

  it("creates D3 views with their own specs and refuses fields another kind has", () => {
    const doc = emptyBoard();
    const flows = { op: "add_node", ref: "f", kind: "live", x: 400, y: 0, view: { kind: "sankey", spec: { source: "a", target: "b", value: "v", rules: [] } } };
    expect(codes(doc, [temp, { op: "add_node", ref: "qn", kind: "query", x: 0, y: 0, queryId: "q" }, flows])).toEqual(["invalid_spec"]);
    const r = run(doc, [
      temp,
      { op: "add_node", ref: "qn", kind: "query", x: 0, y: 0, queryId: "q" },
      { ...flows, view: { kind: "sankey", spec: { source: "a", target: "b", value: "v" } } },
      { op: "add_node", ref: "r", kind: "live", x: 400, y: 400, view: { kind: "ranking", spec: { key: "a", value: "v", rules: [{ min: 8, state: "critico" }] } } },
    ]);
    if ("problems" in r) throw new Error(JSON.stringify(r.problems));
    const next = produce(doc, (d) => applyPlan(d, r.plan));
    expect(next.nodes.n_3).toMatchObject({ w: 560, h: 340, view: { kind: "sankey", spec: { particles: true, align: "justify" } } });
    expect(next.nodes.n_4.view?.spec).toMatchObject({ limit: 10, rules: [{ min: 8, max: null, state: "critico" }] });
  });

  it("keeps the statement of an ODATA, SOQL or ODOO query, without parameters", () => {
    const apps = new Map<string, "ODATA" | "SOQL" | "ODOO">([["sap", "ODATA"], ["sf", "SOQL"], ["odoo", "ODOO"]]);
    const doc = emptyBoard();
    const node = { op: "add_node", kind: "query", x: 0, y: 0, queryId: "q" };
    const add = (connectionId: string, text: Record<string, unknown>) => planPatch(doc, [{ op: "add_query", ref: "q", connectionId, ...text }, node], seq(), apps);
    const statements = { sap: "API_SALES_ORDER_SRV/A_SalesOrder?$select=SalesOrder;$top=10", sf: "SELECT Id, Name FROM Account", odoo: '{"model": "sale.order", "fields": ["name"]}' };
    for (const [id, statement] of Object.entries(statements)) {
      const r = add(id, { statement: ` ${statement} ` });
      if ("problems" in r) throw new Error(JSON.stringify(r.problems));
      expect(r.plan.steps[0]).toMatchObject({ op: "add_query", query: { connectionId: id, kind: apps.get(id), statement } });
    }
    const codesOf = (r: ReturnType<typeof add>) => ("problems" in r ? r.problems.map((p) => p.code) : []);
    expect(codesOf(add("sap", { path: "API_SALES_ORDER_SRV/A_SalesOrder" }))).toEqual(["kind_mismatch", "unknown_query"]);
    expect(codesOf(add("sf", { statement: "SELECT Id FROM Account", parameters: [{ name: "x", type: "string", value: "1" }] }))).toEqual(["invalid_parameters", "unknown_query"]);
    expect(codesOf(add("odoo", { statement: " " }))).toEqual(["invalid_statement", "unknown_query"]);
  });

  it("refuses bad connections, kinds, texts, parameters, intervals, specs and fields", () => {
    const doc = emptyBoard();
    const node = { op: "add_node", kind: "query", x: 0, y: 0, queryId: "q" };
    expect(codes(doc, [{ ...temp, connectionId: "nope" }, node])).toEqual(["unknown_connection", "unknown_query"]);
    expect(codes(doc, [{ ...temp, connectionId: "bq" }, node])).toEqual(["not_supported", "unknown_query"]);
    expect(codes(doc, [{ ...temp, kind: "HTTP_GET" }, node])).toEqual(["kind_mismatch", "unknown_query"]);
    expect(codes(doc, [{ op: "add_query", ref: "q", connectionId: "api", statement: "select 1" }, node])).toEqual(["kind_mismatch", "unknown_query"]);
    expect(codes(doc, [{ op: "add_query", ref: "q", connectionId: "api", path: "../admin" }, node])).toEqual(["invalid_path", "unknown_query"]);
    const signal = { op: "add_query", ref: "q", connectionId: "api", path: "assets/{unidad}/signal", rows: "data" };
    expect(codes(doc, [{ ...signal, parameters: [{ name: "unidad", type: "string", value: "AB12" }] }, node])).toEqual([]);
    expect(codes(doc, [signal, node])).toEqual(["missing_parameter", "unknown_query"]);
    expect(codes(doc, [{ ...signal, rows: "a..b", parameters: [{ name: "unidad", type: "string", value: "AB12" }] }, node])).toEqual(["invalid_rows", "unknown_query"]);
    expect(codes(doc, [{ ...temp, rows: "data" }, node])).toEqual(["invalid_rows", "unknown_query"]);
    expect(codes(doc, [{ op: "add_query", ref: "q", connectionId: "api", path: "assets/x{unidad}" }, node])).toEqual(["invalid_path", "unknown_query"]);
    expect(codes(doc, [{ ...temp, statement: "select 1; delete from t" }, node])).toEqual(["multiple_statements", "unknown_query"]);
    expect(codes(doc, [{ ...temp, statement: "select ';' as a -- x; y\n;" }, node])).toEqual([]);
    expect(codes(doc, [{ ...temp, parameters: [{ name: "sala", type: "string", required: true }] }, node])).toEqual(["missing_parameter", "unknown_query"]);
    expect(codes(doc, [{ ...temp, parameters: [{ name: "n", type: "number", value: "1" }, { name: "n", type: "string" }, { name: "1x", type: "string" }, { name: "s", type: "string", pattern: "." }] }, node])).toEqual([
      "invalid_parameter", "invalid_parameter", "invalid_parameter", "unknown_query",
    ]);
    expect(codes(doc, [{ ...temp, everySeconds: 5 }, node])).toEqual(["invalid_interval", "unknown_query"]);
    expect(codes(doc, [{ ...temp, timeoutSeconds: 121 }, node])).toEqual(["invalid_timeout", "unknown_query"]);
    expect(codes(doc, [{ ...temp, timeoutSeconds: 4 }, node])).toEqual(["invalid_timeout", "unknown_query"]);
    expect(codes(doc, [{ ...temp, operationId: "x", url: "x" }, node])).toEqual(["unknown_field"]);
    expect(codes(doc, [temp])).toEqual(["query_without_node"]);
    expect(codes(doc, [temp, node, node])).toEqual(["query_in_use"]);
    expect(codes(doc, [temp, { ...node, w: 600 }])).toEqual(["unknown_field", "query_without_node"]);
    expect(codes(doc, [
      temp,
      node,
      { op: "add_node", kind: "live", x: 0, y: 0, view: { kind: "timeseries", spec: { value: "v", color: "red" } } },
      { op: "add_node", kind: "live", x: 0, y: 0, queryId: "q", view: { kind: "pie", spec: {} } },
    ])).toEqual(["invalid_spec", "unknown_field", "invalid_kind"]);
  });

  it("moves a query to another connection keeping its text, and re-points a view by edge", () => {
    const first = run(emptyBoard(), [
      temp,
      { op: "add_node", ref: "qn", kind: "query", x: 0, y: 0, queryId: "q" },
      { op: "add_query", ref: "q2", connectionId: "c1", statement: "select 2 as v" },
      { op: "add_node", ref: "qn2", kind: "query", x: 0, y: 200, queryId: "q2" },
      { op: "add_node", ref: "v", kind: "live", x: 400, y: 0, view: { kind: "indicator", spec: { value: "v" } } },
      { op: "add_edge", from: "qn", to: "v" },
    ]);
    if ("problems" in first) throw new Error(JSON.stringify(first.problems));
    const doc = produce(emptyBoard(), (d) => applyPlan(d, first.plan));
    const { q, qn2, v } = first.plan.created;
    expect(codes(doc, [{ op: "update_query", id: q, connectionId: "api" }])).toEqual(["kind_mismatch"]);
    expect(codes(doc, [{ op: "update_query", id: q }])).toEqual(["nothing_to_update"]);
    const r = run(doc, [{ op: "update_query", id: q, connectionId: "c2", paused: true }, { op: "add_edge", from: qn2, to: v }]);
    if ("problems" in r) throw new Error(JSON.stringify(r.problems));
    const next = produce(doc, (d) => applyPlan(d, r.plan));
    expect(next.queries[q]).toMatchObject({ connectionId: "c2", statement: temp.statement, paused: true });
    expect(sourceOf(next, v)?.id).toBe(qn2);
    expect(Object.keys(next.edges)).toHaveLength(1);
    expect(touchedNodes(r.plan, next)).toEqual([first.plan.created.qn, qn2, v]);
    expect(codes(next, [{ op: "remove_query", id: q }])).toEqual(["query_in_use"]);
    const removal = run(next, [{ op: "remove_node", id: first.plan.created.qn }]);
    if ("problems" in removal) throw new Error(JSON.stringify(removal.problems));
    expect(Object.keys(produce(next, (d) => applyPlan(d, removal.plan)).queries)).toEqual([first.plan.created.q2]);
  });

  it("changes a view kind keeping shared fields and folds a query node", () => {
    const doc = emptyBoard();
    doc.queries.q1 = { connectionId: "c1", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 } };
    doc.nodes.nq = { id: "nq", kind: "query", x: 0, y: 0, w: 480, h: 460, z: 1, spec: { expanded: true }, queryId: "q1" };
    doc.nodes.n1 = { id: "n1", kind: "live", x: 0, y: 0, w: 420, h: 240, z: 1, spec: {}, view: { kind: "timeseries", spec: { time: "ts", value: "v", series: null, label: "T", unit: "°C" } } };
    const r = run(doc, [{ op: "update_node", id: "n1", view: { kind: "indicator" } }, { op: "update_node", id: "nq", expanded: false }]);
    if ("problems" in r) throw new Error(JSON.stringify(r.problems));
    const next = produce(doc, (d) => applyPlan(d, r.plan));
    expect(next.nodes.n1.view).toEqual({ kind: "indicator", spec: { value: "v", time: "ts", label: "T", unit: "°C", sparkline: true, decimals: null, better: "higher" } });
    expect(next.nodes.nq).toMatchObject({ w: 280, h: 56, spec: { expanded: false } });
    expect(codes(next, [{ op: "update_node", id: "nq", w: 600 }])).toEqual(["unknown_field"]);
    expect(codes(next, [{ op: "update_node", id: "n1", expanded: true }])).toEqual(["unknown_field"]);
  });

  it("keeps a query's time limit with its interval and changes either one alone", () => {
    const added = run(emptyBoard(), [{ ...temp, timeoutSeconds: 90 }, { op: "add_node", kind: "query", x: 0, y: 0, queryId: "q" }]);
    if ("problems" in added) throw new Error(JSON.stringify(added.problems));
    const doc = produce(emptyBoard(), (d) => applyPlan(d, added.plan));
    expect(doc.queries.q_1.refresh).toEqual({ everySeconds: 15, timeoutSeconds: 90 });
    const r = run(doc, [{ op: "update_query", id: "q_1", everySeconds: 60 }]);
    if ("problems" in r) throw new Error(JSON.stringify(r.problems));
    const next = produce(doc, (d) => applyPlan(d, r.plan));
    expect(next.queries.q_1.refresh).toEqual({ everySeconds: 60, timeoutSeconds: 90 });
    const t = run(next, [{ op: "update_query", id: "q_1", timeoutSeconds: 120 }]);
    if ("problems" in t) throw new Error(JSON.stringify(t.problems));
    expect(produce(next, (d) => applyPlan(d, t.plan)).queries.q_1.refresh).toEqual({ everySeconds: 60, timeoutSeconds: 120 });
  });

  it("counts queries in the revision", () => {
    const doc = emptyBoard();
    const before = revision(doc);
    doc.queries.q = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 10 } };
    expect(revision(doc)).not.toBe(before);
  });
});

describe("MCP view schema", () => {
  it("lists every view kind of the registry", () => {
    const listed = /"kind": \{ "enum": \[([^\]]+)\] \},\n\s+"spec"/.exec(rust)?.[1].match(/"([a-z]+)"/g)?.map((s) => s.slice(1, -1));
    expect(listed).toEqual(KINDS.map((k) => k.id));
  });

  it("documents every view kind in the reference", () => {
    for (const k of KINDS) expect(reference).toContain(`| \`${k.id}\` |`);
  });
});
