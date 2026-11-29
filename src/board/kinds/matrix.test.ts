import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kind as matrix, MAX_CELLS, MAX_GROUPS, type MatrixModel, type MatrixSpec } from "./matrix";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });
const spec = (over: Partial<MatrixSpec> = {}): MatrixSpec => ({ ...(matrix.schema.parse({ key: "id" }) as MatrixSpec), ...over });

function fakeCtx(): CanvasRenderingContext2D {
  return new Proxy({} as Record<string | symbol, unknown>, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === "measureText") return (t: string) => ({ width: t.length * 6 });
      return () => {};
    },
    set(target, prop, value) {
      target[prop] = value;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 520, h: 340, body: { x: 0, y: 32, w: 520, h: 308 }, px: 0.5, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over });

const units = (ids: number[], state = (_: number) => "normal") => ids.map((i) => ({ id: `U-${i}`, zona: i % 2 ? "Norte" : "Sur", carga: i * 10, estado: state(i) }));
const range = (n: number, from = 0) => Array.from({ length: n }, (_, i) => i + from);
const slots = (m: MatrixModel) => new Map([...m.cells.values()].map((c) => [c.key, `${c.group}:${c.slot}`]));
const st = spec({ value: "carga", state: "estado", category: "zona" });

describe("matrix", () => {
  it("validates its spec with defaults and refuses unknown fields", () => {
    expect(matrix.schema.parse({ key: "id" })).toEqual({ key: "id", value: null, state: null, category: null, time: null, label: "", unit: "", decimals: null, rules: [], states: [] });
    expect(matrix.schema.safeParse({ key: "id", shape: "hex" }).success).toBe(false);
    expect(matrix.schema.safeParse({}).success).toBe(false);
  });

  it("handles empty rows and a missing column", () => {
    expect(matrix.summary(matrix.update(null, reading([], ["id"]), spec(), 0), spec())).toMatch(/sin datos/);
    expect(matrix.update(null, reading([{ id: "a" }]), spec({ value: "v" }), 0).missing).toBe("v");
  });

  it("keeps each cell in its slot when others leave and gives a new key the first free slot", () => {
    const a = matrix.update(null, reading(units(range(10))), st, 1);
    const before = slots(a);
    const b = matrix.update(a, reading(units(range(10).filter((i) => i !== 2))), st, 5);
    expect(b.cells.get("U-2")!.goneAt).toBe(5);
    for (const [k, v] of slots(b)) expect(v).toBe(before.get(k));
    const c = matrix.update(b, reading(units([...range(10).filter((i) => i !== 2), 20])), st, 10);
    expect(c.cells.has("U-2")).toBe(false);
    expect(slots(c).get("U-20")).toBe(before.get("U-2"));
    expect(c.cells.get("U-20")!.bornAt).toBe(10);
  });

  it("closes gaps when a group loses many cells and animates the move", () => {
    const a = matrix.update(null, reading(units(range(40))), st, 1);
    const b = matrix.update(a, reading(units(range(40).filter((i) => i >= 24))), st, 5);
    matrix.update(b, reading(units(range(40).filter((i) => i >= 24))), st, 10);
    const moved = [...b.cells.values()].filter((c) => c.from);
    expect(moved.length).toBeGreaterThan(0);
    expect(Math.max(...b.groups.map((g) => g.slots.length))).toBe(8);
  });

  it("colours by state, pulses a change of state and counts states in the summary", () => {
    const a = matrix.update(null, reading(units(range(6))), st, 1);
    const b = matrix.update(a, reading(units(range(6), (i) => (i === 3 ? "crítico" : "ok"))), st, 5);
    expect(b.cells.get("U-3")).toMatchObject({ state: "critico", pulseAt: 5 });
    expect(b.cells.get("U-1")!.pulseAt).toBe(-Infinity);
    expect(matrix.summary(b, st)).toBe("Matriz «estado»: 6 elementos en 2 grupos; 1 en crítico, 5 en normal; peores: U-3 (30).");
  });

  it("maps state values to states, including a grey one for units without signal", () => {
    const s = spec({ state: "estado", states: [{ value: "apagado", state: "inactivo" }, { value: "normal", state: "aviso" }] });
    const m = matrix.update(null, reading(units(range(3), (i) => ["apagado", "normal", "ok"][i])), s, 0);
    expect([...m.cells.values()].map((c) => c.state)).toEqual(["inactivo", "aviso", "ok"]);
    expect(matrix.summary(m, s)).toMatch(/1 en aviso, 1 en normal, 1 sin señal/);
  });

  it("takes states from rules on the value", () => {
    const s = spec({ value: "carga", rules: [{ min: 40, max: null, state: "aviso" }] });
    const m = matrix.update(null, reading(units(range(6))), s, 0);
    expect([...m.cells.values()].filter((c) => c.state === "aviso").map((c) => c.key)).toEqual(["U-4", "U-5"]);
  });

  it("caps cells and folds small groups", () => {
    const rows = range(MAX_CELLS + 10).map((i) => ({ id: `E${i}`, g: `G${i % 20}` }));
    const m = matrix.update(null, reading(rows), spec({ category: "g" }), 0);
    expect(m.cells.size).toBe(MAX_CELLS);
    expect(m.total).toBe(MAX_CELLS + 10);
    expect(m.groups).toHaveLength(MAX_GROUPS);
    expect(m.groups.at(-1)!.name).toBe("Otros");
    expect(matrix.summary(m, spec({ category: "g" }))).toContain(`se muestran 4.000 de 4.010`);
  });

  it("draws at every level of detail and hits the cell under the pointer", () => {
    const m = matrix.update(null, reading(units(range(200))), st, 0);
    for (const lod of ["far", "near"] as const) matrix.draw(fakeCtx(), m, st, frame({ lod, px: lod === "far" ? 4 : 0.5 }));
    const f = frame();
    let hit: string | null = null;
    for (let y = 60; y < 300 && !hit; y += 3) hit = matrix.hit(m, st, f, { x: 20, y });
    expect(hit).toMatch(/^U-/);
    expect(matrix.hit(m, st, frame({ lod: "far" }), { x: 20, y: 80 })).toBeNull();
  });

  it("builds and draws 2,000 cells quickly", () => {
    const rows = range(2000).map((i) => ({ id: `E${i}`, g: `G${i % 6}`, v: i % 97, estado: i % 50 === 0 ? "crítico" : "ok" }));
    const s = spec({ category: "g", value: "v", state: "estado" });
    const t0 = performance.now();
    const m = matrix.update(null, reading(rows), s, 0);
    matrix.update(m, reading(rows), s, 1);
    matrix.draw(fakeCtx(), m, s, frame());
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
