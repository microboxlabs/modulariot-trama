import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kind as heatmap, MAX_ROWS, stepFor, type HeatmapSpec } from "./heatmap";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });
const minute = (i: number) => new Date(Date.UTC(2026, 10, 29, 10, i)).toISOString();
const spec = (over: Partial<HeatmapSpec> = {}): HeatmapSpec => ({ ...(heatmap.schema.parse({ key: "s", time: "ts", value: "v" }) as HeatmapSpec), ...over });

function fakeCtx(): CanvasRenderingContext2D {
  const gradient = { addColorStop: () => {} };
  return new Proxy({} as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "measureText") return (t: string) => ({ width: t.length * 6 });
      if (prop === "createLinearGradient") return () => gradient;
      return () => {};
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 520, h: 300, body: { x: 0, y: 32, w: 520, h: 268 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over });

const grid = (sensors: number, minutes: number, offset = 0) =>
  Array.from({ length: minutes }, (_, i) => Array.from({ length: sensors }, (_, s) => ({ s: `S${s}`, ts: minute(i + offset), v: (s * 10 + i).toFixed(2) }))).flat();

describe("heatmap", () => {
  it("validates its spec with defaults and refuses unknown fields", () => {
    expect(heatmap.schema.parse({ key: "s", time: "ts", value: "v" })).toEqual({ key: "s", time: "ts", value: "v", label: "", unit: "", decimals: null, bucket: "auto", agg: "avg", sort: "name", rules: [] });
    expect(heatmap.schema.safeParse({ key: "s", time: "ts", value: "v", color: "red" }).success).toBe(false);
    expect(heatmap.schema.safeParse({ key: "s", value: "v" }).success).toBe(false);
  });

  it("picks a bucket step that keeps at most 120 columns", () => {
    const every10s = Array.from({ length: 360 }, (_, i) => i * 10_000);
    expect(stepFor(every10s, "auto")).toBe(30_000);
    expect(stepFor([0, 60_000, 120_000], "auto")).toBe(60_000);
    expect(stepFor([0], "hour")).toBe(3_600_000);
  });

  it("handles empty rows, one row, a missing column and numeric text", () => {
    expect(heatmap.summary(heatmap.update(null, reading([], ["s", "ts", "v"]), spec(), 0), spec())).toMatch(/sin datos/);
    const one = heatmap.update(null, reading([{ s: "A", ts: minute(0), v: "12.50" }]), spec(), 0);
    expect([...one.info.values()]).toMatchObject([{ row: "A", value: 12.5, n: 1 }]);
    expect(one.decimals).toBe(2);
    expect(heatmap.update(null, reading([{ s: "A", ts: minute(0) }]), spec(), 0).missing).toBe("v");
  });

  it("aggregates rows of one bucket", () => {
    const r = reading([{ s: "A", ts: minute(0), v: 2 }, { s: "A", ts: minute(0), v: 4 }]);
    expect([...heatmap.update(null, r, spec(), 0).info.values()][0]).toMatchObject({ value: 3, n: 2 });
    expect([...heatmap.update(null, r, spec({ agg: "sum" }), 0).info.values()][0].value).toBe(6);
    expect([...heatmap.update(null, r, spec({ agg: "max" }), 0).info.values()][0].value).toBe(4);
  });

  it("keeps cells by key between readings and marks a newer column", () => {
    const a = heatmap.update(null, reading(grid(3, 5)), spec(), 1);
    a.cells.step(10, true);
    const b = heatmap.update(a, reading(grid(3, 5, 1)), spec(), 5);
    expect(b).toBe(a);
    expect(b.grewAt).toBe(5);
    const phases = new Map(b.cells.all().map((c) => [c.key, c.phase]));
    expect(phases.get(`S0|${Date.parse(minute(5))}`)).toBe("enter");
    expect(phases.get(`S0|${Date.parse(minute(1))}`)).toBe("update");
    expect(phases.get(`S0|${Date.parse(minute(0))}`)).toBe("exit");
  });

  it("sorts rows by the latest value and caps them", () => {
    const m = heatmap.update(null, reading(grid(3, 2)), spec({ sort: "value" }), 0);
    expect(m.order).toEqual(["S2", "S1", "S0"]);
    const big = heatmap.update(null, reading(grid(80, 2)), spec(), 0);
    expect(big.order).toHaveLength(MAX_ROWS);
    expect(big.entities).toBe(80);
    expect(heatmap.summary(big, spec())).toContain("(de 80)");
  });

  it("summarises the latest column and the states", () => {
    const s = spec({ label: "Temperatura", unit: "°C", rules: [{ min: 20, max: null, state: "critico" }] });
    const m = heatmap.update(null, reading(grid(3, 2)), s, 0);
    expect(heatmap.summary(m, s)).toMatch(/^Mapa de calor «Temperatura»: 3 filas × 2 columnas, de \d\d:00 a \d\d:01; última columna, más altos: S2 21,00 °C, S1 11,00 °C, S0 1,00 °C; 1 en crítico, 0 en aviso\.$/);
  });

  it("draws far, mid and near with hover, and settles", () => {
    const m = heatmap.update(null, reading(grid(5, 10)), spec(), 0);
    const ctx = fakeCtx();
    expect(heatmap.draw(ctx, m, spec(), frame({ t: 0.1 }))).toBe(true);
    expect(heatmap.draw(ctx, m, spec(), frame({ t: 50, hover: { x: 300, y: 150 } }))).toBe(false);
    expect(heatmap.draw(ctx, m, spec(), frame({ t: 50, lod: "far", body: { x: 0, y: 0, w: 520, h: 300 } }))).toBe(false);
    expect(heatmap.draw(ctx, m, spec(), frame({ t: 50, px: 2 }))).toBe(false);
    expect(heatmap.hit(m, spec(), frame({ t: 50 }), { x: 300, y: 150 })).toMatch(/^S\d\|\d+$/);
    expect(heatmap.hit(m, spec(), frame({ t: 50 }), { x: 2, y: 2 })).toBeNull();
  });

  it("updates and draws 60 sensors × 120 minutes quickly", () => {
    const rows = grid(60, 120);
    const t0 = performance.now();
    const m = heatmap.update(null, reading(rows), spec(), 0);
    heatmap.update(m, reading(grid(60, 120, 1)), spec(), 1);
    const ctx = fakeCtx();
    for (let i = 0; i < 10; i++) heatmap.draw(ctx, m, spec(), frame({ t: 1 + i * 0.05 }));
    expect(performance.now() - t0).toBeLessThan(500);
    expect(m.info.size).toBe(60 * 120);
  });

  it("has a sample its schema accepts and that moves with the step", () => {
    const a = heatmap.sample(0);
    const b = heatmap.sample(3);
    expect(heatmap.schema.safeParse(a.spec).success).toBe(true);
    expect(a.reading.rows).not.toEqual(b.reading.rows);
    expect(heatmap.update(null, a.reading, a.spec, 0).missing).toBeNull();
  });
});
