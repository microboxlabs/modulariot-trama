import { describe, expect, it } from "vitest";
import { fakeCtx } from "./fakectx";
import { sampleReading } from "./draw";
import type { Frame } from "./types";
import { allot, kind as waffle, type WaffleSpec } from "./waffle";

const sp = (over: Partial<WaffleSpec> = {}): WaffleSpec => ({ category: "c", value: "v", label: "", unit: "", decimals: null, side: 10, order: "value", colors: "series", ...over });
const rows = (pairs: [string, number][]) => sampleReading(pairs.map(([c, v]) => ({ c, v })));
const frame = (over: Partial<Frame> = {}): Frame => ({ w: 480, h: 320, body: { x: 0, y: 28, w: 480, h: 292 }, px: 1, lod: "near", t: 10, dt: 0.016, reduced: true, hover: null, ...over });

describe("allot", () => {
  it("adds up to the grid and gives every part at least one square", () => {
    expect(allot([6700, 1200, 22, 3], 100)).toEqual([84, 14, 1, 1]);
    expect(allot([1, 1, 1], 100)).toEqual([34, 33, 33]);
    expect(allot([50, 50], 25).reduce((a, v) => a + v, 0)).toBe(25);
    expect(allot([0, 0], 100)).toEqual([0, 0]);
  });
});

describe("waffle", () => {
  it("fills the squares part by part and describes them", () => {
    const m = waffle.update(null, rows([["b", 25], ["a", 70], ["c", 5], ["a", 0], ["x", -3]]), sp(), 0);
    expect(m.parts.map((p) => [p.key, p.squares])).toEqual([["a", 70], ["b", 25], ["c", 5]]);
    expect([m.cells[0], m.cells[69], m.cells[70], m.cells[99]]).toEqual([0, 0, 1, 2]);
    expect(waffle.summary(m, sp({ label: "Uso" }))).toBe("Waffle «Uso»: a 70 % (70 cuadros), b 25 % (25 cuadros), c 5,0 % (5 cuadros); total 100, cada cuadro ≈ 1,0.");
  });

  it("keeps the order of the rows when asked and folds past five categories", () => {
    const m = waffle.update(null, rows([["b", 25], ["a", 70], ["c", 5]]), sp({ order: "data" }), 0);
    expect(m.parts.map((p) => p.key)).toEqual(["b", "a", "c"]);
    const many = waffle.update(null, rows(Array.from({ length: 9 }, (_, i) => [`k${i}`, 10 + i] as [string, number])), sp(), 0);
    expect(many.parts.map((p) => p.key).at(-1)).toBe("Otros");
    expect(many.count).toBe(9);
    expect(many.parts.reduce((a, p) => a + p.squares, 0)).toBe(100);
    const tiny = waffle.update(null, rows([["a", 9996], ["b", 4]]), sp(), 0);
    expect(waffle.summary(tiny, sp())).toContain("b < 0,1 % (1 cuadros)");
  });

  it("finds the part under the pointer in the grid and draws without error", () => {
    const s = sp();
    const m = waffle.update(null, rows([["a", 70], ["b", 30]]), s, 0);
    expect(waffle.draw(fakeCtx(), m, s, frame())).toBe(false);
    const f = frame();
    const keys = new Set<string | null>();
    for (let y = 40; y < 310; y += 12) for (let x = 14; x < 300; x += 12) keys.add(waffle.hit(m, s, f, { x, y }));
    expect(keys.has("a") && keys.has("b")).toBe(true);
    expect(waffle.summary(waffle.update(null, sampleReading([{ c: "a" }]), s, 0), s)).toContain("falta la columna «v»");
  });
});
