import { describe, expect, it, vi } from "vitest";
import { emptyBoard, summarize, type BoardDoc } from "../board/document";
import type { StateSource } from "../board/feed";
import { CARD, MAX_RENDERS, Miniatures, SHEET, type MiniatureDeps } from "./miniatures";
import { TableReaders } from "./readers";
import type { Manifest } from "./types";

function reader(id: string): BoardDoc {
  const doc = emptyBoard(`Pizarra ${id}`);
  doc.id = id;
  doc.updatedAt = "2026-12-13T10:00:00Z";
  doc.queries.p = { connectionId: "proyecto", kind: "SQL", statement: "select * from stock_diario", parameters: [], refresh: { everySeconds: 60 } };
  doc.queries.o = { connectionId: "pg-bodega", kind: "SQL", statement: "select * from bodegas", parameters: [], refresh: { everySeconds: 30 } };
  doc.nodes.np = { id: "np", kind: "query", queryId: "p", x: 0, y: 0, w: 280, h: 56, z: 1, spec: {} };
  doc.nodes.no = { id: "no", kind: "query", queryId: "o", x: 0, y: 100, w: 280, h: 56, z: 2, spec: {} };
  return doc;
}

const manifest = (quality: Manifest["quality"]): Manifest => ({
  name: "stock_diario", description: "", board: "b_prep", node: "t", columns: [], rows: 10, bytes: 0, quality, recipe: "", publishedAt: "", checks: [],
});

const settle = () => new Promise((r) => setTimeout(r, 0));

async function setup(ids: string[], opts: { hold?: boolean } = {}) {
  const docs = new Map(ids.map((id) => [id, reader(id)]));
  const readers = new TableReaders(async (id) => docs.get(id)!);
  await readers.sync(ids.map((id) => summarize(docs.get(id)!)));
  let quality: Manifest["quality"] = "example";
  let rows = 1;
  let theme = "day";
  const drawn: { board: string; rows: StateSource }[] = [];
  const waiting: (() => void)[] = [];
  const deps: MiniatureDeps = {
    readers,
    tables: async () => [manifest(quality)],
    read: vi.fn(async () => ({ key: "o", status: "vivo" as const, paused: false, everySeconds: 30, origin: "cache" as const, reading: { columns: ["b"], rows: [{ b: "Bodega 1" }], at: "", rowCount: 1, truncated: false } })),
    runProject: vi.fn(async () => ({ columns: ["n"], rows: Array.from({ length: rows }, (_, n) => ({ n })), rowCount: rows, truncated: false })),
    draw: vi.fn(async (doc, r, sizes) => {
      if (opts.hold) await new Promise<void>((go) => waiting.push(go));
      drawn.push({ board: doc.id, rows: r });
      return sizes.map((s: { w: number; h: number }) => ({ board: doc.id, theme, ...s }) as unknown as CanvasImageSource);
    }),
    theme: () => theme,
  };
  const m = new Miniatures(deps);
  await m.loadTables();
  return { m, deps, drawn, waiting, setQuality: (q: Manifest["quality"]) => (quality = q), setRows: (n: number) => (rows = n), setTheme: (t: string) => (theme = t) };
}

describe("Miniatures", () => {
  it("draws a picture outside the caller and gives none until it is ready", async () => {
    const { m, drawn } = await setup(["r1"]);
    expect(m.looks("stock_diario", CARD)).toEqual([{ id: "r1", title: "Pizarra r1", picture: null, quality: "example" }]);
    await settle();
    expect(drawn).toHaveLength(1);
    expect(m.picture("r1", CARD)).toMatchObject({ board: "r1", w: 64, h: 40 });
    expect(m.picture("r1", SHEET)).toMatchObject({ board: "r1", w: 200, h: 120 });
    m.picture("r1", CARD);
    await settle();
    expect(drawn).toHaveLength(1);
  });

  it("runs the board's project queries and takes the last rows of the others, with the quality of the tables read", async () => {
    const { m, deps, drawn } = await setup(["r1"]);
    m.picture("r1", CARD);
    await settle();
    expect(deps.runProject).toHaveBeenCalledTimes(1);
    expect(deps.read).toHaveBeenCalledTimes(1);
    const rows = drawn[0].rows;
    expect(rows.state("p")?.reading).toMatchObject({ columns: ["n"], quality: "example" });
    expect(rows.state("o")?.reading?.rows).toEqual([{ b: "Bodega 1" }]);
  });

  it("draws the readers of the tables a run published again, with the new rows", async () => {
    const t = await setup(["r1", "r2"]);
    t.m.picture("r1", CARD);
    t.m.picture("r2", CARD);
    await settle();
    expect(t.drawn).toHaveLength(2);
    const before = t.m.picture("r1", CARD);
    t.setRows(3);
    t.setQuality("complete");
    const changed = vi.fn();
    t.m.subscribe(changed);
    await t.m.published("b_prep");
    expect(changed).toHaveBeenCalled();
    expect(t.m.picture("r1", CARD)).toBe(before);
    t.m.picture("r2", CARD);
    await settle();
    expect(t.drawn).toHaveLength(4);
    expect(t.drawn[2].rows.state("p")?.reading?.rows).toHaveLength(3);
    expect(t.drawn[2].rows.state("p")?.reading?.quality).toBeUndefined();
    expect(t.m.looks("stock_diario", CARD)[0].quality).toBeUndefined();
    await t.m.published("another_board");
    t.m.picture("r1", CARD);
    await settle();
    expect(t.drawn).toHaveLength(4);
  });

  it("draws again in the other theme", async () => {
    const t = await setup(["r1"]);
    t.m.picture("r1", CARD);
    await settle();
    t.setTheme("night");
    t.m.themeChanged();
    t.m.picture("r1", CARD);
    await settle();
    expect(t.m.picture("r1", CARD)).toMatchObject({ theme: "night" });
  });

  it("draws at most MAX_RENDERS boards at once", async () => {
    const t = await setup(["a", "b", "c", "d"], { hold: true });
    for (const id of ["a", "b", "c", "d"]) t.m.picture(id, CARD);
    await settle();
    expect(t.deps.draw).toHaveBeenCalledTimes(MAX_RENDERS);
    t.waiting.shift()!();
    await settle();
    await settle();
    expect(t.deps.draw).toHaveBeenCalledTimes(MAX_RENDERS + 1);
    while (t.waiting.length) {
      t.waiting.shift()!();
      await settle();
      await settle();
    }
    expect(t.drawn.map((d) => d.board).sort()).toEqual(["a", "b", "c", "d"]);
  });
});
