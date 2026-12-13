import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kindOf } from ".";
import { OTHERS } from "./color";
import { fakeCtx } from "./fakectx";
import { AXES } from "./axes";
import { kind as histogram, type HistogramSpec } from "./histogram";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const sp = (over: Partial<HistogramSpec> = {}): HistogramSpec => ({ value: "v", series: null, label: "", unit: "", decimals: null, bins: "auto", marker: "median", cumulative: false, percent: false, ...AXES, xMin: null, xMax: null, yScale: "linear", yMin: null, yMax: null, ...over });

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 480, h: 300, body: { x: 0, y: 32, w: 480, h: 268 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over });

const hundred = Array.from({ length: 100 }, (_, i) => ({ v: String(i), g: `s${i % 8}` }));

describe("histogram spec", () => {
  it("fills defaults, refuses unknown fields and is registered", () => {
    expect(histogram.schema.safeParse({ value: "v" }).data).toEqual(sp());
    expect(histogram.schema.safeParse({ value: "v", bins: "7" }).success).toBe(false);
    expect(histogram.schema.safeParse({}).success).toBe(false);
    expect(kindOf("histogram")).toBe(histogram);
  });
});

describe("histogram cumulative", () => {
  it("adds each bin to the ones before it", () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ v: i }));
    const m = histogram.update(null, reading(rows), sp({ cumulative: true, bins: "10" }), 0);
    const counts = m.bars.all().map((b) => b.to["s:"]);
    expect(counts[0]).toBe(10);
    expect(counts.at(-1)).toBe(100);
    expect(m.y.hi).toBeGreaterThanOrEqual(100);
  });
});

describe("histogram update", () => {
  it("bins numeric text, counts every value once and keeps the statistics", () => {
    const m = histogram.update(null, reading(hundred), sp({ bins: "10" }), 0);
    const counts = m.bars.all().map((b) => b.to["s:"]);
    expect(counts.reduce((a, c) => a + c, 0)).toBe(100);
    expect(m.bars.size).toBe(10);
    expect(m.stats).toEqual({ min: 0, max: 99, mean: 49.5, median: 49.5 });
    expect(m.peak).toMatchObject({ count: 10 });
    expect(m.x.tlo).toBe(0);
    expect(m.x.thi).toBe(100);
  });

  it("stacks series and folds the small ones into Otros", () => {
    const m = histogram.update(null, reading(hundred), sp({ series: "g" }), 0);
    expect(m.keys).toHaveLength(6);
    expect(m.keys.at(-1)).toBe(OTHERS);
    expect(m.seriesCount).toBe(8);
    const all = m.bars.all().reduce((a, b) => a + m.keys.reduce((n, k) => n + b.to[`s:${k}`], 0), 0);
    expect(all).toBe(100);
  });

  it("draws one bin when every value is the same, and handles empty rows and a missing column", () => {
    const same = histogram.update(null, reading([{ v: 5 }, { v: 5 }, { v: 5 }]), sp(), 0);
    expect(same.bars.size).toBe(1);
    expect(same.peak).toMatchObject({ count: 3 });
    expect(histogram.summary(histogram.update(null, reading([], ["v"]), sp(), 0), sp())).toMatch(/sin datos/);
    expect(histogram.update(null, reading([{ x: 1 }]), sp(), 0).missing).toBe("v");
  });
});

describe("histogram summary", () => {
  it("names the count, the range, the median, the mean and the most frequent range", () => {
    const s = sp({ label: "Espera", unit: "min", bins: "10" });
    expect(histogram.summary(histogram.update(null, reading(hundred), s, 0), s)).toBe(
      "Histograma «Espera»: 100 valores de 0,0 min a 99,0 min; mediana 49,5 min, media 49,5 min; el tramo más frecuente va de 0,0 a 10,0 con 10 (10 %).",
    );
  });
});

describe("histogram draw", () => {
  it("draws every level and marker, hits the bin under the pointer and stops moving once settled", () => {
    const ctx = fakeCtx();
    for (const marker of ["median", "mean", "none"] as const) {
      const s = sp({ series: "g", marker });
      const m = histogram.update(null, reading(hundred), s, 0);
      expect(histogram.draw(ctx, m, s, frame({ t: 0.1 }))).toBe(true);
      for (const f of [frame({ lod: "far", body: { x: 0, y: 0, w: 480, h: 300 } }), frame({ px: 1.5 }), frame({ hover: { x: 240, y: 200 } })]) histogram.draw(ctx, m, s, f);
      let busy = true;
      for (let i = 0; i < 400 && busy; i++) busy = histogram.draw(ctx, m, s, frame({ t: 100 + i * 0.05, dt: 0.05 }));
      expect(busy).toBe(false);
      expect(histogram.hit(m, s, frame(), { x: 240, y: 200 })).not.toBeNull();
      expect(histogram.hit(m, s, frame(), { x: 5, y: 5 })).toBeNull();
    }
  });

  it("draws an empty reading and a missing column without throwing, and has a moving sample", () => {
    for (const r of [reading([], ["v"]), reading([{ x: 1 }])]) expect(histogram.draw(fakeCtx(), histogram.update(null, r, sp(), 0), sp(), frame())).toBe(false);
    const a = histogram.sample(0);
    expect(histogram.schema.safeParse(a.spec).success).toBe(true);
    expect(a.reading.rows[0]).not.toEqual(histogram.sample(3).reading.rows[0]);
  });
});
