import { describe, expect, it } from "vitest";
import { detectRoles, type Reading } from "../../live/data";
import { kindOf, mapSpec } from ".";
import { OTHERS } from "./color";
import { kind as scatter, type ScatterSpec } from "./scatter";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const sp = (over: Partial<ScatterSpec> = {}): ScatterSpec => ({ x: "a", y: "b", key: null, series: null, value: null, label: "", trend: false, ...over });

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

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 480, h: 360, body: { x: 0, y: 32, w: 480, h: 328 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over });

const line = [0, 1, 2, 3, 4].map((i) => ({ id: `p${i}`, g: i % 2 ? "u" : "v", a: i, b: String(2 * i + 1), n: i * 10 }));

describe("scatter spec", () => {
  it("fills defaults, refuses unknown fields and is registered", () => {
    expect(scatter.schema.safeParse({ x: "a", y: "b" }).data).toEqual(sp());
    expect(scatter.schema.safeParse({ x: "a", y: "b", color: "red" }).success).toBe(false);
    expect(scatter.schema.safeParse({ x: "a" }).success).toBe(false);
    expect(kindOf("scatter")).toBe(scatter);
  });

  it("takes its axes from the first two number columns", () => {
    const r = reading(line);
    expect(detectRoles(r)).toMatchObject({ x: "a", y: "b" });
    expect(mapSpec({}, "scatter", r)).toMatchObject({ spec: { x: "a", y: "b" } });
  });
});

describe("scatter update", () => {
  it("reads numeric text, fits a line and rounds the axes around the values", () => {
    const m = scatter.update(null, reading(line), sp(), 0);
    expect(m.points.size).toBe(5);
    expect(m.fit).toMatchObject({ a: 1, b: 2 });
    expect(m.fit!.r).toBeCloseTo(1);
    expect(m.x.tlo).toBeLessThan(0);
    expect(m.x.thi).toBeGreaterThan(4);
  });

  it("keeps the last row of each key and moves a known point from where it is", () => {
    const a = scatter.update(null, reading([...line, { id: "p0", g: "v", a: 9, b: 9, n: 1 }]), sp({ key: "id" }), 1);
    expect(a.points.size).toBe(5);
    expect(a.points.get("p0")).toMatchObject({ x: 9, y: 9 });
    const b = scatter.update(a, reading([{ id: "p0", g: "v", a: 1, b: 1, n: 1 }, { id: "z", g: "v", a: 2, b: 2, n: 1 }]), sp({ key: "id" }), 5);
    expect(b).toBe(a);
    expect([b.dots.get("p0")!.phase, b.dots.get("z")!.phase, b.dots.get("p1")!.phase]).toEqual(["update", "enter", "exit"]);
    expect(b.dots.get("p0")!.v.x).toBe(9);
  });

  it("colours by series, folds the small ones into Otros and caps the points", () => {
    const rows = Array.from({ length: 2500 }, (_, i) => ({ a: i, b: i % 7, g: `s${i % 9}` }));
    const m = scatter.update(null, reading(rows), sp({ series: "g" }), 0);
    expect(m.points.size).toBe(2000);
    expect(m.count).toBe(2500);
    expect(m.keys).toHaveLength(6);
    expect(m.keys.at(-1)).toBe(OTHERS);
    expect(m.seriesCount).toBe(9);
  });

  it("has no line with one point or one x, and handles empty rows and a missing column", () => {
    expect(scatter.update(null, reading([{ a: 1, b: 2 }]), sp(), 0).fit).toBeNull();
    expect(scatter.update(null, reading([{ a: 1, b: 2 }, { a: 1, b: 5 }]), sp(), 0).fit).toBeNull();
    expect(scatter.summary(scatter.update(null, reading([], ["a", "b"]), sp(), 0), sp())).toMatch(/sin datos/);
    expect(scatter.update(null, reading([{ a: 1 }]), sp(), 0).missing).toBe("b");
  });
});

describe("scatter summary", () => {
  it("names the point count, both ranges and the correlation", () => {
    const s = sp({ label: "Consumo" });
    expect(scatter.summary(scatter.update(null, reading(line), s, 0), s)).toBe("Dispersión «Consumo»: 5 puntos; a de 0 a 4; b de 1 a 9; correlación r = 1,00, pendiente 2,000.");
  });
});

describe("scatter draw", () => {
  it("draws every level with series, sizes and the trend line, and stops moving once settled", () => {
    const s = sp({ key: "id", series: "g", value: "n", trend: true });
    const m = scatter.update(null, reading(line), s, 0);
    const ctx = fakeCtx();
    expect(scatter.draw(ctx, m, s, frame({ t: 0.1 }))).toBe(true);
    for (const f of [frame({ lod: "far", body: { x: 0, y: 0, w: 480, h: 360 } }), frame({ px: 1.5 }), frame({ hover: { x: 240, y: 180 } })]) scatter.draw(ctx, m, s, f);
    let busy = true;
    for (let i = 0; i < 400 && busy; i++) busy = scatter.draw(ctx, m, s, frame({ t: 100 + i * 0.05, dt: 0.05 }));
    expect(busy).toBe(false);
  });

  it("hits the point under the pointer and nothing away from the points", () => {
    const s = sp({ key: "id" });
    const m = scatter.update(null, reading(line), s, 0);
    scatter.draw(fakeCtx(), m, s, frame({ reduced: true }));
    expect(scatter.hit(m, s, frame(), { x: 48 + 416 / 2, y: 44 + 278 / 2 })).toBe("p2");
    expect(scatter.hit(m, s, frame(), { x: 60, y: 60 })).toBeNull();
  });

  it("draws an empty reading and a missing column without throwing, and has a moving sample", () => {
    for (const r of [reading([], ["a", "b"]), reading([{ a: 1 }])]) expect(scatter.draw(fakeCtx(), scatter.update(null, r, sp(), 0), sp(), frame())).toBe(false);
    const a = scatter.sample(0);
    expect(scatter.schema.safeParse(a.spec).success).toBe(true);
    expect(a.reading.rows[0]).not.toEqual(scatter.sample(3).reading.rows[0]);
  });
});
