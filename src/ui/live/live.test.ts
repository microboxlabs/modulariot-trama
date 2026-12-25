import { describe, expect, it } from "vitest";
import { emptyQuery } from "../../board/query";
import { simulatedServer } from "../../dashboard/simulated";
import { emptyBoard } from "../../board/document";
import { BoardStore } from "../../board/store";
import { choicesFor, compatible, kindOfConnection, operationsOf } from "./catalog";
import { pointQueries } from "./ConnectionPicker";
import { differs, draftOf, partsOf } from "./draft";
import { metaLine } from "../../board/querynode";
import { namespaceOf, offsetOfPosition } from "./sqlSchema";
import { lineColumn } from "./QueryEditor";

describe("stored operations for a query node", () => {
  it("lists an operation saved after the first read of the same connection", async () => {
    const server = simulatedServer({ fixtures: true });
    const [pg] = (await server.listConnections()).filter((c) => c.type === "POSTGRESQL" && c.id === "sim-sensores");
    const before = await operationsOf(server, pg.id);
    expect(before.some((o) => o.name === "Treatments")).toBe(false);
    await server.saveOperation(pg.id, "treatments", { name: "Treatments", kind: "SQL", statement: "select id from treatments" });
    const after = await operationsOf(server, pg.id);
    expect(after.find((o) => o.id === "treatments")).toMatchObject({ name: "Treatments", kind: "SQL", statement: "select id from treatments" });
  });

  it("offers only connections of the query's kind", async () => {
    const list = await simulatedServer({ fixtures: true }).listConnections();
    expect(compatible(list, "SQL").every((c) => c.type !== "POSTGREST")).toBe(true);
    const bq = { ...list[0], type: "BIGQUERY" as const };
    expect(compatible([bq], "SQL")).toEqual([bq]);
    expect(compatible(list, "HTTP_GET").map((c) => c.type)).toEqual(expect.arrayContaining(["POSTGREST"]));
  });
});

describe("the connection of a query node", () => {
  it("offers every connection that runs queries while the query is blank", async () => {
    const list = await simulatedServer({ fixtures: true }).listConnections();
    const blank = emptyQuery("sim-sensores", "SQL");
    expect(choicesFor(list, blank).map((c) => c.type)).toEqual(expect.arrayContaining(["POSTGRESQL", "POSTGREST"]));
    expect(choicesFor(list, { ...blank, statement: "select 1" }).every((c) => kindOfConnection(c) === "SQL")).toBe(true);
  });

  it("turns a blank query into a blank query of the new connection's kind, and leaves one with text alone", async () => {
    const [pg] = (await simulatedServer({ fixtures: true }).listConnections()).filter((c) => c.type === "POSTGRESQL");
    const sf = { ...pg, id: "sf", type: "SALESFORCE" as const };
    const store = new BoardStore(emptyBoard());
    store.edit((d) => {
      d.queries.q = { ...emptyQuery(pg.id, "SQL"), title: "Ventas" };
      d.queries.r = { ...emptyQuery(pg.id, "SQL"), statement: "select 1" };
    });
    pointQueries(store, "q", "sf", false, [pg, sf]);
    expect(store.get().queries.q).toMatchObject({ connectionId: "sf", kind: "SOQL", statement: "", title: "Ventas", refresh: { everySeconds: 60 } });
    pointQueries(store, "r", "sf", false, [pg, sf]);
    expect(store.get().queries.r).toMatchObject({ connectionId: pg.id, kind: "SQL", statement: "select 1" });
  });
});

describe("query drafts", () => {
  const q = { ...emptyQuery("c", "SQL"), statement: "select $1::int as v", parameters: [{ name: "n", type: "number" as const, required: true, value: 3 }] };

  it("round-trips a query and sees no change until the text or a value changes", () => {
    const d = draftOf(q);
    expect(differs(q, partsOf("SQL", d))).toBe(false);
    expect(differs(q, partsOf("SQL", { ...d, text: "select 2" }))).toBe(true);
    expect(differs(q, partsOf("SQL", { ...d, params: [{ ...d.params[0], value: "4" }] }))).toBe(true);
  });

  it("explains the first problem instead of running", () => {
    const d = draftOf(q);
    expect(partsOf("SQL", { ...d, text: " " })).toBe("Escribe una consulta SQL.");
    expect(partsOf("SQL", { ...d, params: [{ ...d.params[0], value: "tres" }] })).toMatch(/no es un número/);
    expect(partsOf("SQL", { ...d, params: [{ ...d.params[0], value: "" }] })).toMatch(/obligatorio/);
    expect(partsOf("SQL", { ...d, params: [d.params[0], { ...d.params[0], key: "x" }] })).toMatch(/dos veces/);
  });

  it("checks the JSON of an Odoo query before running it", () => {
    const d = { ...draftOf(q), params: [] };
    expect(partsOf("ODOO", { ...d, text: '{"model": "sale.order", "fields": ["name"]' })).toMatch(/^El JSON no es válido: /);
    expect(partsOf("ODOO", { ...d, text: '{"model": "sale.order"}' })).toMatch(/"model" y una lista "fields"/);
    expect(partsOf("ODOO", { ...d, text: '{"model": "sale.order", "fields": ["name"], "domain": [["state", "=", "sale"]]}' })).toMatchObject({ statement: expect.stringContaining("sale.order") });
  });
});

describe("query node header", () => {
  const state = { key: "k", status: "vivo" as const, paused: false, everySeconds: 30, origin: "live" as const, readingAt: new Date(10_000).toISOString(), reading: { columns: [], rows: [], at: "", rowCount: 12, truncated: false } };
  const base = { connection: { name: "Sensores", type: "POSTGRESQL" }, status: "vivo" as const, state, now: 15_000, query: undefined };

  it("says the age and rows belong to the last run while the text has unrun changes", () => {
    expect(metaLine(base)).toBe("Sensores · hace 5 s · 12 filas");
    expect(metaLine({ ...base, stale: true })).toBe("Sensores · última ejecución hace 5 s · 12 filas");
  });
});

describe("SQL editor helpers", () => {
  const schema = {
    readAt: "", truncated: false, defaultSchema: "public",
    schemas: [{ name: "miot_symptoms", tables: [{ name: "MiotSymptoms", kind: "table" as const, columns: [{ name: "Treatment", type: "text" }, { name: "id", type: "bigint" }] }] }],
  };

  it("quotes mixed-case names when they are inserted, per dialect", () => {
    const ns = namespaceOf(schema, "POSTGRESQL") as unknown as Record<string, { self: { apply?: string }; children: Record<string, { self: { apply?: string }; children: { label: string; apply?: string }[] }> }>;
    const table = ns.miot_symptoms.children.MiotSymptoms;
    expect(ns.miot_symptoms.self.apply).toBeUndefined();
    expect(table.self.apply).toBe('"MiotSymptoms"');
    expect(table.children.map((c) => c.apply)).toEqual(['"Treatment"', undefined]);
    const my = namespaceOf(schema, "MYSQL") as unknown as typeof ns;
    expect(my.miot_symptoms.children.MiotSymptoms.self.apply).toBeUndefined();
  });

  it("finds PostgreSQL's 1-based character position in the text", () => {
    expect(offsetOfPosition("select nope from t", 8)).toBe(7);
    expect(offsetOfPosition("select '😀', nope", 14)).toBe(14);
    expect(lineColumn("select 1,\n  nope", 13)).toEqual({ line: 2, column: 3 });
  });
});
