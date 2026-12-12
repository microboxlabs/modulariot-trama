import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kindOf } from ".";
import { OTHERS } from "./color";
import { kind as donut, type DonutSpec } from "./donut";
import { fakeCtx } from "./fakectx";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const sp = (over: Partial<DonutSpec> = {}): DonutSpec => ({ category: "c", value: "v", label: "", unit: "", decimals: null, shape: "donut", ...over });

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 420, h: 260, body: { x: 0, y: 32, w: 420, h: 228 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over });

const rowsOf = (pairs: [string, number | string][]) => pairs.map(([c, v]) => ({ c, v }));

describe("donut spec", () => {
  it("fills defaults, refuses unknown fields and is registered", () => {
    expect(donut.schema.safeParse({ category: "c", value: "v" }).data).toEqual(sp());
    expect(donut.schema.safeParse({ category: "c", value: "v", shape: "ring" }).success).toBe(false);
    expect(donut.schema.safeParse({ value: "v" }).success).toBe(false);
    expect(kindOf("donut")).toBe(donut);
  });
});

describe("donut update", () => {
  it("sums rows per category, biggest first, and leaves out values at or below zero", () => {
    const m = donut.update(null, reading(rowsOf([["a", "10.5"], ["b", 30], ["a", 4.5], ["c", -8], ["d", 0]])), sp(), 0);
    expect([...m.parts]).toEqual([["b", 30], ["a", 15]]);
    expect(m.total).toBe(45);
    expect(m.decimals).toBe(1);
  });

  it("folds the smallest categories into Otros, added to a category of that name", () => {
    const m = donut.update(null, reading(rowsOf([[OTHERS, 100], ["a", 90], ["b", 80], ["c", 70], ["d", 60], ["e", 50], ["f", 40]])), sp(), 0);
    expect([...m.parts.keys()]).toEqual([OTHERS, "a", "b", "c", "d"]);
    expect(m.parts.get(OTHERS)).toBe(190);
    expect(m.total).toBe(490);
    expect(m.count).toBe(7);
  });

  it("keeps slices by category between readings, and handles empty rows and a missing column", () => {
    const a = donut.update(null, reading(rowsOf([["a", 1], ["b", 2]])), sp(), 1);
    const b = donut.update(a, reading(rowsOf([["b", 5], ["z", 1]])), sp(), 5);
    expect(b).toBe(a);
    expect([b.slices.get("a")!.phase, b.slices.get("b")!.phase, b.slices.get("z")!.phase]).toEqual(["exit", "update", "enter"]);
    expect(donut.summary(donut.update(null, reading([], ["c", "v"]), sp(), 0), sp())).toMatch(/sin datos/);
    expect(donut.update(null, reading([{ c: "x" }]), sp(), 0).missing).toBe("v");
  });
});

describe("donut summary", () => {
  it("names the category count, the total and the three biggest shares", () => {
    const s = sp({ label: "Atrasos", unit: "h" });
    const m = donut.update(null, reading(rowsOf([["a", 50], ["b", 30], ["c", 15], ["d", 5]])), s, 0);
    expect(donut.summary(m, s)).toBe("Dona «Atrasos»: 4 categorías, total 100 h; a 50 %, b 30 %, c 15 %.");
  });
});

describe("donut draw", () => {
  it("draws both shapes at every level and stops moving once settled", () => {
    const ctx = fakeCtx();
    for (const shape of ["donut", "pie"] as const) {
      const s = sp({ shape });
      const m = donut.update(null, reading(rowsOf([["a", 50], ["b", 30], ["c", 20]])), s, 0);
      expect(donut.draw(ctx, m, s, frame({ t: 0.1 }))).toBe(true);
      for (const f of [frame({ lod: "far", body: { x: 0, y: 0, w: 420, h: 260 } }), frame({ px: 1.5 }), frame({ w: 200, body: { x: 0, y: 32, w: 200, h: 228 }, hover: { x: 150, y: 146 } })]) donut.draw(ctx, m, s, f);
      let busy = true;
      for (let i = 0; i < 400 && busy; i++) busy = donut.draw(ctx, m, s, frame({ t: 100 + i * 0.05, dt: 0.05 }));
      expect(busy).toBe(false);
    }
  });

  it("hits a slice by its angle, a part by its line of the list, and nothing in the hole", () => {
    const s = sp();
    const m = donut.update(null, reading(rowsOf([["a", 50], ["b", 25], ["c", 25]])), s, 0);
    donut.draw(fakeCtx(), m, s, frame({ reduced: true }));
    const cx = 14 + 100;
    const cy = 32 + 14 + 100;
    expect(donut.hit(m, s, frame(), { x: cx + 80, y: cy })).toBe("a");
    expect(donut.hit(m, s, frame(), { x: cx - 80, y: cy + 10 })).toBe("b");
    expect(donut.hit(m, s, frame(), { x: cx - 80, y: cy - 10 })).toBe("c");
    expect(donut.hit(m, s, frame(), { x: cx, y: cy })).toBeNull();
    expect(donut.hit(m, s, frame(), { x: 300, y: cy - 20 })).toBe("a");
  });

  it("draws an empty reading and a missing column without throwing, and has a moving sample", () => {
    for (const r of [reading([], ["c", "v"]), reading([{ c: "x" }])]) expect(donut.draw(fakeCtx(), donut.update(null, r, sp(), 0), sp(), frame())).toBe(false);
    const a = donut.sample(0);
    expect(donut.schema.safeParse(a.spec).success).toBe(true);
    expect(a.reading.rows[0]).not.toEqual(donut.sample(3).reading.rows[0]);
  });
});
