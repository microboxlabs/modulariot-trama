import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kind as horizon, MAX_POINTS, MAX_SERIES, type HorizonModel, type HorizonSpec } from "./horizon";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const spec = (over: Partial<HorizonSpec> = {}): HorizonSpec => horizon.schema.parse({ time: "ts", value: "v", series: "s", ...over });

const minute = (i: number) => new Date(Date.UTC(2026, 10, 29, 9, i)).toISOString();

function fakeCtx(): CanvasRenderingContext2D {
  const target: Record<string, unknown> = { measureText: (t: string) => ({ width: t.length * 6 }), globalAlpha: 1 };
  return new Proxy(target, {
    get: (o, k: string) => (k in o ? o[k] : () => undefined),
    set: (o, k: string, v) => {
      o[k] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 520, h: 340, body: { x: 0, y: 32, w: 520, h: 308 }, px: 1, lod: "near", t: 10, dt: 1 / 60, reduced: false, hover: null, ...over });

const rowsOf = (series: number, from: number, to: number, value = (s: number, i: number) => s * 10 + i) =>
  Array.from({ length: series }, (_, s) => Array.from({ length: to - from }, (_, j) => ({ ts: minute(from + j), s: `S${s}`, v: String(value(s, from + j)) }))).flat();

describe("horizon spec", () => {
  it("fills defaults and refuses unknown fields and bad bands", () => {
    expect(spec()).toEqual({ time: "ts", value: "v", series: "s", label: "", unit: "", decimals: null, bands: 3, sort: "name" });
    expect(horizon.schema.safeParse({ time: "ts", value: "v", series: "s", color: 1 }).success).toBe(false);
    expect(horizon.schema.safeParse({ time: "ts", value: "v", series: "s", bands: 6 }).success).toBe(false);
  });

  it("parses and draws its own sample", () => {
    const { spec: s, reading: r } = horizon.sample(2);
    const m = horizon.update(null, r, horizon.schema.parse(s), 0);
    expect(m.lanes.size).toBe(14);
    expect(() => horizon.draw(fakeCtx(), m, horizon.schema.parse(s), frame())).not.toThrow();
  });
});

describe("horizon update", () => {
  it("reads numeric text, sorts rows by name or latest value and keeps the shared scale", () => {
    const r = reading(rowsOf(3, 0, 5));
    expect(horizon.update(null, r, spec(), 0).order).toEqual(["S0", "S1", "S2"]);
    const m = horizon.update(null, r, spec({ sort: "value" }), 0);
    expect(m.order).toEqual(["S2", "S1", "S0"]);
    expect([m.scale.tlo, m.scale.thi]).toEqual([0, 24]);
    expect(m.lanes.get("S1")?.last).toEqual([Date.parse(minute(4)), 14]);
  });

  it("slides: keeps on-screen points left of the new ones so the window glides without a gap", () => {
    const s = spec();
    const a = horizon.update(null, reading(rowsOf(1, 0, 10)), s, 1);
    const b = horizon.update(a, reading(rowsOf(1, 1, 11)), s, 5);
    expect(b).toBe(a);
    expect(b.lanes.get("S0")!.points[0][0]).toBe(Date.parse(minute(0)));
    expect(b.x.lo).toBe(Date.parse(minute(0)));
    expect(b.x.thi).toBe(Date.parse(minute(10)));
  });

  it("caps series and points and says so in the summary", () => {
    const m = horizon.update(null, reading(rowsOf(MAX_SERIES + 5, 0, 2)), spec(), 0);
    expect(m.lanes.size).toBe(MAX_SERIES);
    expect(horizon.summary(m, spec())).toContain(`(de ${MAX_SERIES + 5})`);
    const long = horizon.update(null, reading(rowsOf(1, 0, MAX_POINTS + 20)), spec(), 0);
    expect(long.lanes.get("S0")!.points).toHaveLength(MAX_POINTS);
    expect(long.dropped).toBe(20);
  });

  it("handles a missing column, empty rows and negatives", () => {
    expect(horizon.update(null, reading([{ ts: minute(0), s: "a" }]), spec(), 0).missing).toBe("v");
    expect(horizon.summary(horizon.update(null, reading([], ["ts", "s", "v"]), spec(), 0), spec())).toMatch(/sin datos/);
    const neg = horizon.update(null, reading(rowsOf(1, 0, 4, (_, i) => i - 2)), spec(), 0);
    expect(neg.negative).toBe(true);
  });
});

describe("horizon hover", () => {
  it("finds the row and the nearest point under the pointer", () => {
    const s = spec();
    const m: HorizonModel = horizon.update(null, reading(rowsOf(2, 0, 11)), s, 0);
    const f = frame({ reduced: true });
    horizon.draw(fakeCtx(), m, s, f);
    const hit = horizon.hit(m, s, f, { x: 12 + 496 / 2, y: 32 + 6 + 10 });
    expect(hit).toBe(`S0|${Date.parse(minute(5))}`);
    expect(horizon.hit(m, s, frame({ lod: "far" }), { x: 200, y: 100 })).toBeNull();
  });
});
