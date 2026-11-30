import { describe, expect, it } from "vitest";
import type { QueryState } from "../live/client";
import type { Reading } from "../live/data";
import { emptyBoard, parseBoard, type BoardDoc, type BoardNode } from "./document";
import { boardFeed, Feeds } from "./feed";
import { applyFilter, choiceOf, conditionText, countText, filterSpecOf, newCondition, quickHint, valueCounts, type FilterSpec } from "./filter";
import { filtersAbove, keepOneSource, sourceOf, viewsOf } from "./query";

const reading = (rows: Record<string, unknown>[], truncated = false, rowCount = rows.length): Reading => ({ columns: Object.keys(rows[0] ?? {}), rows, at: "2026-11-29T10:00:00Z", rowCount, truncated });

const fleet = reading([
  { unidad: "ABCD12", conductor: "José Núñez", velocidad: 82, en_ruta: true, estado: "en ruta", condicion: 0 },
  { unidad: "WXYZ99", conductor: "Ana Pérez", velocidad: "12.5", en_ruta: false, estado: "detenido", condicion: 2 },
  { unidad: "ABQR40", conductor: null, velocidad: null, en_ruta: "true", estado: "en ruta", condicion: 1 },
  { unidad: "LMNO77", conductor: "Íñigo Ruiz", velocidad: 60, en_ruta: "false", estado: "sin señal", condicion: 3 },
]);

const spec = (s: Partial<FilterSpec>): FilterSpec => ({ conditions: [], text: "", ...s });
const keys = (r: Reading) => r.rows.map((row) => row.unidad);

describe("applyFilter", () => {
  it("matches text ignoring case and accents, and skips empty cells", () => {
    expect(keys(applyFilter(fleet, spec({ conditions: [{ op: "contains", column: "unidad", value: "abq" }] })))).toEqual(["ABQR40"]);
    expect(keys(applyFilter(fleet, spec({ conditions: [{ op: "contains", column: "conductor", value: "nunez" }] })))).toEqual(["ABCD12"]);
    expect(keys(applyFilter(fleet, spec({ conditions: [{ op: "equals", column: "conductor", value: "INIGO RUIZ" }] })))).toEqual(["LMNO77"]);
    expect(keys(applyFilter(fleet, spec({ conditions: [{ op: "contains", column: "conductor", value: "a" }] })))).toEqual(["WXYZ99"]);
  });

  it("takes numbers written as text and leaves out cells that are not numbers", () => {
    const r = applyFilter(fleet, spec({ conditions: [{ op: "range", column: "velocidad", min: 10, max: 70 }] }));
    expect(keys(r)).toEqual(["WXYZ99", "LMNO77"]);
    expect(keys(applyFilter(fleet, spec({ conditions: [{ op: "range", column: "velocidad", min: 80, max: null }] })))).toEqual(["ABCD12"]);
  });

  it("reads booleans from booleans and text, and one-of values ignoring case", () => {
    expect(keys(applyFilter(fleet, spec({ conditions: [{ op: "is", column: "en_ruta", value: true }] })))).toEqual(["ABCD12", "ABQR40"]);
    expect(keys(applyFilter(fleet, spec({ conditions: [{ op: "in", column: "estado", values: ["EN RUTA", "Sin Señal"] }] })))).toEqual(["ABCD12", "ABQR40", "LMNO77"]);
  });

  it("combines conditions with AND and the quick text over text columns", () => {
    const s = spec({ conditions: [{ op: "in", column: "estado", values: ["en ruta"] }, { op: "range", column: "velocidad", min: 50, max: null }] });
    expect(keys(applyFilter(fleet, s))).toEqual(["ABCD12"]);
    expect(keys(applyFilter(fleet, spec({ text: "perez" })))).toEqual(["WXYZ99"]);
    expect(keys(applyFilter(fleet, spec({ text: "82" })))).toEqual([]);
  });

  it("filters by state through the view's mapping and ignores it without one", () => {
    const s = spec({ conditions: [{ op: "state", states: ["critico"] }] });
    const states = (row: Record<string, unknown>) => (Number(row.condicion) >= 2 ? "critico" : "ok");
    expect(keys(applyFilter(fleet, s, states))).toEqual(["WXYZ99", "LMNO77"]);
    expect(keys(applyFilter(fleet, s))).toHaveLength(4);
  });

  it("keeps the reading itself when nothing narrows, and the truncated flag when something does", () => {
    expect(applyFilter(fleet, spec({ conditions: [{ op: "contains", column: "unidad", value: " " }] }))).toBe(fleet);
    const cut = reading(fleet.rows, true, 50000);
    const r = applyFilter(cut, spec({ text: "ab" }));
    expect(r).toMatchObject({ rowCount: 2, truncated: true, at: cut.at });
    expect(countText(r.rows.length, cut.rows.length, cut)).toBe("2 de 4 filas recibidas, de 50.000");
    expect(countText(1, 1, fleet)).toBe("1 de 1 fila");
  });
});

describe("condition choices", () => {
  it("suggests a range for numbers, yes or no for booleans, one-of for few values and text otherwise", () => {
    expect(choiceOf(fleet, "velocidad")).toBe("range");
    expect(choiceOf(fleet, "en_ruta")).toBe("is");
    expect(choiceOf(fleet, "estado")).toBe("in");
    expect(choiceOf(fleet, "unidad")).toBe("text");
    expect(newCondition(fleet, "unidad")).toEqual({ op: "contains", column: "unidad", value: "" });
    expect(valueCounts(fleet, "estado")).toEqual([{ value: "en ruta", n: 2 }, { value: "detenido", n: 1 }, { value: "sin señal", n: 1 }]);
  });

  it("names the quick box after the labelled text columns it searches, the view's key first", () => {
    const labels = new Map([["conductor", "Conductor"], ["unidad", "Patente"], ["estado", "Estado"]]);
    expect(quickHint(["conductor", "unidad"], { labels, keys: ["unidad"] })).toBe("Filtrar por patente, conductor");
    expect(quickHint(["conductor", "unidad", "estado"], { labels, keys: ["unidad"] })).toBe("Filtrar por patente, conductor…");
    expect(quickHint(["conductor"], { labels: new Map(), keys: [] })).toBe("Filtrar…");
    expect(quickHint([], { labels, keys: [] })).toBe("Filtrar…");
  });

  it("writes chips with the label when there is one", () => {
    expect(conditionText({ op: "contains", column: "asset_id", value: "ttjv44", label: "Patente" })).toBe("Patente: ttjv44");
    expect(conditionText({ op: "range", column: "speed", min: 10, max: null })).toBe("speed: ≥ 10");
    expect(conditionText({ op: "in", column: "estado", values: ["a", "b", "c", "d"] })).toBe("estado: a, b +2");
    expect(conditionText({ op: "state", states: ["critico", "aviso"] })).toBe("Estado: Crítico, Aviso");
  });
});

function chain(): BoardDoc {
  const doc = emptyBoard("Flota");
  const node = (id: string, kind: string, extra: Partial<BoardNode> = {}): BoardNode => ({ id, kind, x: 0, y: 0, w: 100, h: 50, z: 1, spec: {}, ...extra });
  doc.queries.q = { connectionId: "c", kind: "SQL", statement: "select 1", parameters: [], refresh: { everySeconds: 30 } };
  doc.nodes = {
    nq: node("nq", "query", { queryId: "q" }),
    f1: node("f1", "filter", { spec: { conditions: [{ op: "in", column: "estado", values: ["en ruta", "detenido"] }], text: "" } }),
    f2: node("f2", "filter", { spec: { conditions: [{ op: "range", column: "velocidad", min: 50, max: null }], text: "" } }),
    map: node("map", "live", { view: { kind: "map", spec: { key: "unidad", value: "condicion", rules: [{ min: 2, max: null, state: "critico" }] } } }),
    table: node("table", "live", { view: { kind: "table", spec: {} } }),
  };
  doc.edges = {
    e1: { id: "e1", from: "nq", to: "f1" },
    e2: { id: "e2", from: "f1", to: "f2" },
    e3: { id: "e3", from: "map", to: "f2" },
    e4: { id: "e4", from: "f1", to: "table" },
  };
  return doc;
}

function live(r: Reading) {
  const state: QueryState = { key: "q", status: "vivo", paused: false, everySeconds: 30, origin: "live", reading: r };
  return { state: (id: string | undefined) => (id === "q" ? state : undefined) };
}

describe("filter chains", () => {
  it("resolves views through filters to their query", () => {
    const doc = chain();
    expect(sourceOf(doc, "map")?.id).toBe("nq");
    expect(filtersAbove(doc, "map").map((f) => f.id)).toEqual(["f1", "f2"]);
    expect(viewsOf(doc, "nq").map((v) => v.id).sort()).toEqual(["map", "table"]);
    expect(viewsOf(doc, "f2").map((v) => v.id)).toEqual(["map"]);
  });

  it("feeds each view the rows every filter above it lets through, with the query's status", () => {
    const doc = chain();
    const feeds = new Feeds();
    const source = live(fleet);
    const map = feeds.state(doc, "map", source);
    expect(keys(map!.reading!)).toEqual(["ABCD12"]);
    expect(map!.status).toBe("vivo");
    expect(keys(feeds.state(doc, "table", live(fleet))!.reading!)).toEqual(["ABCD12", "WXYZ99", "ABQR40"]);
    expect(keys(feeds.input(doc, "f2", live(fleet))!)).toEqual(["ABCD12", "WXYZ99", "ABQR40"]);
    expect(feeds.state(doc, "map", source)).toBe(map);
  });

  it("applies an Estado condition with the mapping of a view below", () => {
    const doc = chain();
    doc.nodes.f2 = { ...doc.nodes.f2, spec: { conditions: [{ op: "state", states: ["critico"] }], text: "" } };
    expect(keys(new Feeds().state(doc, "map", live(fleet))!.reading!)).toEqual(["WXYZ99"]);
  });

  it("keeps session conditions out of the board and back on reset", () => {
    const doc = chain();
    const before = JSON.stringify(doc);
    const feeds = new Feeds();
    feeds.setSession("f2", { conditions: [], text: "wxyz" });
    expect(keys(feeds.state(doc, "map", live(fleet))!.reading!)).toEqual(["WXYZ99"]);
    expect(feeds.overridden(doc.nodes.f2)).toBe(true);
    expect(JSON.stringify(doc)).toBe(before);
    expect(keys(boardFeed(doc, "map", live(fleet).state("q"))!.reading!)).toEqual(["ABCD12"]);
    feeds.reset("f2");
    expect(feeds.overridden(doc.nodes.f2)).toBe(false);
    expect(keys(feeds.state(doc, "map", live(fleet))!.reading!)).toEqual(["ABCD12"]);
  });

  it("keeps one input per filter when a new one is connected", () => {
    const doc = chain();
    doc.edges.e5 = { id: "e5", from: "nq", to: "f2" };
    keepOneSource(doc, "e5");
    expect(doc.edges.e2).toBeUndefined();
    expect(filtersAbove(doc, "map").map((f) => f.id)).toEqual(["f2"]);
  });

  it("shows no rows for a filter without input or in a loop", () => {
    const doc = chain();
    delete doc.edges.e1;
    doc.edges.e6 = { id: "e6", from: "f2", to: "f1" };
    expect(sourceOf(doc, "map")).toBeUndefined();
    expect(new Feeds().state(doc, "map", live(fleet))).toBeUndefined();
  });
});

describe("filter nodes in the document", () => {
  it("parses a v5 board with filter nodes as they are and reads their conditions with defaults", () => {
    const doc = chain();
    doc.nodes.f1 = { ...doc.nodes.f1, spec: { conditions: [{ op: "contains", column: "unidad" }] } };
    const back = parseBoard(JSON.stringify(doc));
    expect(back.nodes.f1.kind).toBe("filter");
    expect(filterSpecOf(back.nodes.f1)).toEqual({ conditions: [{ op: "contains", column: "unidad", value: "" }], text: "" });
    expect(filterSpecOf({ ...back.nodes.f1, spec: { conditions: [{ op: "nope" }] } })).toEqual({ conditions: [], text: "" });
  });
});
