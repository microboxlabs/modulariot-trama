import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kindOf } from ".";
import { AXES, SCALES } from "./axes";
import { OTHERS } from "./color";
import { fakeCtx } from "./fakectx";
import { kind as plot } from "./plot";
import type { Shape } from "./plot.data";
import { arrow, box, candle, cells, density, hexbin } from "./plot.presets";
import type { PlotSpec } from "./plot.schema";
import type { Frame } from "./types";
import { THEME } from "../../theme";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-12-12T10:00:00Z", rowCount: rows.length, truncated: false });
const parse = (raw: unknown) => plot.schema.parse(raw);
const sp = (marks: unknown[], over: Partial<PlotSpec> = {}): PlotSpec => parse({ marks, ...over });
const frame: Frame = { w: 560, h: 340, body: { x: 0, y: 32, w: 560, h: 308 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: true, hover: null };
const rects = (layer: Shape[]) => layer.filter((s) => s.kind === "rect");

const sales = [
  { mes: "ene", canal: "web", ventas: 10, meta: 12 },
  { mes: "ene", canal: "tienda", ventas: 30, meta: 12 },
  { mes: "feb", canal: "web", ventas: 20, meta: 45 },
  { mes: "feb", canal: "tienda", ventas: 5, meta: 45 },
];

describe("plot spec", () => {
  it("fills defaults, refuses unknown fields and is registered", () => {
    expect(parse({})).toEqual({ marks: [], label: "", facet: null, sort: "data", colors: "series", ...AXES, ...SCALES });
    expect(parse({ marks: [{ type: "bar", x: "a", y: "b" }] }).marks[0]).toEqual({ type: "bar", x: "a", y: "b", series: null, stack: true, orientation: "vertical", base: null, width: 1, label: "none", order: "value" });
    expect(plot.schema.safeParse({ marks: [{ type: "bar", x: "a", y: "b", color: "red" }] }).success).toBe(false);
    expect(plot.schema.safeParse({ marks: [{ type: "pie", x: "a", y: "b" }] }).success).toBe(false);
    expect(kindOf("plot")).toBe(plot);
  });

  it("takes a rule with x or y, one of them", () => {
    expect(plot.schema.safeParse({ marks: [{ type: "rule", y: 3 }] }).success).toBe(true);
    expect(plot.schema.safeParse({ marks: [{ type: "rule" }] }).success).toBe(false);
    expect(plot.schema.safeParse({ marks: [{ type: "rule", x: 1, y: 3 }] }).success).toBe(false);
  });
});

describe("plot update", () => {
  it("puts bars and a line on the same categories and one value axis", () => {
    const s = sp([{ type: "bar", x: "mes", y: "ventas" }, { type: "line", x: "mes", y: "meta" }]);
    const m = plot.update(null, reading(sales), s, 0);
    expect(m.x.type).toBe("band");
    expect(m.x.labels).toEqual(["ene", "feb"]);
    expect(rects(m.layers[0]).map((r) => [r.v0, r.v1])).toEqual([[0, 40], [0, 25]]);
    const line = m.layers[1][0];
    expect(line.kind === "path" && line.points).toEqual([[0.5, 12], [0.5, 12], [1.5, 45], [1.5, 45]]);
    expect(m.y.glide.thi).toBeGreaterThanOrEqual(45);
    expect(m.y.zero).toBe(true);
    expect(m.legend).toEqual(["ventas", "meta"]);
  });

  it("stacks the series of a bar, or sets them side by side", () => {
    const stacked = plot.update(null, reading(sales), sp([{ type: "bar", x: "mes", y: "ventas", series: "canal" }]), 0);
    expect(rects(stacked.layers[0]).map((r) => [r.color, r.v0, r.v1])).toEqual([["tienda", 0, 30], ["web", 30, 40], ["tienda", 0, 5], ["web", 5, 25]]);
    const grouped = plot.update(null, reading(sales), sp([{ type: "bar", x: "mes", y: "ventas", series: "canal", stack: false }]), 0);
    const [a, b] = rects(grouped.layers[0]);
    expect([a.v0, b.v0]).toEqual([0, 0]);
    expect(b.a0).toBeGreaterThan(a.a1);
    expect(grouped.legend).toEqual(["tienda", "web"]);
  });

  it("names the category with the biggest total for stacked bars and the tallest bar for grouped ones", () => {
    const stacked = sp([{ type: "bar", x: "mes", y: "ventas", series: "canal" }]);
    expect(plot.summary(plot.update(null, reading(sales), stacked, 0), stacked)).toContain("mayor ene 40");
    const grouped = sp([{ type: "bar", x: "mes", y: "ventas", series: "canal", stack: false }]);
    expect(plot.summary(plot.update(null, reading(sales), grouped, 0), grouped)).toContain("mayor ene (tienda) 30");
  });

  it("orders the categories by the bars' totals when asked", () => {
    const m = plot.update(null, reading(sales), sp([{ type: "bar", x: "ventas", y: "mes", orientation: "horizontal" }], { sort: "value" }), 0);
    expect(m.y.type).toBe("band");
    expect(m.y.labels).toEqual(["ene", "feb"]);
    const flipped = plot.update(null, reading([...sales, { mes: "feb", canal: "web", ventas: 90, meta: 0 }]), sp([{ type: "bar", x: "ventas", y: "mes", orientation: "horizontal" }], { sort: "value" }), 0);
    expect(flipped.y.labels).toEqual(["feb", "ene"]);
    expect(rects(flipped.layers[0])[0].horizontal).toBe(true);
    const withTicks = plot.update(null, reading(sales), sp([{ type: "bar", x: "ventas", y: "mes", orientation: "horizontal" }, { type: "tick", x: "meta", y: "mes" }]), 0);
    expect(withTicks.legend).toEqual(["ventas", "meta"]);
  });

  it("names date categories by their period and keeps them in time order", () => {
    const rows = [{ d: "2026-03-01", v: 3 }, { d: "2026-01-01", v: 1 }, { d: "2026-02-01", v: 2 }];
    const m = plot.update(null, reading(rows), sp([{ type: "bar", x: "d", y: "v" }], { sort: "value" }), 0);
    expect(m.x.labels).toEqual(["ene 26", "feb 26", "mar 26"]);
  });

  it("counts rows per range for a bins mark", () => {
    const rows = [1, 2, 2, 3, 3, 3, 9].map((v) => ({ v }));
    const m = plot.update(null, reading(rows), sp([{ type: "bins", x: "v", count: "10" }]), 0);
    expect(m.x.type).toBe("linear");
    expect(rects(m.layers[0]).reduce((a, r) => a + r.v1 - r.v0, 0)).toBe(7);
    expect(plot.summary(m, sp([{ type: "bins", x: "v" }]))).toContain("7 filas");
  });

  it("uses a time axis for lines over dates and a number axis for dots", () => {
    const rows = [{ t: "2026-12-01T10:00:00Z", v: 1, w: 2 }, { t: "2026-12-01T11:00:00Z", v: 3, w: 4 }];
    expect(plot.update(null, reading(rows), sp([{ type: "line", x: "t", y: "v" }]), 0).x.type).toBe("time");
    const dots = plot.update(null, reading(rows), sp([{ type: "dot", x: "v", y: "w", size: "w" }]), 0);
    expect([dots.x.type, dots.y.type, dots.maxSize]).toEqual(["linear", "linear", 4]);
    expect(dots.legend).toEqual([]);
  });

  it("stacks areas at each position", () => {
    const rows = [{ x: 1, s: "a", v: 2 }, { x: 1, s: "b", v: 3 }, { x: 2, s: "a", v: 1 }, { x: 2, s: "b", v: 1 }];
    const m = plot.update(null, reading(rows), sp([{ type: "area", x: "x", y: "v", series: "s" }]), 0);
    const tops = m.layers[0].map((sh) => sh.kind === "area" && sh.points.map((p) => [p[1], p[2]]));
    expect(tops).toEqual([[[0, 2], [0, 1]], [[2, 5], [1, 2]]]);
  });

  it("stacks areas whose series have rows at different positions", () => {
    const rows = [{ x: 0, s: "a", v: 2 }, { x: 2, s: "a", v: 4 }, { x: 1, s: "b", v: 10 }, { x: 3, s: "b", v: 10 }];
    const m = plot.update(null, reading(rows), sp([{ type: "area", x: "x", y: "v", series: "s" }]), 0);
    const [a, b] = m.layers[0].map((sh) => (sh.kind === "area" ? sh.points : []));
    expect(a).toEqual([[0, 0, 2], [1, 0, 3], [2, 0, 4], [3, 0, 4]]);
    expect(b).toEqual([[0, 2, 12], [1, 3, 13], [2, 4, 14], [3, 4, 14]]);
    expect(m.layers[0].map((sh) => sh.kind === "area" && sh.tips.filter(Boolean).length)).toEqual([2, 2]);
  });

  it("moves a bar to its new value, grows a new one from its base and drops one that left", () => {
    const one = (v: number, extra: Record<string, unknown>[] = []) => reading([{ mes: "ene", ventas: v }, ...extra]);
    const spec = sp([{ type: "bar", x: "mes", y: "ventas" }]);
    const m = plot.update(null, one(10, [{ mes: "feb", ventas: 4 }]), spec, 0);
    const at = (t: number) => {
      m.motion.step({ t, reduced: false });
      return [...m.motion.drawn({ t, reduced: false })].map((d) => [d.shape.kind === "rect" && d.shape.tip.title, d.shape.kind === "rect" && d.shape.v1, d.alpha]);
    };
    expect(at(0)).toEqual([["ene", 10, 1], ["feb", 4, 1]]);
    plot.update(m, one(30, [{ mes: "mar", ventas: 8 }]), spec, 10);
    const mid = at(10.375);
    expect(mid[0]).toEqual(["ene", 20, 1]);
    expect(mid[1][1]).toBeGreaterThan(0);
    expect(mid[1][1]).toBeLessThan(8);
    expect(mid).toHaveLength(2);
    expect(at(11)).toEqual([["ene", 30, 1], ["mar", 8, 1]]);
  });

  it("moves a line where both readings have the position", () => {
    const spec = sp([{ type: "line", x: "x", y: "v" }]);
    const m = plot.update(null, reading([{ x: 0, v: 0 }, { x: 1, v: 10 }]), spec, 0);
    plot.update(m, reading([{ x: 1, v: 20 }, { x: 2, v: 7 }]), spec, 10);
    const [mid] = [...m.motion.drawn({ t: 10.2, reduced: false })];
    const ys = mid.shape.kind === "path" ? mid.shape.points.map((p) => p[1]) : [];
    expect(ys[0]).toBeGreaterThan(10);
    expect(ys[0]).toBeLessThan(20);
    expect(ys[1]).toBe(7);
    const [done] = [...m.motion.drawn({ t: 10.2, reduced: true })];
    expect(done.shape).toBe(m.layers[0][0]);
  });

  it("moves a dot to its new place and grows a bar added to a category from its base", () => {
    const dots = sp([{ type: "dot", x: "x", y: "v" }]);
    const d = plot.update(null, reading([{ x: 1, v: 10 }]), dots, 0);
    plot.update(d, reading([{ x: 1, v: 20 }]), dots, 10);
    d.motion.step({ t: 10.375, reduced: false });
    const [dot] = [...d.motion.drawn({ t: 10.375, reduced: false })];
    expect(dot).toMatchObject({ alpha: 1, shape: { kind: "dot", y: 15 } });

    const bars = sp([{ type: "bar", x: "mes", y: "ventas", series: "canal" }]);
    const b = plot.update(null, reading([{ mes: "ene", canal: "a", ventas: 10 }]), bars, 0);
    plot.update(b, reading([{ mes: "ene", canal: "a", ventas: 10 }, { mes: "ene", canal: "b", ventas: 6 }]), bars, 10);
    b.motion.step({ t: 10.1, reduced: false });
    const added = [...b.motion.drawn({ t: 10.1, reduced: false })][1].shape;
    expect(added.kind === "rect" && added.v0).toBe(10);
    expect(added.kind === "rect" && added.v1).toBeLessThan(16);
  });

  it("starts a second move of a line from where it is, and does not move it when the categories change", () => {
    const spec = sp([{ type: "line", x: "x", y: "v" }]);
    const yAt = (m: ReturnType<typeof plot.update>, t: number) => {
      const [d] = [...m.motion.drawn({ t, reduced: false })];
      return d.shape.kind === "path" ? d.shape.points[0][1] : null;
    };
    const m = plot.update(null, reading([{ x: 0, v: 0 }, { x: 1, v: 0 }]), spec, 0);
    plot.update(m, reading([{ x: 0, v: 10 }, { x: 1, v: 0 }]), spec, 10);
    const before = yAt(m, 10.2)!;
    plot.update(m, reading([{ x: 0, v: 20 }, { x: 1, v: 0 }]), spec, 10.2);
    expect(yAt(m, 10.2)).toBeCloseTo(before);

    const c = plot.update(null, reading([{ x: "A", v: 1 }, { x: "B", v: 5 }]), spec, 0);
    plot.update(c, reading([{ x: "B", v: 5 }, { x: "C", v: 9 }]), spec, 10);
    expect(yAt(c, 10.1)).toBe(5);
  });

  it("moves a line whose positions shifted from the height the last reading had there", () => {
    const spec = sp([{ type: "line", x: "x", y: "v" }]);
    const m = plot.update(null, reading([{ x: 0, v: 0 }, { x: 2, v: 20 }]), spec, 0);
    plot.update(m, reading([{ x: 1, v: 50 }, { x: 3, v: 7 }]), spec, 10);
    const ys = (t: number) => {
      const [d] = [...m.motion.drawn({ t, reduced: false })];
      return d.shape.kind === "path" ? d.shape.points.map((p) => p[1]) : [];
    };
    expect(ys(10)).toEqual([10, 7]);
    expect(ys(11)).toEqual([50, 7]);
  });

  it("scrolls a time axis that advanced at constant speed over the time between readings", () => {
    const spec = sp([{ type: "line", x: "ts", y: "v" }]);
    const at = (s: number) => reading([0, 60].map((d) => ({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, s + d)).toISOString(), v: 1 })));
    const m = plot.update(null, at(0), spec, 0);
    const start = m.x.glide.lo;
    plot.update(m, at(10), spec, 10);
    for (let i = 0; i < 5; i++) m.x.glide.step({ dt: 1, reduced: false });
    expect(m.x.glide.lo - start).toBeCloseTo(5000);
    for (let i = 0; i < 5; i++) m.x.glide.step({ dt: 1, reduced: false });
    expect(m.x.glide.lo - start).toBeCloseTo(10000);
    plot.update(m, at(20), spec, 20);
    m.x.glide.step({ dt: 0, t: 20, reduced: false });
    m.x.glide.step({ dt: 0.05, t: 25, reduced: false });
    expect(m.x.glide.lo - start).toBeCloseTo(15000);
  });

  it("keeps the older points of a line while its time axis scrolls past them", () => {
    const spec = sp([{ type: "line", x: "ts", y: "v" }]);
    const at = (s: number) => reading([0, 10, 20].map((d) => ({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, s + d)).toISOString(), v: s + d })));
    const m = plot.update(null, at(0), spec, 0);
    const ys = () => (m.layers[0][0].kind === "path" ? m.layers[0][0].points.map((p) => p[1]) : []);
    plot.update(m, at(10), spec, 10);
    expect(ys()).toEqual([0, 10, 20, 30]);
    for (let i = 0; i < 10; i++) m.x.glide.step({ dt: 1, reduced: false });
    plot.update(m, at(20), spec, 20);
    expect(ys()).toEqual([0, 10, 20, 30, 40]);
    for (let i = 0; i < 10; i++) m.x.glide.step({ dt: 1, reduced: false });
    plot.update(m, at(30), spec, 30);
    expect(ys()).toEqual([10, 20, 30, 40, 50]);
  });

  it("puts an axis of numbers on a log scale: values by their power of ten, zero and less at the power under the smallest", () => {
    const rows = [{ x: 1, v: 100 }, { x: 2, v: 1000 }, { x: 3, v: 0 }];
    const dots = plot.update(null, reading(rows), sp([{ type: "dot", x: "x", y: "v" }], { yScale: "log" }), 0);
    expect(dots.y.type).toBe("log");
    expect(dots.layers[0].map((sh) => sh.kind === "dot" && sh.y)).toEqual([2, 3]);
    const bars = plot.update(null, reading([{ c: "a", v: 100 }, { c: "b", v: 5000 }]), sp([{ type: "bar", x: "c", y: "v" }], { yScale: "log" }), 0);
    expect(rects(bars.layers[0]).map((sh) => sh.kind === "rect" && [sh.v0, sh.v1])).toEqual([[1, 2], [1, Math.log10(5000)]]);
    expect(bars.y.glide.tlo).toBe(1);
    expect(plot.summary(bars, sp([{ type: "bar", x: "c", y: "v" }], { yScale: "log" }))).toContain("eje vertical logarítmico de 10 a");
    const text = plot.update(null, reading(rows), sp([{ type: "dot", x: "x", y: "v" }], { xScale: "log" }), 0);
    expect(text.x.type).toBe("log");
    const ctx = fakeCtx();
    const seen: string[] = [];
    ctx.fillText = (t: string) => void seen.push(t);
    plot.draw(ctx, bars, sp([{ type: "bar", x: "c", y: "v" }], { yScale: "log" }), frame);
    expect(seen).toEqual(expect.arrayContaining(["100", "1.000"]));
  });

  it("takes the declared limits of an axis of numbers in place of its own ends", () => {
    const rows = [{ x: 1, v: 10 }, { x: 2, v: 30 }];
    const marks = [{ type: "dot", x: "x", y: "v" }];
    const m = plot.update(null, reading(rows), sp(marks, { yMin: 0, yMax: 100, xMax: 5 }), 0);
    expect([m.y.glide.tlo, m.y.glide.thi, m.x.glide.thi]).toEqual([0, 100, 5]);
    const log = plot.update(null, reading(rows), sp(marks, { yScale: "log", yMin: 1, yMax: 1000 }), 0);
    expect([log.y.glide.tlo, log.y.glide.thi]).toEqual([0, 3]);
    const cats = plot.update(null, reading([{ c: "a", v: 1 }]), sp([{ type: "bar", x: "c", y: "v" }], { xMin: 3 }), 0);
    expect(cats.x.glide.tlo).toBe(0);
  });

  it("gives the colour of a series that left to the next new one and keeps the others", () => {
    const spec = sp([{ type: "line", x: "x", y: "v", series: "s" }]);
    const rows = (names: string[]) => reading(names.map((s, i) => ({ x: i, s, v: i })));
    const m = plot.update(null, rows(["a", "b"]), spec, 0);
    const b = m.colors.color("b");
    plot.update(m, rows(["b"]), spec, 1);
    plot.update(m, rows(["b", "c"]), spec, 2);
    expect(m.colors.color("b")).toBe(b);
    expect(m.colors.slot("c")).toBe(0);
  });

  it("draws a text that sits on a dot above it", () => {
    const rows = [{ x: 1, y: 2, n: "a" }, { x: 3, y: 4, n: "b" }];
    const spec = sp([{ type: "dot", x: "x", y: "y" }, { type: "text", x: "x", y: "y", text: "n" }, { type: "text", x: "y", y: "x", text: "n" }]);
    const m = plot.update(null, reading(rows), spec, 0);
    expect(m.layers[1].map((sh) => sh.kind === "text" && sh.dot)).toEqual([0, 0]);
    expect(m.layers[2].map((sh) => sh.kind === "text" && sh.dot)).toEqual([null, null]);
    const dots: number[] = [];
    const texts = new Map<string, number>();
    const ctx = fakeCtx();
    ctx.arc = (_x: number, y: number) => void dots.push(y);
    ctx.fillText = (text: string, _x: number, y: number) => void (texts.has(text) || texts.set(text, y));
    plot.draw(ctx, m, spec, frame);
    expect(texts.get("a")).toBeLessThan(dots[0] - 2);
  });

  it("draws a box per category from its quartiles, with a dot for a row far from the box", () => {
    const rows = [1, 2, 3, 4, 5, 6, 7, 8, 30].map((v) => ({ c: "a", v }));
    const spec = sp([{ type: "box", x: "c", y: "v" }]);
    const m = plot.update(null, reading(rows), spec, 0);
    const [box, far] = m.layers[0];
    expect(box).toMatchObject({ kind: "box", horizontal: false, lo: 1, q1: 3, mid: 5, q3: 7, hi: 8 });
    expect(far).toMatchObject({ kind: "dot", y: 30 });
    expect([m.x.type, m.y.type]).toEqual(["band", "linear"]);
    expect(m.y.glide.thi).toBeGreaterThanOrEqual(30);
    expect(plot.summary(m, spec)).toContain("cajas de v por c (1 categorías)");
    const flat = plot.update(null, reading(rows), sp([{ type: "box", x: "v", y: "c", orientation: "horizontal" }]), 0);
    expect([flat.x.type, flat.y.type]).toEqual(["linear", "band"]);
    plot.draw(fakeCtx(), m, spec, { ...frame, hover: { x: 280, y: 200 } });
  });

  it("draws an arrow per row between two points and moves it with the reading", () => {
    const spec = sp([{ type: "arrow", x: "x1", y: "y1", x2: "x2", y2: "y2" }]);
    const m = plot.update(null, reading([{ x1: 0, y1: 0, x2: 10, y2: 5 }]), spec, 0);
    expect(m.layers[0][0]).toMatchObject({ kind: "arrow", x: 0, y: 0, x2: 10, y2: 5 });
    expect(m.x.glide.thi).toBeGreaterThanOrEqual(10);
    plot.update(m, reading([{ x1: 0, y1: 0, x2: 20, y2: 5 }]), spec, 10);
    m.motion.step({ t: 10.375, reduced: false });
    const [mid] = m.motion.layersAt({ t: 10.375, reduced: false })[0];
    expect(mid).toMatchObject({ kind: "arrow", x2: 15 });
    plot.draw(fakeCtx(), m, spec, frame);
    expect(plot.schema.safeParse({ marks: [{ type: "arrow", x: "a", y: "b" }] }).success).toBe(false);
  });

  it("draws a candle per period from its open, close, high and low", () => {
    const day = (d: number) => `2026-12-0${d}`;
    const rows = [{ d: day(1), o: 10, c: 14, h: 15, l: 9 }, { d: day(2), o: 14, c: 11, h: 16, l: 10 }];
    const spec = sp([{ type: "candle", x: "d", open: "o", close: "c", high: "h", low: "l" }]);
    const m = plot.update(null, reading(rows), spec, 0);
    expect(m.x.type).toBe("time");
    expect(m.layers[0]).toMatchObject([{ kind: "box", tone: "up", lo: 9, q1: 10, q3: 14, hi: 15 }, { kind: "box", tone: "down", lo: 10, q1: 11, q3: 14, hi: 16 }]);
    const [first] = m.layers[0];
    expect(first.kind === "box" && first.a1 - first.a0).toBeCloseTo(86_400_000 * 0.64);
    expect(m.legend).toEqual([]);
    expect(plot.summary(m, spec)).toContain("velas de c según d (2 períodos, 1 cierran al alza)");
    expect(plot.update(null, reading(rows, ["d", "o", "c", "h"]), spec, 0).missing).toBe("l");
    plot.draw(fakeCtx(), m, spec, frame);
  });

  it("draws one panel per value of the facet column on the same axes and colours", () => {
    const rows = [
      { zona: "norte", mes: "ene", canal: "web", v: 10 },
      { zona: "norte", mes: "feb", canal: "tienda", v: 20 },
      { zona: "sur", mes: "feb", canal: "web", v: 80 },
    ];
    const spec = sp([{ type: "bar", x: "mes", y: "v", series: "canal" }], { facet: "zona" });
    const m = plot.update(null, reading(rows), spec, 0);
    expect(m.panels.map((p) => p.name)).toEqual(["norte", "sur"]);
    const [norte, sur] = m.panels.map((p) => p.model);
    expect(norte.x.labels).toEqual(["ene", "feb"]);
    expect(sur.x.labels).toEqual(["ene", "feb"]);
    expect(norte.y.glide.thi).toBe(sur.y.glide.thi);
    expect(norte.y.glide.thi).toBeGreaterThanOrEqual(80);
    expect(m.legend).toEqual(["web", "tienda"]);
    expect(norte.legend).toEqual([]);
    expect(norte.colors).toBe(m.colors);
    expect(plot.summary(m, spec)).toContain("2 paneles por zona (norte, sur) con los mismos ejes");
    const again = plot.update(m, reading(rows), spec, 10);
    expect(again.panels[0].model).toBe(norte);
    plot.draw(fakeCtx(), m, spec, { ...frame, hover: { x: 100, y: 200 } });
    expect(plot.update(m, reading(rows), sp([{ type: "bar", x: "mes", y: "v" }]), 20).panels).toEqual([]);
    expect(plot.update(null, reading(rows), sp([{ type: "bar", x: "mes", y: "v" }], { facet: "pais" }), 0).missing).toBe("pais");
  });

  it("shares the log floor and the candle width between panels, and leaves out values a log axis cannot place", () => {
    const bars = [{ zona: "a", mes: "ene", v: 10 }, { zona: "b", mes: "ene", v: 1000 }];
    const m = plot.update(null, reading(bars), sp([{ type: "bar", x: "mes", y: "v" }], { facet: "zona", yScale: "log" }), 0);
    const [a, b] = m.panels.map((p) => p.model.layers[0][0]);
    expect(a).toMatchObject({ v0: 0, v1: 1 });
    expect(b).toMatchObject({ v0: 0, v1: 3 });

    const days = [
      { zona: "a", dia: "2026-01-01", o: 1, c: 2, h: 3, l: 1 },
      { zona: "b", dia: "2026-01-01", o: 1, c: 2, h: 3, l: 1 },
      { zona: "b", dia: "2026-01-02", o: 2, c: 1, h: 3, l: 0 },
    ];
    const candles = { type: "candle", x: "dia", open: "o", close: "c", high: "h", low: "l" };
    const width = (sh: unknown) => (sh as { a0: number; a1: number }).a1 - (sh as { a0: number }).a0;
    const faceted = plot.update(null, reading(days), sp([candles], { facet: "zona" }), 0);
    expect(width(faceted.panels[0].model.layers[0][0])).toBe(width(faceted.panels[1].model.layers[0][0]));
    expect(width(plot.update(null, reading(days.slice(0, 1)), sp([candles]), 0).layers[0][0])).toBeCloseTo(86_400_000 * 0.64);
    expect(plot.update(null, reading(days), sp([candles], { yScale: "log" }), 0).layers[0]).toHaveLength(2);

    const spread = [{ g: "a", v: -1 }, { g: "a", v: 10 }, { g: "a", v: 100 }];
    const box = plot.update(null, reading(spread), sp([{ type: "box", x: "g", y: "v" }], { yScale: "log" }), 0).layers[0][0];
    expect(box).toMatchObject({ lo: 1, hi: 2 });
  });

  it("points at a box of equal values and draws the axis titles once around the panels", () => {
    const m = plot.update(null, reading([{ g: "a", v: 5 }, { g: "a", v: 5 }]), sp([{ type: "box", x: "g", y: "v" }]), 0);
    const spec = sp([{ type: "box", x: "g", y: "v" }]);
    const ys = Array.from({ length: 300 }, (_, i) => 40 + i).filter((y) => plot.hit(m, spec, frame, { x: frame.body.x + frame.body.w / 2 + 10, y }));
    expect(ys.length).toBeGreaterThanOrEqual(5);

    const rows = [{ zona: "norte", mes: "ene", v: 10 }, { zona: "sur", mes: "ene", v: 20 }];
    const titled = sp([{ type: "bar", x: "mes", y: "v" }], { facet: "zona", xTitle: "Mes del año", yTitle: "Ventas netas" });
    const ctx = fakeCtx();
    const seen: string[] = [];
    ctx.fillText = (text: string) => void seen.push(text);
    plot.draw(ctx, plot.update(null, reading(rows), titled, 0), titled, frame);
    expect(seen.filter((t) => t.includes("Mes del año"))).toHaveLength(1);
    expect(seen.filter((t) => t.includes("Ventas netas"))).toHaveLength(1);
  });

  it("counts rows per hexagon and outlines where they concentrate", () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ x: 10 + (i % 10), y: 50 + ((i * 7) % 10), g: "a" }));
    rows.push({ x: 90, y: 5, g: "b" });
    const hex = sp([{ type: "hex", x: "x", y: "y", count: "10" }]);
    const m = plot.update(null, reading(rows), hex, 0);
    const cells = m.layers[0] as Extract<Shape, { kind: "poly" }>[];
    expect(cells.every((c) => c.kind === "poly" && c.rings[0].length === 6)).toBe(true);
    const count = (c: (typeof cells)[number]) => Number(c.tip!.title.split(" ")[0]);
    expect(cells.reduce((a, c) => a + count(c), 0)).toBe(201);
    const [fullest, alone] = [cells.reduce((a, c) => (c.fill > a.fill ? c : a)), cells.find((c) => c.tip!.title === "1 fila")!];
    expect(fullest.fill).toBeCloseTo(0.94);
    expect(alone.tip!.lines).toEqual([{ label: "x", value: "90" }, { label: "y", value: "5" }]);
    expect(m.legend).toEqual([]);
    expect(plot.summary(m, hex)).toContain("201 filas de y según x");
    const again = plot.update(m, reading(rows), hex, 5);
    expect(again.layers[0].map((c) => (c as (typeof cells)[number]).id)).toEqual(cells.map((c) => c.id));
    plot.draw(fakeCtx(), m, hex, { ...frame, hover: { x: 200, y: 150 } });

    const log = plot.update(null, reading(rows), sp([{ type: "hex", x: "x", y: "y" }], { xScale: "log" }), 0);
    expect((log.layers[0] as typeof cells).every((c) => c.rings[0].every(([x]) => x > 0.5 && x < 2.5))).toBe(true);

    const levels = sp([{ type: "density", x: "x", y: "y", series: "g" }, { type: "dot", x: "x", y: "y", series: "g" }]);
    const d = plot.update(null, reading(rows), levels, 0);
    const outlines = d.layers[0] as typeof cells;
    expect(outlines.length).toBeGreaterThan(2);
    expect(outlines.every((o) => o.color === "a" && o.line && o.tip === null)).toBe(true);
    expect(d.legend).toEqual(["a", "b"]);
    plot.draw(fakeCtx(), d, levels, frame);
  });

  it("draws bars from a start, thinner, with a text, and with series in the order of the rows", () => {
    type Rect = Extract<Shape, { kind: "rect" }>;
    const spans = [{ c: "a", desde: 1500, hasta: 1900 }, { c: "b", desde: 1700, hasta: 2000 }];
    const range = plot.update(null, reading(spans), sp([{ type: "bar", x: "hasta", y: "c", base: "desde", orientation: "horizontal", width: 0.5, label: "value" }]), 0);
    const [a, b] = range.layers[0] as Rect[];
    expect([a.v0, a.v1, b.v0, b.v1]).toEqual([1500, 1900, 1700, 2000]);
    expect(+(a.a1 - a.a0).toFixed(2)).toBe(0.39);
    expect(a.tip.lines[0].value).toBe("1.500 – 1.900");
    expect(a.label).toEqual({ text: "1.900", at: "end" });
    expect(range.x.zero).toBe(false);
    expect(range.x.glide.lo).toBeGreaterThan(1000);
    plot.draw(fakeCtx(), range, sp([{ type: "bar", x: "hasta", y: "c", base: "desde", orientation: "horizontal", label: "value" }]), frame);

    const parts = Array.from({ length: 26 }, (_, i) => ({ fila: "texto", letra: String.fromCodePoint(90 - i), n: i + 1 }));
    const named = plot.update(null, reading(parts), sp([{ type: "bar", x: "n", y: "fila", series: "letra", orientation: "horizontal", label: "series" }]), 0);
    expect(named.layers[0]).toHaveLength(26);
    expect(named.legend).toEqual([]);
    expect((named.layers[0] as Rect[]).slice(0, 2).map((r) => r.label)).toEqual([{ text: "Z", at: "middle" }, { text: "Y", at: "middle" }]);

    const likert = [{ q: "p1", r: "mal", n: -3 }, { q: "p1", r: "regular", n: 1 }, { q: "p1", r: "bien", n: 9 }];
    const bySize = plot.update(null, reading(likert), sp([{ type: "bar", x: "q", y: "n", series: "r" }]), 0);
    const byRows = plot.update(null, reading(likert), sp([{ type: "bar", x: "q", y: "n", series: "r", order: "data" }]), 0);
    expect((bySize.layers[0] as Rect[]).map((r) => r.color)).toEqual(["bien", "mal", "regular"]);
    expect((byRows.layers[0] as Rect[]).map((r) => r.color)).toEqual(["mal", "regular", "bien"]);
    const scale = [{ q: "p1", r: "muy mal", n: -2 }, { q: "p1", r: "mal", n: -3 }, { q: "p1", r: "bien", n: 4 }];
    const across = plot.update(null, reading(scale), sp([{ type: "bar", x: "q", y: "n", series: "r", order: "data" }]), 0);
    expect((across.layers[0] as Rect[]).map((r) => [r.v0, r.v1])).toEqual([[-3, -5], [0, -3], [0, 4]]);
  });

  it("draws rectangles between two values on each axis, coloured by series or by a value", () => {
    type Poly = Extract<Shape, { kind: "poly" }>;
    const rows = [{ desde: 0, hasta: 10, alto: 4, g: "a", v: 1 }, { desde: 10, hasta: 40, alto: 2, g: "b", v: 5 }];
    const spec = sp([{ type: "rect", x: "desde", x2: "hasta", y: "alto", series: "g" }]);
    const m = plot.update(null, reading(rows), spec, 0);
    const [a, b] = m.layers[0] as Poly[];
    expect(a.rings[0]).toEqual([[0, 0], [10, 0], [10, 4], [0, 4]]);
    expect([a.color, b.color]).toEqual(["a", "b"]);
    expect(m.legend).toEqual(["a", "b"]);
    expect(m.y.zero).toBe(true);
    expect([m.x.glide.lo, m.x.glide.hi]).toEqual([0, 40]);
    expect(a.tip).toEqual({ title: "0 – 10", lines: [{ label: "alto", value: "4" }, { label: "g", value: "a" }] });
    expect(plot.hit(m, spec, frame, { x: 60, y: 200 })).not.toBeNull();
    plot.draw(fakeCtx(), m, spec, frame);

    const toned = plot.update(null, reading(rows.map((r) => ({ ...r, base: 1 }))), sp([{ type: "rect", x: "desde", x2: "hasta", y: "alto", y2: "base", value: "v" }]), 0);
    expect((toned.layers[0] as Poly[]).map((p) => [p.rings[0][0][1], +p.fill.toFixed(2), p.color])).toEqual([[1, 0.06, null], [1, 0.94, null]]);
    expect(toned.ramp).toMatchObject({ label: "v", lo: 1, hi: 5 });
    expect(toned.y.zero).toBe(false);
  });

  it("counts rows in squares when the hex mark asks for them", () => {
    type Poly = Extract<Shape, { kind: "poly" }>;
    const rows = Array.from({ length: 200 }, (_, i) => ({ a: (i * 37) % 100, b: (i * 53) % 60 }));
    const m = plot.update(null, reading(rows), sp([{ type: "hex", x: "a", y: "b", count: "10", shape: "rect" }]), 0);
    const drawn = m.layers[0] as Poly[];
    expect(drawn.every((p) => p.rings[0].length === 4 && p.cell)).toBe(true);
    expect(drawn.reduce((n, p) => n + Number(p.tip!.title.split(" ")[0]), 0)).toBe(200);
  });

  it("bins overlap, accumulate and mark the bin of a value", () => {
    type Rect = Extract<Shape, { kind: "rect" }>;
    const rows = Array.from({ length: 40 }, (_, i) => ({ v: i % 20, g: i < 20 ? "a" : "b" }));
    const stacked = plot.update(null, reading(rows), sp([{ type: "bins", x: "v", series: "g", count: "10" }]), 0).layers[0] as Rect[];
    const over = plot.update(null, reading(rows), sp([{ type: "bins", x: "v", series: "g", count: "10", stack: false }]), 0).layers[0] as Rect[];
    expect(stacked.some((r) => r.v0 > 0)).toBe(true);
    expect(over.every((r) => r.v0 === 0 && r.fill === 0.5)).toBe(true);
    const sum = plot.update(null, reading(rows), sp([{ type: "bins", x: "v", count: "10", cumulative: true }]), 0).layers[0] as Rect[];
    expect(sum.map((r) => r.v1)).toEqual([...sum.map((r) => r.v1)].sort((a, b) => a - b));
    expect(sum.at(-1)!.v1).toBe(40);
    const marked = plot.update(null, reading(rows), sp([{ type: "bins", x: "v", count: "10", highlight: 7 }]), 0).layers[0] as Rect[];
    expect(marked.filter((r) => r.accent).map((r) => [r.a0, r.a1])).toEqual([[6, 8]]);
  });

  it("leaves a gap for a period without rows and names quarters", () => {
    const years = [2019, 2020, 2022, 2023].map((y) => ({ anio: `${y}-01-01`, n: y - 2000 }));
    const gaps = plot.update(null, reading(years), sp([{ type: "bar", x: "anio", y: "n" }]), 0);
    expect(gaps.x.labels).toEqual(["2019", "2020", "2021", "2022", "2023"]);
    expect(gaps.layers[0]).toHaveLength(4);
    const quarters = ["2024-01-01", "2024-04-01", "2024-07-01", "2024-10-01", "2025-01-01"].map((t, i) => ({ t, n: i }));
    expect(plot.update(null, reading(quarters), sp([{ type: "bar", x: "t", y: "n" }]), 0).x.labels).toEqual(["T1 24", "T2 24", "T3 24", "T4 24", "T1 25"]);
    const sparse = ["2020-01-01", "2020-01-02", "2020-01-03", "2020-03-01"].map((t, i) => ({ t, n: i }));
    expect(plot.update(null, reading(sparse), sp([{ type: "bar", x: "t", y: "n" }]), 0).x.labels).toHaveLength(4);
  });

  it("writes a cell's value in white on a dark cell and in ink on a light one, without an outline", () => {
    const k = cells.schema.parse({ x: "hora", y: "dia", value: "v", labels: true });
    const m = cells.update(null, reading([{ hora: "08", dia: "lun", v: 0 }, { hora: "09", dia: "lun", v: 7 }, { hora: "08", dia: "mar", v: 1 }, { hora: "09", dia: "mar", v: 10 }]), k, 0);
    const drawn: [string, string][] = [];
    let outlines = 0;
    const ctx = fakeCtx();
    const c = ctx as unknown as { fillText: (t: string) => void; strokeText: () => void; fillStyle: string };
    c.fillText = (t) => void drawn.push([t, c.fillStyle]);
    c.strokeText = () => void outlines++;
    cells.draw(ctx, m, k, frame);
    expect(drawn.filter(([t]) => t === "7" || t === "1")).toEqual([["7", THEME.card], ["1", THEME.ink]]);
    expect(outlines).toBe(0);
  });

  it("draws one cell per pair of categories, coloured by its value", () => {
    const rows = [
      { dia: "lun", hora: "08", v: 2 },
      { dia: "lun", hora: "08", v: 4 },
      { dia: "lun", hora: "09", v: 10 },
      { dia: "mar", hora: "08", v: 0 },
    ];
    const spec = sp([{ type: "cell", x: "hora", y: "dia", value: "v" }, { type: "text", x: "hora", y: "dia", text: "v" }]);
    const m = plot.update(null, reading(rows), spec, 0);
    type Poly = Extract<Shape, { kind: "poly" }>;
    const drawn = m.layers[0] as Poly[];
    expect([m.x.type, m.y.type]).toEqual(["band", "band"]);
    expect(drawn.map((c) => c.tip!.lines[0].value)).toEqual(["6", "10", "0"]);
    expect(drawn[0].rings[0]).toEqual([[0, 0], [1, 0], [1, 1], [0, 1]]);
    expect(drawn.map((c) => +c.fill.toFixed(2))).toEqual([0.59, 0.94, 0.06]);
    expect(m.ramp).toMatchObject({ label: "v", lo: 0, hi: 10, diverging: false });
    expect(m.legend).toEqual([]);
    expect(plot.hit(m, spec, frame, { x: 150, y: 120 })).not.toBeNull();
    plot.draw(fakeCtx(), m, spec, { ...frame, hover: { x: 150, y: 120 } });

    const mean = plot.update(null, reading(rows), sp([{ type: "cell", x: "hora", y: "dia", value: "v", reduce: "mean" }]), 0);
    expect((mean.layers[0] as Poly[])[0].tip!.lines[0].value).toBe("3,0");

    const signed = plot.update(null, reading([{ a: "x", b: "y", v: -5 }, { a: "x", b: "z", v: 10 }]), sp([{ type: "cell", x: "a", y: "b", value: "v" }]), 0);
    expect((signed.layers[0] as Poly[]).map((c) => c.cell!.tone)).toEqual(["down", "up"]);
    expect(signed.ramp).toMatchObject({ lo: -10, hi: 10, diverging: true, reversed: false });
    const flipped = plot.update(null, reading([{ a: "x", b: "y", v: -5 }, { a: "x", b: "z", v: 10 }]), sp([{ type: "cell", x: "a", y: "b", value: "v", palette: "diverging_reversed" }]), 0);
    expect((flipped.layers[0] as Poly[]).map((c) => c.cell!.tone)).toEqual(["up", "down"]);
    expect(flipped.ramp).toMatchObject({ lo: -10, hi: 10, diverging: true, reversed: true });
    const blank = plot.update(null, reading([{ a: "x", b: "y", v: -5 }, { a: "x", b: "z", v: null }]), sp([{ type: "cell", x: "a", y: "b", value: "v", label: true }]), 0);
    expect(blank.layers[0].map((s) => s.kind)).toEqual(["poly", "text"]);

    const many = Array.from({ length: 150 }, (_, i) => ({ anio: `${1880 + i}-01-01`, fila: "global", v: i }));
    const stripes = plot.update(null, reading(many), sp([{ type: "cell", x: "anio", y: "fila", value: "v" }]), 0);
    expect(stripes.layers[0]).toHaveLength(150);
    expect(stripes.notes).toEqual([]);

    const faceted = plot.update(null, reading([{ f: "a", x: "p", y: "q", v: 1 }, { f: "b", x: "p", y: "q", v: 9 }]), sp([{ type: "cell", x: "x", y: "y", value: "v" }], { facet: "f" }), 0);
    expect(faceted.ramp).toMatchObject({ lo: 1, hi: 9 });
    expect(faceted.panels.map((p) => +(p.model.layers[0][0] as Poly).fill.toFixed(2))).toEqual([0.06, 0.94]);

    const k = cells.schema.parse({ x: "hora", y: "dia", value: "v", labels: true, sort: "value" });
    const viaKind = cells.update(null, reading(rows), k, 0);
    type Text = Extract<Shape, { kind: "text" }>;
    const texts = (layer: Shape[]) => layer.filter((sh): sh is Text => sh.kind === "text");
    expect(viaKind.layers).toHaveLength(1);
    expect(viaKind.x.labels).toEqual(["08", "09"]);
    const rowsFirst = cells.update(null, reading([{ hora: "08", dia: "lun", v: 1 }, { hora: "08", dia: "mar", v: 9 }]), k, 0);
    expect(rowsFirst.y.labels).toEqual(["mar", "lun"]);
    expect(texts(viaKind.layers[0]).map((t) => [t.text, t.x, t.y])).toEqual([["6", 0.5, 0.5], ["10", 1.5, 0.5], ["0", 0.5, 1.5]]);
    const counted = cells.update(null, reading(rows), { ...k, reduce: "count" }, 0);
    expect(texts(counted.layers[0]).map((t) => t.text)).toEqual(["2", "1", "1"]);
    expect(texts(cells.update(null, reading(rows), { ...k, labels: false }, 0).layers[0])).toEqual([]);
    const named = plot.update(null, reading([{ a: "10", b: "x", v: 1 }, { a: "9", b: "x", v: 1 }, { a: "1.5", b: "x", v: 1.2345 }]), sp([{ type: "cell", x: "a", y: "b", value: "v" }, { type: "text", x: "a", y: "b", text: "v" }], { sort: "name" }), 0);
    expect(named.x.labels).toEqual(["1.5", "9", "10"]);
    expect((named.layers[1][2] as Extract<Shape, { kind: "text" }>).text).toBe("1,23");
    const years = plot.update(null, reading([{ f: "2023", x: "p", y: "q", v: 1 }, { f: "2022", x: "p", y: "q", v: 9 }]), sp([{ type: "cell", x: "x", y: "y", value: "v" }], { facet: "f" }), 0);
    expect(years.panels.map((p) => p.name)).toEqual(["2022", "2023"]);
  });

  it("colours the cells of panels from the reduced value of each cell", () => {
    type Poly = Extract<Shape, { kind: "poly" }>;
    const rows = [{ f: "a", x: "p", y: "q", v: 10 }, { f: "a", x: "p", y: "q", v: 10 }, { f: "b", x: "p", y: "q", v: 15 }];
    const m = plot.update(null, reading(rows), sp([{ type: "cell", x: "x", y: "y", value: "v" }], { facet: "f" }), 0);
    expect(m.ramp).toMatchObject({ lo: 15, hi: 20 });
    expect(m.panels.map((p) => +(p.model.layers[0][0] as Poly).fill.toFixed(2))).toEqual([0.94, 0.06]);
  });

  it("orders panels named by signed or decimal numbers, and by dates, by their values", () => {
    const panels = (names: string[]) => plot.update(null, reading(names.map((f) => ({ f, x: "p", y: 1 }))), sp([{ type: "dot", x: "x", y: "y" }], { facet: "f" }), 0).panels.map((p) => p.name);
    expect(panels(["-2", "-10", "1.2", "1.11"])).toEqual(["-10", "-2", "1.11", "1.2"]);
    expect(panels(["2026-01-01T05:00:00+03:00", "2026-01-01T03:00:00Z"])).toEqual(["2026-01-01T05:00:00+03:00", "2026-01-01T03:00:00Z"]);
  });

  it("names a series \"Otros\" once when the parts of a bar named by series pass the limit", () => {
    type Rect = Extract<Shape, { kind: "rect" }>;
    const rows = [OTHERS, ...Array.from({ length: 60 }, (_, i) => `s${i}`)].map((s) => ({ c: "a", s, n: 1 }));
    const m = plot.update(null, reading(rows), sp([{ type: "bar", x: "c", y: "n", series: "s", label: "series" }]), 0);
    const parts = m.layers[0] as Rect[];
    expect(parts).toHaveLength(60);
    expect(Math.max(...parts.map((r) => r.v1))).toBe(61);
  });

  it("writes the text past the end of a bar at the edge of the plot after the clip, inside the card", () => {
    const spec = sp([{ type: "bar", x: "hasta", y: "c", base: "desde", orientation: "horizontal", label: "value" }], { xMin: 0, xMax: 1000 });
    const m = plot.update(null, reading([{ c: "a", desde: 999, hasta: 1000 }]), spec, 0);
    const ctx = fakeCtx();
    const events: string[] = [];
    let at = Infinity;
    ctx.clip = () => void events.push("clip");
    ctx.restore = () => void events.push("restore");
    ctx.fillText = (text: string, x: number) => {
      events.push(text);
      if (text === "1.000" && ctx.textAlign === "left") at = x;
    };
    plot.draw(ctx, m, spec, frame);
    expect(events.lastIndexOf("1.000")).toBeGreaterThan(events.indexOf("restore", events.indexOf("clip")));
    expect(at + 6 * "1.000".length).toBeLessThanOrEqual(frame.body.x + frame.body.w);
  });

  it("keeps the legend clear of the strip of the colours on the same line", () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({ a: i, b: i + 1, h: 2, v: i, g: `serie de nombre largo ${i}` }));
    const spec = sp([{ type: "rect", x: "a", x2: "b", y: "h", value: "v" }, { type: "dot", x: "a", y: "h", series: "g" }]);
    const m = plot.update(null, reading(rows), spec, 0);
    expect(m.ramp).not.toBeNull();
    const ctx = fakeCtx();
    const drawn: { text: string; x: number; align: string }[] = [];
    ctx.fillText = (text: string, x: number) => void drawn.push({ text, x, align: ctx.textAlign });
    plot.draw(ctx, m, spec, frame);
    const legendEnd = Math.max(...drawn.filter((d) => d.text.startsWith("serie")).map((d) => d.x + 6 * d.text.length));
    const ramp = drawn.find((d) => d.text.startsWith("v "))!;
    expect(legendEnd).toBeLessThan(ramp.x - 6 * ramp.text.length);
  });

  it("offers boxes, candles and arrows as kinds that draw a plot with that mark", () => {
    for (const k of [box, candle, arrow, hexbin, density, cells]) {
      expect(kindOf(k.id)).toBe(k);
      const { reading: r, spec } = k.sample();
      const m = k.update(null, r, k.schema.parse(spec) as never, 0);
      expect(m.layers[0][0].kind).toBe({ box: "box", candle: "box", arrow: "arrow" }[k.id] ?? "poly");
      k.draw(fakeCtx(), m, spec as never, frame);
      expect(k.summary(m, spec as never)).toContain(`Gráfico «${spec.label}»`);
    }
    const flat = box.schema.parse({ category: "zona", value: "minutos", orientation: "horizontal" });
    const m = box.update(null, reading([{ zona: "a", minutos: 3 }]), flat, 0);
    expect([m.x.type, m.y.type]).toEqual(["linear", "band"]);
    expect(box.title(flat)).toBe("Cajas");
    expect(arrow.update(null, arrow.sample().reading, arrow.schema.parse(arrow.sample().spec), 0).layers[1][0].kind).toBe("text");
  });

  it("says which column is missing and when the marks cannot share an axis", () => {
    const rows = [{ t: "2026-12-01T10:00:00Z", v: 1 }];
    const missing = sp([{ type: "line", x: "t", y: "nope" }]);
    expect(plot.summary(plot.update(null, reading(rows), missing, 0), missing)).toContain("falta la columna «nope»");
    const mixed = sp([{ type: "line", x: "t", y: "v" }, { type: "dot", x: "v", y: "v" }]);
    expect(plot.update(null, reading(rows), mixed, 0).problem).toContain("eje horizontal");
  });

  it("keeps a rule inside the value axis", () => {
    const m = plot.update(null, reading(sales), sp([{ type: "bar", x: "mes", y: "ventas" }, { type: "rule", y: 100, label: "Meta" }]), 0);
    expect(m.y.glide.thi).toBeGreaterThanOrEqual(100);
    expect(m.legend).toEqual([]);
  });
});

describe("plot draw", () => {
  const s = sp([{ type: "bar", x: "mes", y: "ventas" }, { type: "line", x: "mes", y: "meta" }, { type: "text", x: "mes", y: "meta", text: "mes" }], { xTitle: "mes", yTitle: "ventas" });
  const m = plot.update(null, reading(sales), s, -Infinity);

  it("draws axes, titles and marks without animating", () => {
    const out: string[] = [];
    const ctx = fakeCtx();
    ctx.fillText = (text: string) => void out.push(text);
    expect(plot.draw(ctx, m, s, frame)).toBe(false);
    expect(out).toEqual(expect.arrayContaining(["ene", "feb", "0", "↑ ventas", "mes"]));
  });

  it("finds the bar under the pointer and the vertex of a line near it", () => {
    expect(plot.hit(m, s, frame, { x: 170, y: 290 })).toBe("0:0:0");
    expect(plot.hit(m, s, frame, { x: 5, y: 5 })).toBeNull();
    const hits = new Set<string | null>();
    for (let y = 60; y < 300; y += 4) hits.add(plot.hit(m, s, frame, { x: 428, y }));
    expect([...hits].some((h) => h?.startsWith("1:0:"))).toBe(true);
  });

  it("finds a moving dot where it is drawn", () => {
    const dots = sp([{ type: "dot", x: "x", y: "v" }]);
    const d = plot.update(null, reading([{ x: 1, v: 0 }, { x: 2, v: 100 }]), dots, 0);
    plot.update(d, reading([{ x: 1, v: 100 }, { x: 2, v: 0 }]), dots, 10);
    const rowsHit = (t: number) => {
      const f = { ...frame, t, reduced: false };
      d.motion.step(f);
      const ys: number[] = [];
      for (let y = 40; y < 340; y += 2) for (let x = 0; x < 560; x += 4) if (plot.hit(d, dots, f, { x, y }) === "0:0:0") ys.push(y);
      return ys.reduce((a, y) => a + y, 0) / ys.length;
    };
    const mid = rowsHit(10.375);
    const end = rowsHit(11);
    expect(end - mid).toBeLessThan(-60);
  });

  it("asks for marks when it has none", () => {
    const empty = sp([]);
    const out: string[] = [];
    const ctx = fakeCtx();
    ctx.fillText = (text: string) => void out.push(text);
    plot.draw(ctx, plot.update(null, reading(sales), empty, 0), empty, frame);
    expect(out).toEqual(["Agrega marcas en el menú del nodo"]);
    expect(plot.summary(plot.update(null, reading(sales), empty, 0), empty)).toContain("sin marcas");
  });
});
