import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kindOf } from ".";
import { AXES, SCALES, slantRoom } from "./axes";
import { kind as bars, type BarsSpec } from "./bars";
import { OTHERS } from "./color";
import { fakeCtx } from "./fakectx";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const sp = (over: Partial<BarsSpec> = {}): BarsSpec => ({ category: "c", value: "v", series: "s", label: "", unit: "", decimals: null, period: "none", mode: "stacked", orientation: "vertical", sort: "data", percent: false, ...AXES, ...SCALES, ...over });

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 520, h: 300, body: { x: 0, y: 32, w: 520, h: 268 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over });

const sales = [
  { c: "Norte", s: "a", v: "10.5" },
  { c: "Norte", s: "b", v: 4 },
  { c: "Sur", s: "a", v: 30 },
  { c: "Norte", s: "a", v: 1.5 },
];

describe("bars spec", () => {
  it("fills defaults, refuses unknown fields and is registered", () => {
    expect(bars.schema.safeParse({ category: "c", value: "v" }).data).toEqual(sp({ series: null }));
    expect(bars.schema.safeParse({ category: "c", value: "v", color: "red" }).success).toBe(false);
    expect(bars.schema.safeParse({ value: "v" }).success).toBe(false);
    expect(kindOf("bars")).toBe(bars);
  });
});

describe("bars update", () => {
  it("sums rows per category and series, in the order the categories come", () => {
    const m = bars.update(null, reading(sales), sp(), 0);
    expect(m.cats.map((c) => [c.key, c.total])).toEqual([["Norte", 16], ["Sur", 30]]);
    expect(m.cats[0].values.get("a")).toBe(12);
    expect(m.keys).toEqual(["a", "b"]);
    expect(m.temporal).toBe(false);
    expect(m.decimals).toBe(1);
  });

  it("orders categories by total when asked and draws one series without a series column", () => {
    const m = bars.update(null, reading(sales), sp({ series: null, sort: "value" }), 0);
    expect(m.cats.map((c) => c.key)).toEqual(["Sur", "Norte"]);
    expect(m.keys).toEqual([""]);
  });

  it("groups a timestamp column by month in time order", () => {
    const rows = [
      { c: "2026-02-10T12:00:00Z", s: "a", v: 5 },
      { c: "2026-01-05T12:00:00Z", s: "a", v: 1 },
      { c: "2026-01-20T12:00:00Z", s: "b", v: 2 },
      { c: "2026-02-11T12:00:00Z", s: "a", v: 7 },
    ];
    const m = bars.update(null, reading(rows), sp({ period: "month" }), 0);
    expect(m.cats.map((c) => [c.label, c.total])).toEqual([["ene 26", 3], ["feb 26", 12]]);
    expect(m.cats[1].title).toBe("febrero de 2026");
    expect(m.temporal).toBe(true);
  });

  it("names months a query truncated in UTC by their UTC date", () => {
    const rows = [{ c: "2026-01-01T00:00:00Z", v: 1 }, { c: "2026-02-01T00:00:00Z", v: 2 }, { c: "2026-03-01T00:00:00Z", v: 3 }];
    const m = bars.update(null, reading(rows), sp({ series: null }), 0);
    expect(m.cats.map((c) => c.label)).toEqual(["ene 26", "feb 26", "mar 26"]);
  });

  it("targets the value axis by mode", () => {
    const hi = (mode: BarsSpec["mode"]) => bars.update(null, reading(sales), sp({ mode }), 0).v.thi;
    expect(hi("stacked")).toBeCloseTo(30 * 1.08);
    expect(hi("grouped")).toBeCloseTo(30 * 1.08);
    expect(hi("expand")).toBe(1);
    const neg = bars.update(null, reading([{ c: "x", s: "a", v: 4 }, { c: "x", s: "b", v: -6 }]), sp(), 0);
    expect(neg.v.tlo).toBe(-6);
  });

  it("folds small series into Otros and keeps the latest 60 periods", () => {
    const rows: Record<string, unknown>[] = [];
    for (let d = 0; d < 90; d++) for (let k = 0; k < 9; k++) rows.push({ c: new Date(Date.UTC(2026, 0, 1 + d)).toISOString(), s: `s${k}`, v: 10 - k });
    const m = bars.update(null, reading(rows), sp(), 0);
    expect(m.keys).toEqual(["s0", "s1", "s2", "s3", "s4", OTHERS]);
    expect(m.cats).toHaveLength(60);
    expect(m.catCount).toBe(90);
    expect(m.cats.at(-1)!.values.get(OTHERS)).toBe(5 + 4 + 3 + 2);
    expect(m.cats.at(-1)!.label).toBe("31 mar");
  });

  it("keeps bars by category: known ones update, new ones enter from zero, missing ones leave", () => {
    const a = bars.update(null, reading(sales), sp(), 1);
    const b = bars.update(a, reading([{ c: "Sur", s: "a", v: 8 }, { c: "Este", s: "a", v: 2 }]), sp(), 5);
    expect(b).toBe(a);
    const phases = new Map(b.bars.all().map((p) => [p.key, p.phase]));
    expect([phases.get("Norte"), phases.get("Sur"), phases.get("Este")]).toEqual(["exit", "update", "enter"]);
    expect(b.bars.get("Este")!.v["s:a"]).toBe(0);
    expect(b.bars.get("Este")!.to).toMatchObject({ i: 1, "s:a": 2 });
  });

  it("keeps one Otros when the data has a series of that name", () => {
    const rows = [[OTHERS, 100], ["a", 90], ["b", 80], ["c", 70], ["d", 60], ["e", 50], ["f", 40]].map(([s, v]) => ({ c: "x", s, v }));
    const m = bars.update(null, reading(rows), sp(), 0);
    expect(m.keys.filter((k) => k === OTHERS)).toHaveLength(1);
    expect([...m.cats[0].values.values()].reduce((a, v) => a + v, 0)).toBe(490);
  });

  it("names the biggest bar of the whole reading, shown or not", () => {
    const rows = Array.from({ length: 61 }, (_, i) => ({ c: `k${i}`, s: "a", v: i === 60 ? 1000 : 1 }));
    expect(bars.summary(bars.update(null, reading(rows), sp(), 0), sp())).toContain("61 barras, 1 series; total 1.060; mayor k60 1.000");
  });

  it("handles empty rows and a missing column", () => {
    expect(bars.summary(bars.update(null, reading([], ["c", "v", "s"]), sp(), 0), sp())).toMatch(/sin datos/);
    expect(bars.update(null, reading([{ c: "x", v: 1 }]), sp(), 0).missing).toBe("s");
  });
});

describe("bars periods", () => {
  it("leaves a gap for a period without rows, groups by quarter and slants long names", () => {
    const rows = [
      { c: "2026-01-05T12:00:00Z", s: "a", v: 1 },
      { c: "2026-02-10T12:00:00Z", s: "a", v: 5 },
      { c: "2026-05-11T12:00:00Z", s: "a", v: 7 },
    ];
    const months = bars.update(null, reading(rows), sp({ period: "month" }), 0);
    expect(months.cats.map((c) => [c.label, c.total])).toEqual([["ene 26", 1], ["feb 26", 5], ["mar 26", 0], ["abr 26", 0], ["may 26", 7]]);
    const quarters = bars.update(null, reading(rows), sp({ period: "quarter" }), 0);
    expect(quarters.cats.map((c) => [c.label, c.total])).toEqual([["T1 26", 6], ["T2 26", 7]]);
    bars.draw(fakeCtx(), months, sp({ period: "month" }), frame());

    const long = Array.from({ length: 20 }, (_, i) => ({ c: `Marca con nombre largo ${i}`, s: "a", v: i }));
    const spec = sp({});
    expect(slantRoom(long.map((r) => r.c), 480)).toBeGreaterThan(40);
    expect(slantRoom(["a", "b"], 480)).toBe(0);
    bars.draw(fakeCtx(), bars.update(null, reading(long), spec, 0), spec, frame());
  });
});

describe("bars totals", () => {
  it("writes no total over a period without rows, and writes the total of a period whose rows sum to zero", () => {
    const rows = [
      { c: "2026-01-01", s: "a", v: 1 },
      { c: "2026-02-01", s: "a", v: 0 },
      { c: "2026-04-01", s: "a", v: 3 },
    ];
    const spec = sp({ period: "month", series: null });
    const m = bars.update(null, reading(rows), spec, 0);
    expect(m.cats.map((c) => [c.label, c.hasRows])).toEqual([["ene 26", true], ["feb 26", true], ["mar 26", false], ["abr 26", true]]);
    const ctx = fakeCtx();
    const texts: { text: string; x: number }[] = [];
    ctx.fillText = (text: string, x: number) => void texts.push({ text, x });
    bars.draw(ctx, m, spec, frame());
    const at = (label: string) => texts.filter((t) => t.x === texts.find((u) => u.text === label)!.x).map((t) => t.text);
    expect(at("mar 26")).toEqual(["mar 26"]);
    expect(at("feb 26").toSorted()).toEqual(["0", "feb 26"]);
  });
});

describe("bars summary", () => {
  it("names the bar count, the total, the biggest bar and the latest period", () => {
    const rows = [{ c: "2026-01-01", s: "a", v: 30 }, { c: "2026-02-01", s: "a", v: 60 }, { c: "2026-03-01", s: "b", v: 40 }];
    const s = sp({ label: "Ventas", unit: "u" });
    expect(bars.summary(bars.update(null, reading(rows), s, 0), s)).toBe("Barras «Ventas»: 3 barras, 2 series; total 130 u; mayor febrero de 2026 60 u; último marzo de 2026 40 u.");
  });
});

describe("bars draw", () => {
  it("draws every mode, direction and level, hovers a segment and stops moving once settled", () => {
    const ctx = fakeCtx();
    for (const mode of ["stacked", "grouped", "expand"] as const) {
      for (const orientation of ["vertical", "horizontal"] as const) {
        const s = sp({ mode, orientation });
        const m = bars.update(null, reading(sales), s, 0);
        expect(bars.draw(ctx, m, s, frame({ t: 0.1 }))).toBe(true);
        for (const f of [frame({ lod: "far", body: { x: 0, y: 0, w: 520, h: 300 } }), frame({ px: 1.5 }), frame({ hover: { x: 260, y: 200 } })]) bars.draw(ctx, m, s, f);
        let busy = true;
        for (let i = 0; i < 400 && busy; i++) busy = bars.draw(ctx, m, s, frame({ t: 100 + i * 0.05, dt: 0.05 }));
        expect(busy).toBe(false);
      }
    }
  });

  it("leaves room left of the value axis for its widest label", () => {
    const s = sp({ series: null });
    const m = bars.update(null, reading([{ c: "a", v: 480000 }, { c: "b", v: 120000 }]), s, 0);
    const lefts: number[] = [];
    const ctx = fakeCtx();
    ctx.fillText = (text: string, x: number) => {
      if (/^\d{3}\.\d{3}$/.test(text)) lefts.push(ctx.textAlign === "right" ? x - text.length * 6 : x);
    };
    bars.draw(ctx, m, s, frame({ t: 100, reduced: true }));
    expect(lefts.length).toBeGreaterThan(0);
    expect(Math.min(...lefts)).toBeGreaterThanOrEqual(0);
  });

  it("names the series in the legend in the order their bars are drawn", () => {
    const legendOf = (s: BarsSpec) => {
      const out: string[] = [];
      const ctx = fakeCtx();
      ctx.fillText = (text: string) => void out.push(text);
      bars.draw(ctx, bars.update(null, reading(sales), s, 0), s, frame({ t: 100, reduced: true }));
      return out.filter((t) => t === "a" || t === "b");
    };
    expect(legendOf(sp({ mode: "grouped" }))).toEqual(["a", "b"]);
    expect(legendOf(sp({ mode: "stacked" }))).toEqual(["b", "a"]);
    expect(legendOf(sp({ mode: "stacked", orientation: "horizontal" }))).toEqual(["a", "b"]);
  });

  it("hits the segment under the pointer, the bar's column above it and nothing outside the plot", () => {
    const s = sp();
    const m = bars.update(null, reading(sales), s, 0);
    bars.draw(fakeCtx(), m, s, frame({ reduced: true }));
    expect(bars.hit(m, s, frame(), { x: 150, y: 250 })).toBe("Norte|a");
    expect(bars.hit(m, s, frame(), { x: 150, y: 70 })).toBe("Norte|");
    expect(bars.hit(m, s, frame(), { x: 380, y: 250 })).toBe("Sur|a");
    expect(bars.hit(m, s, frame(), { x: 5, y: 5 })).toBeNull();
  });

  it("says there is no data once the last bar left", () => {
    const m = bars.update(null, reading(sales), sp(), 1);
    bars.update(m, reading([], ["c", "v", "s"]), sp(), 5);
    const texts: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as { fillText: (t: string) => void }).fillText = (t) => texts.push(t);
    expect(bars.draw(ctx, m, sp(), frame({ reduced: true }))).toBe(false);
    expect(texts).toContain("Sin datos");
  });

  it("draws an empty reading and a missing column without throwing", () => {
    for (const r of [reading([], ["c", "v", "s"]), reading([{ c: "x" }])]) expect(bars.draw(fakeCtx(), bars.update(null, r, sp(), 0), sp(), frame())).toBe(false);
  });

  it("has a moving sample its schema accepts", () => {
    const a = bars.sample(0);
    expect(bars.schema.safeParse(a.spec).success).toBe(true);
    expect(a.reading.rows[0]).not.toEqual(bars.sample(3).reading.rows[0]);
  });
});

describe("bars axes", () => {
  const texts = (s: BarsSpec, rows: Record<string, unknown>[] = [{ c: "a", v: 10 }, { c: "b", v: 20 }]) => {
    const out: { text: string; x: number; y: number }[] = [];
    const ctx = fakeCtx();
    ctx.fillText = (text: string, x: number, y: number) => void out.push({ text, x, y });
    const f: Frame = { w: 520, h: 300, body: { x: 0, y: 32, w: 520, h: 268 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: true, hover: null };
    bars.draw(ctx, bars.update(null, reading(rows), s, -Infinity), s, f);
    return out;
  };
  const at = (s: BarsSpec, text: string) => texts(s).find((t) => t.text === text)!;
  const flat = { series: null, orientation: "horizontal" } as const;

  it("writes the value ticks on the side of the axis the bars run along", () => {
    expect(at(sp(flat), "0").y).toBeGreaterThan(250);
    expect(at(sp({ ...flat, xAxis: "top" }), "0").y).toBeLessThan(70);
    expect(at(sp({ series: null }), "0").x).toBeLessThan(50);
    expect(at(sp({ series: null, yAxis: "right" }), "0").x).toBeGreaterThan(470);
  });

  it("writes the category names on the side of the other axis", () => {
    expect(at(sp({ series: null }), "a").y).toBeGreaterThan(250);
    expect(at(sp({ series: null, xAxis: "top" }), "a").y).toBeLessThan(70);
    expect(at(sp(flat), "a").x).toBeLessThan(60);
    expect(at(sp({ ...flat, yAxis: "right" }), "a").x).toBeGreaterThan(460);
  });

  it("names the axes, with an arrow on the one of the values", () => {
    const s = sp({ ...flat, xAxis: "top", xTitle: "ventas", yTitle: "región" });
    expect(at(s, "ventas →").y).toBeLessThan(at(s, "0").y);
    expect(at(s, "región")).toBeDefined();
  });

  it("leaves room right of horizontal bars for the total of the longest one", () => {
    const t = texts(sp(flat), [{ c: "Automotora Bandurria", v: 1500000 }, { c: "b", v: 434 }]).find((x) => x.text === "1.500.000")!;
    expect(t.x + 6.2 * t.text.length).toBeLessThanOrEqual(520);
  });

  it("writes the total of the longest horizontal bar outside the plot's clip", () => {
    const calls: string[] = [];
    const ctx = fakeCtx();
    ctx.clip = () => void calls.push("clip");
    ctx.restore = () => void calls.push("restore");
    ctx.fillText = (text: string) => void calls.push(text);
    const s = sp(flat);
    const f: Frame = { w: 520, h: 300, body: { x: 0, y: 32, w: 520, h: 268 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: true, hover: null };
    bars.draw(ctx, bars.update(null, reading([{ c: "Orvik", v: 406405 }, { c: "Taruka", v: 349762 }]), s, -Infinity), s, f);
    const clipped = calls.slice(calls.indexOf("clip"), calls.indexOf("restore", calls.indexOf("clip")));
    expect(calls).toContain("406.405");
    expect(clipped).not.toContain("406.405");
  });

  it("writes the value of each grouped bar when every value fits its bar", () => {
    const rows = [{ c: "1100", s: "Taruka", v: 14.2 }, { c: "1200", s: "Taruka", v: 19.1 }, { c: "1300", s: "Taruka", v: 14.6 }];
    const shown = texts(sp({ series: "s", mode: "grouped", decimals: 1 }), rows).map((t) => t.text);
    expect(shown).toEqual(expect.arrayContaining(["14,2", "19,1", "14,6"]));
    const many = Array.from({ length: 40 }, (_, i) => ({ c: `c${i}`, s: i % 2 ? "a" : "b", v: 1000.5 + i }));
    expect(texts(sp({ series: "s", mode: "grouped", decimals: 1 }), many).map((t) => t.text)).not.toContain("1.000,5");
  });

  it("reads shares from 0 to 1 as percentages", () => {
    const rows = [{ c: "a", v: 0.127 }, { c: "b", v: 0.0906 }];
    const s = sp({ ...flat, percent: true });
    const m = bars.update(null, reading(rows), s, 0);
    expect(m.cats.map((c) => Number(c.total.toFixed(2)))).toEqual([12.7, 9.06]);
    expect(bars.summary(m, s)).toContain("mayor a 12,70 %");
    expect(texts(s, rows).some((t) => t.text === "10 %")).toBe(true);
  });
});
