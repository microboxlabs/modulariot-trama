import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { LINEAR, numberDomain, numberScale } from "./axes";
import { kind as bars } from "./bars";
import { fakeCtx } from "./fakectx";
import { kind as histogram } from "./histogram";
import { kind as scatter } from "./scatter";
import { kind as timeseries } from "./timeseries";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[]): Reading => ({ columns: Object.keys(rows[0] ?? {}), rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });
const frame: Frame = { w: 480, h: 360, body: { x: 0, y: 32, w: 480, h: 328 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null };

describe("declared scales of an axis of numbers", () => {
  it("puts the declared limits in place of the kind's own ends", () => {
    expect(numberDomain(LINEAR, [0, 80], [])).toEqual([0, 80]);
    expect(numberDomain({ scale: "linear", min: 10, max: 200 }, [0, 80], [])).toEqual([10, 200]);
    expect(numberDomain({ scale: "linear", min: 100, max: 50 }, [0, 80], [])).toEqual([100, 101]);
    expect(numberDomain({ scale: "linear", min: null, max: 50 }, [100, 200], [])).toEqual([-50, 50]);
    expect(numberDomain({ scale: "log", min: 1, max: 1000 }, [0, 1], [0, -2])).toEqual([0, 3]);
  });

  it("measures a log axis in powers of ten, from the one under the smallest value when it draws from zero", () => {
    expect(numberDomain({ scale: "log", min: null, max: 10_000 }, [0, 1000], [0, 20, 1000])).toEqual([1, 4]);
    const [lo, hi] = numberDomain({ scale: "log", min: null, max: null }, [10, 1000], [10, 1000]);
    expect(lo).toBeCloseTo(0.88);
    expect(hi).toBeCloseTo(3.12);
    expect(numberDomain({ scale: "log", min: -5, max: null }, [0, 1], [-3, 0])).toEqual([0, 1]);
    const at = numberScale("log", 1, 4, [0, 300]);
    expect([at(10), at(100), at(0), at(-2)]).toEqual([0, 100, 0, 0]);
  });
});

describe("kinds with declared scales", () => {
  it("scatter takes a log scale and limits on both axes", () => {
    const rows = [{ a: 1, b: 10 }, { a: 100, b: 1000 }, { a: 10_000, b: 50 }];
    const spec = scatter.schema.parse({ x: "a", y: "b", xScale: "log", yMin: 0, yMax: 2000, trend: true });
    const m = scatter.update(null, reading(rows), spec, 0);
    expect(m.x.thi).toBeLessThan(5);
    expect([m.y.tlo, m.y.thi]).toEqual([0, 2000]);
    const ctx = fakeCtx();
    const seen: string[] = [];
    ctx.fillText = (text: string) => void seen.push(text);
    scatter.draw(ctx, m, spec, frame);
    expect(seen).toEqual(expect.arrayContaining(["1", "100", "10.000"]));
  });

  it("bars apply the scale to the axis of the values, whichever way they run", () => {
    const rows = [{ c: "a", v: 5 }, { c: "b", v: 5000 }];
    const vertical = bars.schema.parse({ category: "c", value: "v", yScale: "log", xMax: 9 });
    expect(bars.update(null, reading(rows), vertical, 0).v.tlo).toBe(0);
    expect(bars.update(null, reading(rows), vertical, 0).v.thi).toBeLessThan(4);
    const flat = bars.schema.parse({ category: "c", value: "v", orientation: "horizontal", yScale: "log", xMax: 9000 });
    expect(bars.update(null, reading(rows), flat, 0).v.thi).toBe(9000);
    const shares = bars.schema.parse({ category: "c", value: "v", mode: "expand", yScale: "log", yMax: 7 });
    expect(bars.update(null, reading(rows), shares, 0).v.thi).toBeLessThanOrEqual(1.1);
    const percent = bars.schema.parse({ category: "c", value: "v", yScale: "log", percent: true });
    const ctx = fakeCtx();
    const seen: string[] = [];
    ctx.fillText = (text: string) => void seen.push(text);
    bars.draw(ctx, bars.update(null, reading([{ c: "a", v: 0.01 }, { c: "b", v: 1 }]), percent, 0), percent, frame);
    expect(seen.filter((t) => t.endsWith(" %")).length).toBeGreaterThan(1);
  });

  it("histogram bins only the rows inside the limits and counts on a log axis", () => {
    const rows = [...Array.from({ length: 50 }, (_, i) => ({ v: i % 10 })), { v: 500 }];
    const spec = histogram.schema.parse({ value: "v", xMax: 10, yScale: "log" });
    const m = histogram.update(null, reading(rows), spec, 0);
    expect(m.x.thi).toBeLessThanOrEqual(10);
    expect(m.count).toBe(51);
    expect(m.y.tlo).toBe(-1);
    histogram.draw(fakeCtx(), m, spec, frame);
    const under = histogram.update(null, reading([{ v: 0 }, { v: 0 }]), histogram.schema.parse({ value: "v", xMin: 20 }), 0);
    expect(under.peak).toBeNull();
    const one = histogram.update(null, reading([{ v: 1 }, { v: 2 }]), histogram.schema.parse({ value: "v", xMin: 1, xMax: 1 }), 0);
    expect(one.peak?.count).toBe(1);
  });

  it("timeseries takes a log scale and limits on the vertical axis", () => {
    const rows = [1, 10, 100, 1000].map((v, i) => ({ ts: `2026-11-29T10:0${i}:00Z`, v }));
    const log = timeseries.schema.parse({ time: "ts", value: "v", yScale: "log" });
    const m = timeseries.update(null, reading(rows), log, 0);
    expect(m.y.thi).toBeLessThan(3.5);
    timeseries.draw(fakeCtx(), m, log, frame);
    const gap = timeseries.update(null, reading([{ ts: "2026-11-29T10:00:00Z", v: 1 }, { ts: "2026-11-29T10:01:00Z", v: -1 }, { ts: "2026-11-29T10:02:00Z", v: 10 }]), log, 0);
    expect(gap.series[0].points.map((p) => p.v)).toEqual([1, null, 10]);
    const fixed = timeseries.schema.parse({ time: "ts", value: "v", yMin: -50, yMax: 5000 });
    const f = timeseries.update(null, reading(rows), fixed, 0);
    expect([f.y.tlo, f.y.thi]).toEqual([-50, 5000]);
  });
});
