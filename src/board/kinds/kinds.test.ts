import { describe, expect, it } from "vitest";
import { detectRoles, profile, toNumber, toTime, type Reading } from "../../live/data";
import { KINDS, kindOf, loadKind, mapSpec, parseSpec } from ".";
import { AXES } from "./axes";
import { fakeCtx } from "./fakectx";
import { changeColor, kind as indicator, periodBefore, type IndicatorSpec } from "./indicator";
import { THEME } from "../../theme";
import { kind as timeseries, tickLabel, type TimeSeriesSpec } from "./timeseries";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({
  columns,
  rows,
  at: "2026-11-29T10:00:00Z",
  rowCount: rows.length,
  truncated: false,
});

const minute = (i: number) => new Date(Date.UTC(2026, 10, 29, 10, i)).toISOString();

describe("cell values", () => {
  it("reads numeric text and ISO dates", () => {
    expect(toNumber("12.50")).toBe(12.5);
    expect(toNumber(" -3 ")).toBe(-3);
    expect(toNumber("12,50")).toBeNull();
    expect(toNumber("")).toBeNull();
    expect(toTime("2026-11-29T10:00:00Z")).toBe(Date.UTC(2026, 10, 29, 10));
    expect(toTime("2026-11-29 10:00:00+00")).toBe(Date.UTC(2026, 10, 29, 10));
    expect(toTime("2026-11-29")).not.toBeNull();
    expect(toTime("12")).toBeNull();
    expect(toTime(1_700_000_000_000)).toBeNull();
  });

  it("profiles columns and picks the first time, the first number and a series when times repeat", () => {
    const r = reading([
      { id: 1, sala: "A", ts: minute(0), temp: "12.50" },
      { id: 2, sala: "B", ts: minute(0), temp: "13.00" },
      { id: 3, sala: "A", ts: minute(1), temp: "12.75" },
    ]);
    expect(profile(r).map((c) => c.type)).toEqual(["number", "text", "time", "number"]);
    expect(detectRoles(r)).toMatchObject({ time: "ts", value: "id", series: "sala", key: "sala" });
  });
});

describe("kind registry", () => {
  it("has unique ids and specs with defaults", () => {
    expect(new Set(KINDS.map((k) => k.id)).size).toBe(KINDS.length);
    expect(parseSpec("timeseries", { time: "ts", value: "v" })).toEqual({ spec: { time: "ts", value: "v", series: null, label: "", unit: "", ...AXES, yScale: "linear", yMin: null, yMax: null } });
    expect(parseSpec("indicator", { value: "v" })).toMatchObject({ spec: { value: "v", time: null, sparkline: true, decimals: null } });
  });

  it("refuses unknown fields, missing roles and unknown kinds", () => {
    expect(parseSpec("timeseries", { time: "ts", value: "v", color: "red" })).toHaveProperty("problem");
    expect(parseSpec("timeseries", { value: "v" })).toHaveProperty("problem");
    expect(parseSpec("pie", {})).toHaveProperty("problem");
  });

  it("maps a spec between kinds by shared fields and fills required roles from the columns", () => {
    const ts = { time: "ts", value: "temp", series: "sala", label: "Temperatura", unit: "°C" };
    expect(mapSpec(ts, "indicator")).toEqual({ spec: { value: "temp", time: "ts", label: "Temperatura", unit: "°C", sparkline: true, decimals: null, better: "higher" } });
    const ind = { value: "temp", time: null, label: "", unit: "", sparkline: true, decimals: null };
    const r = reading([{ ts: minute(0), temp: "1" }]);
    expect(mapSpec(ind, "timeseries", r)).toMatchObject({ spec: { time: "ts", value: "temp" } });
    expect(mapSpec(ind, "timeseries")).toHaveProperty("problem");
  });
});

const tsSpec = (over: Partial<TimeSeriesSpec> = {}): TimeSeriesSpec => ({ time: "ts", value: "v", series: null, label: "", unit: "", ...AXES, yScale: "linear", yMin: null, yMax: null, ...over });

describe("time series", () => {
  it("handles empty results, a single point and a missing column", () => {
    expect(timeseries.summary(timeseries.update(null, reading([], ["ts", "v"]), tsSpec(), 0), tsSpec())).toMatch(/sin datos/);
    const one = timeseries.update(null, reading([{ ts: minute(0), v: "4.25" }]), tsSpec(), 0);
    expect(one.series[0].points).toHaveLength(1);
    expect(one.x.thi - one.x.tlo).toBe(60_000);
    expect(timeseries.update(null, reading([{ ts: minute(0) }]), tsSpec(), 0).missing).toBe("v");
  });

  it("draws dates as dates and datetimes with their time", () => {
    const texts = (m: ReturnType<typeof timeseries.update>) => {
      const out: string[] = [];
      const ctx = fakeCtx();
      (ctx as unknown as { fillText: (t: string) => void }).fillText = (t: string) => void out.push(t);
      timeseries.draw(ctx, m, tsSpec(), { w: 420, h: 240, body: { x: 0, y: 24, w: 420, h: 216 }, px: 1, lod: "near", t: 0, dt: 0.016, reduced: true, hover: { x: 230, y: 120 } });
      return out;
    };
    const days = timeseries.update(null, reading([{ ts: "2026-06-15", v: 1 }, { ts: "2026-06-16", v: 2 }, { ts: "2026-06-17", v: 3 }]), tsSpec(), 0);
    expect(days.dates).toBe(true);
    expect(timeseries.summary(days, tsSpec())).toContain("de 15/06/2026 a 17/06/2026");
    const drawn = texts(days);
    expect(drawn).toContain("16/06/2026");
    expect(drawn.filter((t) => /^\d{2}:\d{2}/.test(t))).toEqual([]);
    const stamps = timeseries.update(null, reading([{ ts: "2026-06-15T06:00:00", v: 1 }, { ts: "2026-06-15T12:00:00", v: 2 }, { ts: "2026-06-15T18:00:00", v: 3 }]), tsSpec(), 0);
    expect(stamps.dates).toBe(false);
    expect(texts(stamps).some((t) => t.includes("12:00:00"))).toBe(true);
  });

  it("writes the last value from afar only for a single series", () => {
    const far = (m: ReturnType<typeof timeseries.update>, spec: TimeSeriesSpec) => {
      const out: string[] = [];
      const ctx = fakeCtx();
      (ctx as unknown as { fillText: (t: string) => void }).fillText = (t: string) => void out.push(t);
      timeseries.draw(ctx, m, spec, { w: 420, h: 240, body: { x: 0, y: 0, w: 420, h: 240 }, px: 1, lod: "far", t: 0, dt: 0.016, reduced: true, hover: null });
      return out;
    };
    const rows = [{ ts: minute(0), s: "a", v: 7 }, { ts: minute(1), s: "a", v: 8 }, { ts: minute(0), s: "b", v: 3 }, { ts: minute(1), s: "b", v: 4 }];
    expect(far(timeseries.update(null, reading(rows.filter((r) => r.s === "a")), tsSpec(), 0), tsSpec())).toContain("8");
    const two = tsSpec({ series: "s" });
    expect(far(timeseries.update(null, reading(rows), two, 0), two).filter((t) => /^\d+$/.test(t))).toEqual([]);
  });

  it("names every series in the legend, or counts those that do not fit", () => {
    const names = ["Distribuidora Repuestos Sur", "Lubricantes Tepa", "Mirlo Automobile Group", "Orvik Motor Works", "Taruka Industrial"];
    const rows = names.flatMap((s, i) => [0, 1].map((t) => ({ ts: minute(t), s, v: i + t })));
    const spec = tsSpec({ series: "s" });
    const out: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as { fillText: (t: string) => void }).fillText = (t: string) => void out.push(t);
    timeseries.draw(ctx, timeseries.update(null, reading(rows), spec, 0), spec, { w: 420, h: 240, body: { x: 0, y: 24, w: 420, h: 216 }, px: 1, lod: "near", t: 0, dt: 0.016, reduced: true, hover: null });
    expect(out.some((t) => t.startsWith("Taruka") || /^\+\d$/.test(t))).toBe(true);
  });

  it("writes legend names whole when they fit", () => {
    const names = ["Cuentas por cobrar", "Ventas de 90 días con IVA"];
    const rows = names.flatMap((s, i) => [0, 1].map((t) => ({ ts: minute(t), s, v: i + t })));
    const spec = tsSpec({ series: "s" });
    const out: string[] = [];
    const ctx = fakeCtx();
    (ctx as unknown as { fillText: (t: string) => void }).fillText = (t: string) => void out.push(t);
    timeseries.draw(ctx, timeseries.update(null, reading(rows), spec, 0), spec, { w: 520, h: 300, body: { x: 0, y: 24, w: 520, h: 276 }, px: 1, lod: "near", t: 0, dt: 0.016, reduced: true, hover: null });
    expect(out).toContain("Ventas de 90 días con IVA");
  });

  it("keeps nulls as gaps and reads decimals from text", () => {
    const m = timeseries.update(null, reading([{ ts: minute(0), v: "1.50" }, { ts: minute(1), v: null }, { ts: minute(2), v: "2.00" }]), tsSpec(), 0);
    expect(m.series[0].points.map((p) => p.v)).toEqual([1.5, null, 2]);
    expect(m.decimals).toBe(2);
    expect(timeseries.summary(m, tsSpec({ unit: "°C" }))).toContain("último 2,00 °C");
  });

  it("animates only points newer than the previous reading", () => {
    const first = timeseries.update(null, reading([{ ts: minute(0), v: 1 }, { ts: minute(1), v: 2 }]), tsSpec(), 5);
    expect(first.series[0].points.every((p) => p.born === -Infinity)).toBe(true);
    const next = timeseries.update(first, reading([{ ts: minute(1), v: 2 }, { ts: minute(2), v: 3 }]), tsSpec(), 9);
    expect(next.series[0].points.map((p) => p.born)).toEqual([-Infinity, -Infinity, 9]);
    expect(next.series[0].points[2].from).toBe(2);
    expect(next.x.lo).toBe(Date.parse(minute(0)));
    expect(next.x.thi).toBe(Date.parse(minute(2)));
  });

  it("scrolls an advanced time axis at constant speed over the time between readings", () => {
    const at = (s: number) => reading([0, 60].map((d) => ({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, s + d)).toISOString(), v: 1 })));
    const m = timeseries.update(null, at(0), tsSpec(), 0);
    const start = m.x.lo;
    timeseries.update(m, at(10), tsSpec(), 10);
    m.x.step({ dt: 0, t: 10, reduced: false });
    m.x.step({ dt: 0.05, t: 15, reduced: false });
    expect(m.x.lo - start).toBeCloseTo(5000);
    m.x.step({ dt: 0.05, t: 20, reduced: false });
    expect(m.x.lo - start).toBeCloseTo(10_000);
    const late = timeseries.update(m, at(20), tsSpec(), 100);
    late.x.step({ dt: 0, t: 100, reduced: false });
    late.x.step({ dt: 0.05, t: 115, reduced: false });
    expect(late.x.lo - start).toBeCloseTo(15_000);
  });

  it("keeps the older points while the axis scrolls past them", () => {
    const at = (s: number) => reading([0, 10, 20].map((d) => ({ ts: new Date(Date.UTC(2026, 0, 1, 0, 0, s + d)).toISOString(), v: s + d })));
    let m = timeseries.update(null, at(0), tsSpec(), 0);
    const values = () => m.series[0].points.map((p) => p.v);
    m = timeseries.update(m, at(10), tsSpec(), 10);
    expect(values()).toEqual([0, 10, 20, 30]);
    m.x.step({ dt: 0, t: 10, reduced: false });
    m.x.step({ dt: 0.05, t: 20, reduced: false });
    m = timeseries.update(m, at(20), tsSpec(), 20);
    expect(values()).toEqual([0, 10, 20, 30, 40]);
    m.x.step({ dt: 0, t: 20, reduced: false });
    m.x.step({ dt: 0.05, t: 30, reduced: false });
    m = timeseries.update(m, at(30), tsSpec(), 30);
    expect(values()).toEqual([10, 20, 30, 40, 50]);
    expect(timeseries.summary(m, tsSpec())).toContain("3 puntos");
  });

  it("grows a new point inside the last range from the height the old line had there", () => {
    const first = timeseries.update(null, reading([{ ts: minute(0), v: 0 }, { ts: minute(2), v: 20 }]), tsSpec(), 0);
    const next = timeseries.update(first, reading([{ ts: minute(0), v: 0 }, { ts: minute(1), v: 50 }, { ts: minute(2), v: 20 }, { ts: minute(3), v: 7 }]), tsSpec(), 10);
    expect(next.series[0].points.map((p) => [p.born, p.from])).toEqual([[-Infinity, 0], [10, 10], [-Infinity, 0], [10, 20]]);
    const f = { w: 420, h: 240, body: { x: 0, y: 24, w: 420, h: 216 }, px: 1, lod: "near" as const, dt: 0.016, reduced: false, hover: null };
    expect(timeseries.draw(fakeCtx(), next, tsSpec(), { ...f, t: 10.2 })).toBe(true);
  });

  it("splits rows by the series column, in the order each series first appears", () => {
    const r = reading([{ ts: minute(0), s: "b", v: 1 }, { ts: minute(0), s: "a", v: 2 }, { ts: minute(1), s: "a", v: 3 }]);
    const m = timeseries.update(null, r, tsSpec({ series: "s" }), 0);
    expect(m.series.map((x) => [x.key, x.points.length])).toEqual([["b", 1], ["a", 2]]);
  });

  it("gives the first colour to the series the query lists first and keeps it in later readings", () => {
    const spec = tsSpec({ series: "s" });
    const first = timeseries.update(null, reading([{ ts: minute(0), s: "SUV", v: 1 }, { ts: minute(0), s: "Camionetas", v: 2 }]), spec, 0);
    expect(first.colors.slot("SUV")).toBe(0);
    const suv = first.colors.color("SUV");
    const next = timeseries.update(first, reading([{ ts: minute(1), s: "Camionetas", v: 2 }, { ts: minute(1), s: "SUV", v: 1 }]), spec, 1);
    expect(next.colors.color("SUV")).toBe(suv);
    expect(next.colors.color("Camionetas")).not.toBe(suv);
  });

  it("builds a model of 5,000 rows quickly", () => {
    const rows = Array.from({ length: 5000 }, (_, i) => ({ ts: new Date(Date.UTC(2026, 0, 1) + i * 10_000).toISOString(), v: (Math.sin(i / 50) * 10).toFixed(2) }));
    const t0 = performance.now();
    const m = timeseries.update(null, reading(rows), tsSpec(), 0);
    timeseries.update(m, reading(rows), tsSpec(), 1);
    expect(performance.now() - t0).toBeLessThan(250);
    expect(m.series[0].points).toHaveLength(5000);
  });
});

const indSpec = (over: Partial<IndicatorSpec> = {}): IndicatorSpec => ({ value: "v", time: null, label: "Pedidos", unit: "", sparkline: true, decimals: null, better: "higher", ...over });

describe("indicator", () => {
  it("colours a rise red when lower is better", () => {
    expect(changeColor(1, "higher")).toBe(THEME.okText);
    expect(changeColor(1, "lower")).toBe(THEME.danger);
    expect(changeColor(-1, "lower")).toBe(THEME.okText);
    expect(changeColor(0, "lower")).toBe(THEME.faint);
  });

  it("compares with the previous reading and counts from the old value", () => {
    const a = indicator.update(null, reading([{ v: "10" }]), indSpec(), 1);
    expect(a).toMatchObject({ value: 10, previous: null, from: null });
    const b = indicator.update(a, reading([{ v: "12" }]), indSpec(), 2);
    expect(b).toMatchObject({ value: 12, previous: 10, from: 10, changedAt: 2 });
    expect(indicator.summary(b, indSpec())).toBe("Indicador «Pedidos»: 12, ▲ +2 (20,0 %) frente a la lectura anterior.");
  });

  it("shrinks a long number so its unit stays inside the card", () => {
    const s = indSpec({ unit: "MM$" });
    const m = indicator.update(null, reading([{ v: "103201" }]), s, 0);
    for (const lod of ["near", "far"] as const) {
      const texts: { text: string; x: number; px: number }[] = [];
      const ctx = fakeCtx();
      const px = () => Number(/([\d.]+)px/.exec(String(ctx.font))?.[1] ?? 10);
      ctx.measureText = (t: string) => ({ width: t.length * px() * 0.6 }) as TextMetrics;
      ctx.fillText = (text: string, x: number) => void texts.push({ text, x, px: px() });
      indicator.draw(ctx, m, s, { w: 260, h: 220, body: { x: 0, y: 24, w: 260, h: 196 }, px: 1, lod, t: 10, dt: 0.016, reduced: true, hover: null });
      const unit = texts.find((t) => t.text === "MM$")!;
      expect(unit.x + 3 * unit.px * 0.6).toBeLessThanOrEqual(260);
    }
  });

  it("writes a negative value with the minus sign", () => {
    const s = indSpec({ unit: "puntos", decimals: 1 });
    const m = indicator.update(null, reading([{ v: "-0.4" }]), s, 0);
    const texts: string[] = [];
    const ctx = fakeCtx();
    ctx.fillText = (text: string) => void texts.push(text);
    indicator.draw(ctx, m, s, { w: 260, h: 220, body: { x: 0, y: 24, w: 260, h: 196 }, px: 1, lod: "near", t: 10, dt: 0.016, reduced: true, hover: null });
    expect(texts).toContain("−0,4");
  });

  it("keeps the change line below the comma and the unit on the number's baseline", () => {
    const s = indSpec({ unit: "días", decimals: 1 });
    const m = indicator.update(indicator.update(null, reading([{ v: "74.9" }]), s, 0), reading([{ v: "82.3" }]), s, 1);
    const texts: { text: string; y: number; px: number }[] = [];
    const ctx = fakeCtx();
    const px = () => Number(/([\d.]+)px/.exec(String(ctx.font))?.[1] ?? 10);
    const depth: Record<string, number> = { "0": 0.97, ",": 1.22 };
    ctx.measureText = (t: string) => ({ width: t.length * px() * 0.6, actualBoundingBoxDescent: (depth[t] ?? 0.97) * px() }) as TextMetrics;
    ctx.fillText = (text: string, _x: number, y: number) => void texts.push({ text, y, px: px() });
    indicator.draw(ctx, m, s, { w: 260, h: 220, body: { x: 0, y: 24, w: 260, h: 196 }, px: 1, lod: "near", t: 10, dt: 0.016, reduced: true, hover: null });
    const value = texts.find((t) => t.text === "82,3")!;
    const unit = texts.find((t) => t.text === "días")!;
    const change = texts.find((t) => t.text.startsWith("▲"))!;
    expect(change.y).toBeGreaterThan(value.y + 1.22 * value.px);
    expect(unit.y + 0.97 * unit.px).toBeCloseTo(value.y + 0.97 * value.px, 5);
  });

  it("gives the change of a percentage in points", () => {
    const a = indicator.update(null, reading([{ v: "24.1" }]), indSpec({ unit: "%", decimals: 1 }), 1);
    const b = indicator.update(a, reading([{ v: "22.3" }]), indSpec({ unit: "%", decimals: 1 }), 2);
    expect(indicator.summary(b, indSpec({ unit: "%", decimals: 1 }))).toBe("Indicador «Pedidos»: 22,3 %, ▼ −1,8 puntos frente a la lectura anterior.");
  });

  it("uses the latest row by time and the row before it", () => {
    const r = reading([{ ts: minute(2), v: "3.5" }, { ts: minute(0), v: "1.0" }, { ts: minute(1), v: "2.0" }]);
    const m = indicator.update(null, r, indSpec({ time: "ts" }), 0);
    expect(m).toMatchObject({ value: 3.5, previous: 2, decimals: 1 });
    expect(m.spark).toEqual([1, 2, 3.5]);
  });

  it("names the previous row by the time between the last two rows", () => {
    const monthly = reading([{ t: "2026-10-31", v: "40" }, { t: "2026-11-30", v: "44" }]);
    const m = indicator.update(null, monthly, indSpec({ time: "t" }), 0);
    expect(indicator.summary(m, indSpec({ time: "t" }))).toContain("▲ +4 (10,0 %) frente al mes anterior");
    expect(m.before).toBe("el mes anterior");
    expect(periodBefore(91 * 86_400_000)).toBe("el trimestre anterior");
    expect(periodBefore(22 * 86_400_000)).toBe("el mes anterior");
    expect(periodBefore(181 * 86_400_000)).toBe("el semestre anterior");
    expect(periodBefore(3 * 86_400_000)).toBe("la lectura anterior");
    expect(periodBefore(null)).toBe("la lectura anterior");
  });

  it("is registered", () => {
    expect(kindOf("indicator")).toBe(indicator);
  });
});

describe("palette samples", () => {
  it("every kind has a category, a description and a sample its own schema accepts", async () => {
    for (const info of KINDS) {
      expect(info.category && info.description).toBeTruthy();
      const k = (await loadKind(info.id))!;
      expect(k.id).toBe(info.id);
      const { reading, spec } = k.sample();
      const parsed = parseSpec(k.id, spec);
      expect(parsed).toHaveProperty("spec");
      const model = k.update(null, reading, (parsed as { spec: Record<string, unknown> }).spec, 0) as { missing: string | null };
      expect(model.missing).toBeNull();
    }
  });
});

describe("time axis labels", () => {
  const day = 86_400_000;
  it("gives the year on long spans and the day and month on short ones", () => {
    expect(tickLabel(new Date(2026, 0, 1), 700 * day)).toBe("2026");
    expect(tickLabel(new Date(2026, 3, 1), 700 * day)).toMatch(/^abr/);
    expect(tickLabel(new Date(2025, 6, 1), 700 * day, true)).toMatch(/^jul.* 2025$/);
    expect(tickLabel(new Date(2026, 3, 1), 30 * day)).toMatch(/^1 abr/);
    expect(tickLabel(new Date(2026, 8, 1), 700 * day)).toBe("sep");
  });
});
