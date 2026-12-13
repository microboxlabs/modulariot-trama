import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emptyBoard } from "../board/document";
import { prepNode } from "../board/prep";
import { deriveRecipe } from "./recipe";
import { FILE_ROWS, LEFT_OUT, NODE_MS, simulatedPrepTransport, simulatedProjectQuery } from "./simulated";
import type { PrepUpdate } from "./types";

function recipe() {
  const doc = emptyBoard("Retornos");
  doc.id = "b_1";
  const add = (id: string, node: ReturnType<typeof prepNode>) => (doc.nodes[id] = { ...node, id });
  add("e", prepNode("source", { name: "plan", title: "Plan", origin: { type: "file" }, expects: { columns: [{ name: "sku", type: "text" }, { name: "kilos", type: "number" }] }, example: { rows: [["A", 1], ["B", 2], ["C", 3]] } }, 0, 0, 1));
  add("f", prepNode("source", { name: "viajes_tms", title: "Viajes", origin: { type: "file" } }, 0, 200, 2));
  add("p", prepNode("step", { name: "viajes_limpios", title: "Limpiar", technique: "clean", says: "", language: "sql", code: "select 1", key: ["id"] }, 400, 200, 3));
  add("t", prepNode("table", { name: "consumo", description: "" }, 400, 0, 4));
  doc.edges = { a: { id: "a", from: "f", to: "p" }, b: { id: "b", from: "e", to: "t" } };
  return deriveRecipe(doc).recipe;
}

describe("simulated prep transport", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("answers project queries on the tables it published, with their quality, and counts the day's runs", async () => {
    const t = simulatedPrepTransport();
    const r = recipe();
    expect(() => simulatedProjectQuery("select * from consumo_otro", 10)).toThrow(/no published table/);
    await t.run("p1", r, {});
    await vi.advanceTimersByTimeAsync(NODE_MS * 3);
    const all = simulatedProjectQuery("select sku, sum(kilos) as total from consumo group by sku", 10);
    expect(all).toMatchObject({ columns: ["sku", "total"], rowCount: 24, truncated: true, quality: "example" });
    expect(all.rows[0]).toEqual({ sku: "Harina", total: expect.any(Number) });
    expect(simulatedProjectQuery("select * from consumo", 1).columns).toEqual(["sku", "kilos"]);
    expect(await t.usage()).toMatchObject({ runs: 1, rowsRead: 3, bytesStored: 3 * 46 });
  });

  it("waits for a file, runs over a few seconds and invents row counts from the recipe", async () => {
    const t = simulatedPrepTransport();
    const updates: PrepUpdate[] = [];
    await t.listen((u) => updates.push(u));
    const r = recipe();
    const before = await t.state("p1", r);
    expect([before.nodes.e.status, before.nodes.f.status, before.nodes.p.status, before.nodes.t.status]).toEqual(["stale", "waiting_file", "stale", "stale"]);

    await t.run("p1", r, {});
    await vi.advanceTimersByTimeAsync(NODE_MS * 3);
    const after = updates.at(-1)!.state;
    expect(after.run).toMatchObject({ status: "done", order: ["e", "t"] });
    expect(after.nodes.t).toMatchObject({ status: "done", quality: "example", rowsIn: 3, rowsOut: 3 });
    expect(after.nodes.f.status).toBe("waiting_file");

    await t.loadFile("p1", r, "f", { path: "datos/viajes.xlsx" });
    await t.run("p1", r, {});
    await vi.advanceTimersByTimeAsync(NODE_MS * 3);
    const p = (await t.state("p1", r)).nodes.p;
    const left = Math.round(FILE_ROWS * LEFT_OUT);
    expect(p).toMatchObject({ status: "done", quality: "complete", rowsIn: FILE_ROWS, rowsOut: FILE_ROWS - left, rowsLeftOut: left });
  });

  it("answers rows and profiles with the node's columns, and lists published tables", async () => {
    const t = simulatedPrepTransport();
    const r = recipe();
    await t.run("p1", r, {});
    await vi.advanceTimersByTimeAsync(NODE_MS * 3);
    expect(await t.rows("p1", "b_1", "t", "result", 1, 10)).toEqual({
      columns: [{ name: "sku", type: "text", engineType: "VARCHAR" }, { name: "kilos", type: "number", engineType: "DOUBLE" }],
      rows: [{ sku: "B", kilos: 2 }, { sku: "C", kilos: 3 }],
      total: 3,
    });
    const profile = await t.profile("p1", "b_1", "t");
    expect(profile.map((c) => [c.name, c.type, c.bins?.length])).toEqual([["sku", "text", undefined], ["kilos", "number", 7]]);
    expect((await t.tables("p1")).map((m) => [m.name, m.rows, m.quality])).toEqual([["consumo", 3, "example"]]);
    expect(await t.tables("p2")).toEqual([]);
  });

  it("fails a SQL step that reads a name that is not one of its inputs, and stops the run there", async () => {
    const t = simulatedPrepTransport();
    const r = recipe();
    const p = r.nodes.find((n) => n.id === "p")!;
    p.spec = { ...p.spec, code: "select * from viajes" } as typeof p.spec;
    await t.loadFile("p1", r, "f", { path: "viajes.csv" });
    await t.run("p1", r, {});
    await vi.advanceTimersByTimeAsync(NODE_MS * 3);
    const s = await t.state("p1", r);
    expect(s.nodes.p).toMatchObject({ status: "error", error: { code: "unknown_input" } });
    expect(s.run?.status).toBe("error");
  });

  it("refuses a second run and cancels the running one", async () => {
    const t = simulatedPrepTransport();
    const r = recipe();
    await t.run("p1", r, {});
    await expect(t.run("p1", r, {})).rejects.toMatchObject({ code: "busy" });
    await t.cancel("p1", "b_1");
    expect((await t.state("p1", r)).run?.status).toBe("cancelled");
  });
});
