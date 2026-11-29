import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kind as map, MAX_UNITS, type MapSpec } from "./map";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({
  columns,
  rows,
  at: "2026-11-29T10:00:00Z",
  rowCount: rows.length,
  truncated: false,
});

const spec = (over: Partial<MapSpec> = {}): MapSpec => ({
  key: "u", lat: "lat", lon: "lon", time: null, state: null, value: null, heading: null,
  label: "", unit: "", decimals: null, rules: [], trail: 4, outline: "none", ...over,
});

function fakeCtx(): CanvasRenderingContext2D {
  const state: Record<string | symbol, unknown> = {};
  return new Proxy(state, {
    get(target, prop) {
      if (prop === "measureText") return (text: string) => ({ width: text.length * 6 });
      if (prop in target) return target[prop];
      return () => {};
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const frame = (over: Partial<Frame> = {}): Frame => ({
  w: 560, h: 380, body: { x: 0, y: 32, w: 560, h: 348 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over,
});

const at = (u: string, lat: number, lon: number, extra: Record<string, unknown> = {}) => ({ u, lat: String(lat), lon: String(lon), ...extra });

describe("map", () => {
  it("keeps units by key, moves them and grows their trail up to its length", () => {
    let m = map.update(null, reading([at("A", -33, -70), at("B", -34, -71)]), spec(), 0);
    expect(m.ents.size).toBe(2);
    for (let i = 1; i <= 6; i++) m = map.update(m, reading([at("A", -33 - i * 0.01, -70), at("B", -34, -71)]), spec(), i * 10);
    const a = m.ents.get("A")!;
    expect(a.pos).toEqual([-70, -33.06]);
    expect(a.trail).toHaveLength(4);
    expect(a.movedAt).toBe(60);
    expect(m.ents.get("B")!.trail).toHaveLength(0);
    expect(a.heading).toBeCloseTo(180, 0);
  });

  it("fades out units that leave and drops rows without a valid position", () => {
    const m = map.update(null, reading([at("A", -33, -70), at("B", -34, -71)]), spec(), 0);
    map.update(m, reading([at("A", -33, -70), { u: "C", lat: "x", lon: "-70" }, at("D", 95, 0)]), spec(), 10);
    expect(m.ents.get("B")!.goneAt).toBe(10);
    expect(m.skipped).toBe(2);
    map.draw(fakeCtx(), m, spec(), frame({ t: 20 }));
    expect(map.draw(fakeCtx(), m, spec(), frame({ t: 21, reduced: true }))).toBe(false);
    expect(m.ents.has("B")).toBe(false);
  });

  it("reads states from text or rules and pulses a unit whose state changes", () => {
    const s = spec({ state: "e" });
    const m = map.update(null, reading([at("A", -33, -70, { e: "en ruta" })]), s, 0);
    expect(m.ents.get("A")!.state).toBe("ok");
    map.update(m, reading([at("A", -33, -70, { e: "sin señal" })]), s, 5);
    expect(m.ents.get("A")).toMatchObject({ state: "critico", stateAt: 5 });
    const r = spec({ value: "v", rules: [{ min: 80, max: null, state: "aviso" }] });
    expect(map.update(null, reading([at("A", -33, -70, { v: "90" })]), r, 0).ents.get("A")!.state).toBe("aviso");
  });

  it("uses the time column for the order of fixes in one reading", () => {
    const s = spec({ time: "ts" });
    const rows = [at("A", -33.2, -70, { ts: "2026-11-29T10:02:00Z" }), at("A", -33, -70, { ts: "2026-11-29T10:00:00Z" }), at("A", -33.1, -70, { ts: "2026-11-29T10:01:00Z" })];
    const e = map.update(null, reading(rows), s, 0).ents.get("A")!;
    expect(e.pos).toEqual([-70, -33.2]);
    expect(e.trail).toEqual([[-70, -33], [-70, -33.1]]);
  });

  it("refits only when units leave the area or gather in a much smaller part", () => {
    const m = map.update(null, reading([at("A", -33, -70), at("B", -34, -71)]), spec(), 0);
    const before = [m.lat.tlo, m.lat.thi];
    map.update(m, reading([at("A", -33.1, -70.1), at("B", -33.9, -70.9)]), spec(), 10);
    expect([m.lat.tlo, m.lat.thi]).toEqual(before);
    map.update(m, reading([at("A", -30, -70), at("B", -34, -71)]), spec(), 20);
    expect(m.lat.thi).toBeGreaterThan(-30);
  });

  it("caps units, keeping flagged ones, and says so", () => {
    const rows = Array.from({ length: MAX_UNITS + 5 }, (_, i) => at(`U${i}`, -33 + (i % 100) * 0.001, -70 + i * 0.0001, { e: i === MAX_UNITS + 4 ? "crítico" : "ok" }));
    const m = map.update(null, reading(rows), spec({ state: "e" }), 0);
    expect(m.ents.size).toBe(MAX_UNITS);
    expect(m.ents.has(`U${MAX_UNITS + 4}`)).toBe(true);
    expect(map.summary(m, spec({ state: "e" }))).toMatch(/3\.000 unidades \(de 3\.005\), 1 en crítico/);
  });

  it("reports a missing column and draws at every level", () => {
    expect(map.update(null, reading([{ u: "A", lat: 1 }]), spec(), 0).missing).toBe("lon");
    const m = map.update(null, reading([at("A", -33, -70), at("B", -33.5, -70.5)]), spec(), 0);
    for (const f of [frame({ lod: "far", px: 3 }), frame({ px: 1.5 }), frame()]) expect(() => map.draw(fakeCtx(), m, spec(), f)).not.toThrow();
    expect(map.hit(m, spec(), frame(), { x: m.drawn[0].x, y: m.drawn[0].y })).toBe(m.drawn[0].key);
  });
});
