import { describe, expect, it, vi } from "vitest";
import { emptyBoard, summarize, type BoardDoc } from "../board/document";
import { sqlIdentifiers, TableReaders } from "./readers";
import type { Manifest } from "./types";

function board(id: string, statements: string[], opts: { connection?: string; archived?: boolean; loose?: string } = {}): BoardDoc {
  const doc = emptyBoard(`Pizarra ${id}`);
  doc.id = id;
  doc.updatedAt = "2026-12-13T10:00:00Z";
  statements.forEach((statement, i) => {
    doc.queries[`q${i}`] = { connectionId: opts.connection ?? "proyecto", kind: "SQL", statement, parameters: [], refresh: { everySeconds: 60 } };
    doc.nodes[`n${i}`] = { id: `n${i}`, kind: "query", queryId: `q${i}`, x: 0, y: 0, w: 280, h: 56, z: i, spec: {} };
  });
  if (opts.loose) doc.queries.loose = { connectionId: "proyecto", kind: "SQL", statement: opts.loose, parameters: [], refresh: { everySeconds: 60 } };
  if (opts.archived) doc.archivedAt = "2026-12-01T00:00:00Z";
  return doc;
}

const table = (name: string, quality: Manifest["quality"] = "complete", from = "b_prep"): Manifest => ({
  name, description: "", board: from, node: "t", columns: [], rows: 10, bytes: 0, quality, recipe: "", publishedAt: "", checks: [],
});

async function readersOf(docs: BoardDoc[], tables: Manifest[]) {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const load = vi.fn(async (id: string) => structuredClone(byId.get(id)!));
  const r = new TableReaders(load);
  await r.sync(docs.map(summarize));
  r.setTables(tables);
  return { r, load, byId };
}

describe("sqlIdentifiers", () => {
  it("keeps words and double-quoted names in lower case, and skips comments and string literals", () => {
    const ids = sqlIdentifiers(`select a, "Stock Diario".x from Viajes v -- stock_diario\n join "Otra" o on 1=1 /* paradas */ where x = 'paradas_en_ruta' and y = $$retornos$$`);
    expect([...ids]).toEqual(expect.arrayContaining(["select", "viajes", "stock diario", "otra", "x", "y"]));
    for (const skipped of ["stock_diario", "paradas", "paradas_en_ruta", "retornos"]) expect(ids.has(skipped)).toBe(false);
  });
});

describe("TableReaders", () => {
  it("matches the whole name, in any case, quoted or not", async () => {
    const { r } = await readersOf(
      [
        board("b1", ["select * from viajes_con_retorno"]),
        board("b2", ["select * from VIAJES"]),
        board("b3", ['select * from "viajes" join stock_diario using (dia)']),
        board("b4", ["select viajesx, xviajes from otra"]),
      ],
      [table("viajes"), table("viajes_con_retorno"), table("stock_diario")],
    );
    expect(r.readers("viajes").map((b) => b.id)).toEqual(["b2", "b3"]);
    expect(r.readers("viajes_con_retorno").map((b) => b.id)).toEqual(["b1"]);
    expect(r.readers("stock_diario")).toEqual([{ id: "b3", title: "Pizarra b3" }]);
  });

  it("ignores names in comments and strings, other connections, archived boards, queries without a node and tables not published", async () => {
    const { r } = await readersOf(
      [
        board("c1", ["select 1 -- from viajes\n", "select 'viajes' as nombre /* viajes */"]),
        board("c2", ["select * from viajes"], { connection: "pg-bodega" }),
        board("c3", ["select * from viajes"], { archived: true }),
        board("c4", [], { loose: "select * from viajes" }),
        board("c5", ["select * from paradas"]),
      ],
      [table("viajes")],
    );
    expect(r.readers("viajes")).toEqual([]);
    expect(r.readers("paradas")).toEqual([]);
  });

  it("reads again only the boards saved since, drops removed ones and follows the list order", async () => {
    const a = board("a", ["select * from viajes"]);
    const b = board("b", ["select 1"]);
    const { r, load, byId } = await readersOf([a, b], [table("viajes")]);
    expect(load).toHaveBeenCalledTimes(2);
    const changed = { ...b, updatedAt: "2026-12-13T11:00:00Z", queries: { q0: { ...b.queries.q0, statement: "select * from viajes" } } };
    byId.set("b", changed);
    const seen = vi.fn();
    r.subscribe(seen);
    await r.sync([summarize(changed), summarize(a)]);
    expect(load).toHaveBeenCalledTimes(3);
    expect(seen).toHaveBeenCalled();
    expect(r.readers("viajes").map((x) => x.id)).toEqual(["b", "a"]);
    await r.sync([summarize(changed)]);
    expect(r.readers("viajes").map((x) => x.id)).toEqual(["b"]);
    await r.sync([{ ...summarize(changed), archivedAt: "2026-12-13T12:00:00Z" }]);
    expect(r.readers("viajes")).toEqual([]);
  });

  it("gives a board the least complete quality of the tables its project queries read", async () => {
    const { r } = await readersOf(
      [board("q1", ["select * from viajes join plan using (dia)"]), board("q2", ["select * from viajes"]), board("q3", ["select * from muestra"])],
      [table("viajes"), table("plan", "example"), table("muestra", "sample")],
    );
    expect([r.boardQuality("q1"), r.boardQuality("q2"), r.boardQuality("q3")]).toEqual(["example", undefined, "sample"]);
    expect(r.publishedBy("b_prep")).toEqual(["viajes", "plan", "muestra"]);
  });
});
