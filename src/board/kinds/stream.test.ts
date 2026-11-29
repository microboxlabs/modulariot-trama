import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { OTHERS } from "./color";
import { kind as stream, type StreamSpec } from "./stream";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const minute = (i: number) => new Date(Date.UTC(2026, 10, 29, 10, i)).toISOString();

const sp = (over: Partial<StreamSpec> = {}): StreamSpec => ({ time: "ts", value: "v", series: "s", label: "", unit: "", decimals: null, offset: "wiggle", ...over });

function rowsOf(from: number, to: number, series: string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = from; i <= to; i++) series.forEach((s, k) => out.push({ ts: minute(i), s, v: (10 + k * 5 + i).toFixed(2) }));
  return out;
}

/** A 2D context that accepts every call; measureText gives 6 units per character. */
function fakeCtx(): CanvasRenderingContext2D {
  const target: Record<string, unknown> = { measureText: (t: string) => ({ width: t.length * 6 }) };
  return new Proxy(target, {
    get: (o, k) => (k in o ? o[k as string] : () => undefined),
    set: (o, k, v) => {
      o[k as string] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 520, h: 280, body: { x: 0, y: 32, w: 520, h: 248 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over });

describe("stream spec", () => {
  it("fills defaults and refuses unknown fields", () => {
    expect(stream.schema.safeParse({ time: "ts", value: "v", series: "s" }).data).toEqual(sp());
    expect(stream.schema.safeParse({ time: "ts", value: "v", series: "s", color: "red" }).success).toBe(false);
    expect(stream.schema.safeParse({ time: "ts", value: "v" }).success).toBe(false);
    expect(stream.schema.safeParse({ time: "ts", value: "v", series: "s", offset: "silhouette" }).success).toBe(false);
  });
});

describe("stream update", () => {
  it("reads numeric text, sums duplicates and keeps the last values", () => {
    const m = stream.update(null, reading([{ ts: minute(0), s: "a", v: "1.50" }, { ts: minute(0), s: "a", v: "2.00" }, { ts: minute(0), s: "b", v: "3" }]), sp(), 0);
    expect(m.missing).toBeNull();
    expect(m.points.size).toBe(1);
    expect(m.last?.values.get("a")).toBe(3.5);
    expect(m.decimals).toBe(2);
  });

  it("handles empty rows, a missing column and one row", () => {
    expect(stream.summary(stream.update(null, reading([], ["ts", "v", "s"]), sp(), 0), sp())).toMatch(/sin datos/);
    expect(stream.update(null, reading([{ ts: minute(0), v: 1 }]), sp(), 0).missing).toBe("s");
    const one = stream.update(null, reading([{ ts: minute(0), s: "a", v: 4 }]), sp(), 0);
    expect(one.x.thi - one.x.tlo).toBe(60_000);
    expect(stream.summary(one, sp({ label: "Carga" }))).toContain("Carga");
  });

  it("keeps points by time: known times update, new ones enter from the previous point, old ones leave", () => {
    const a = stream.update(null, reading(rowsOf(0, 4, ["a", "b"])), sp(), 1);
    const b = stream.update(a, reading(rowsOf(1, 5, ["a", "b"])), sp(), 5);
    expect(b).toBe(a);
    const phases = new Map(b.points.all().map((p) => [Number(p.key), p.phase]));
    expect(phases.get(Date.parse(minute(0)))).toBe("exit");
    expect(phases.get(Date.parse(minute(3)))).toBe("update");
    expect(phases.get(Date.parse(minute(5)))).toBe("enter");
    const entering = b.points.get(String(Date.parse(minute(5))))!;
    expect(entering.v["s:a"]).toBe(14);
    expect(b.x.tlo).toBe(Date.parse(minute(1)));
    expect(b.x.lo).toBe(Date.parse(minute(0)));
  });

  it("shrinks a series that left for one reading, then drops it", () => {
    const a = stream.update(null, reading(rowsOf(0, 3, ["a", "b", "c"])), sp(), 1);
    const b = stream.update(a, reading(rowsOf(0, 3, ["a", "b"])), sp(), 5);
    expect(b.keys).toContain("c");
    expect(b.points.get(String(Date.parse(minute(1))))!.to["s:c"]).toBe(0);
    const c = stream.update(b, reading(rowsOf(0, 3, ["a", "b"])), sp(), 9);
    expect(c.keys).not.toContain("c");
  });

  it("folds small series into Otros and groups dense time into buckets", () => {
    const names = Array.from({ length: 9 }, (_, i) => `s${i}`);
    const m = stream.update(null, reading(rowsOf(0, 299, names)), sp(), 0);
    expect(m.keys).toContain(OTHERS);
    expect(m.keys).toHaveLength(6);
    expect(m.seriesCount).toBe(9);
    expect(m.grouped).toBe(300);
    expect(m.points.size).toBeLessThanOrEqual(240);
  });

  it("keeps a series colour when its rank changes", () => {
    const a = stream.update(null, reading(rowsOf(0, 3, ["a", "b"])), sp(), 0);
    const before = a.colors.slot("b");
    const swapped = rowsOf(0, 3, ["b", "a"]).map((r) => ({ ...r, v: r.s === "b" ? "1" : "50" }));
    stream.update(a, reading(swapped), sp(), 1);
    expect(a.colors.slot("b")).toBe(before);
  });

  it("orders the biggest series at the bottom when stacked", () => {
    const rows = rowsOf(0, 3, ["small", "big"]).map((r) => ({ ...r, v: r.s === "big" ? 100 : 1 }));
    expect(stream.update(null, reading(rows), sp({ offset: "zero" }), 0).keys).toEqual(["big", "small"]);
  });
});

describe("stream summary", () => {
  it("names the series count, the range and the largest values of the latest time with shares", () => {
    const rows = [
      { ts: minute(0), s: "a", v: 30 },
      { ts: minute(0), s: "b", v: 10 },
      { ts: minute(1), s: "a", v: 60 },
      { ts: minute(1), s: "b", v: 40 },
    ];
    const m = stream.update(null, reading(rows), sp({ label: "Consumo", unit: "kW" }), 0);
    expect(stream.summary(m, sp({ label: "Consumo", unit: "kW" }))).toMatch(/^Corriente «Consumo»: 2 series de .+; último total 100 kW: a 60 kW \(60 %\), b 40 kW \(40 %\)\.$/);
    expect(stream.summary(stream.update(null, reading([{ ts: minute(0) }]), sp(), 0), sp())).toContain("falta la columna «v»");
  });
});

describe("stream draw", () => {
  it("draws every level, hovers a band and stops moving once settled", () => {
    const m = stream.update(null, reading(rowsOf(0, 20, ["a", "b", "c"])), sp(), 0);
    const ctx = fakeCtx();
    expect(stream.draw(ctx, m, sp(), frame({ t: 0.1 }))).toBe(true);
    for (const f of [frame({ lod: "far", body: { x: 0, y: 0, w: 520, h: 280 } }), frame({ px: 1.5 }), frame({ t: 100, hover: { x: 260, y: 150 } })]) stream.draw(ctx, m, sp(), f);
    let busy = true;
    for (let i = 0; i < 400 && busy; i++) busy = stream.draw(ctx, m, sp(), frame({ t: 100 + i * 0.05, dt: 0.05 }));
    expect(busy).toBe(false);
    expect(stream.hit(m, sp(), frame(), { x: 260, y: 150 })).toMatch(/^\d+\|/);
    expect(stream.hit(m, sp(), frame(), { x: 5, y: 5 })).toBeNull();
  });

  it("draws one time, an empty reading and a missing column without throwing", () => {
    const ctx = fakeCtx();
    for (const r of [reading([{ ts: minute(0), s: "a", v: 1 }]), reading([], ["ts", "v", "s"]), reading([{ ts: minute(0) }])]) {
      const m = stream.update(null, r, sp(), 0);
      expect(stream.draw(ctx, m, sp(), frame({ reduced: true }))).toBe(false);
    }
  });

  it("updates and draws 5,000 rows quickly", () => {
    const rows = rowsOf(0, 999, ["a", "b", "c", "d", "e"]);
    const ctx = fakeCtx();
    const t0 = performance.now();
    const m = stream.update(null, reading(rows), sp(), 0);
    stream.update(m, reading(rows), sp(), 1);
    for (let i = 0; i < 10; i++) stream.draw(ctx, m, sp(), frame({ t: 1 + i * 0.05 }));
    expect(performance.now() - t0).toBeLessThan(400);
  });

  it("has a moving sample its schema accepts", () => {
    const a = stream.sample(0);
    const b = stream.sample(3);
    expect(stream.schema.safeParse(a.spec).success).toBe(true);
    expect(a.reading.rows[0]).not.toEqual(b.reading.rows[0]);
  });
});
