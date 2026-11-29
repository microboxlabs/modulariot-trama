import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kind as beeswarm, MAX_DOTS, type BeeswarmModel, type BeeswarmSpec } from "./beeswarm";
import type { Frame } from "./types";

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const spec = (over: Partial<BeeswarmSpec> = {}): BeeswarmSpec => {
  const parsed = beeswarm.schema.safeParse({ key: "u", value: "v", ...over });
  if (!parsed.success) throw new Error(parsed.error.message);
  return parsed.data;
};

const RULES = [
  { min: 8, max: null, state: "critico" as const },
  { min: 6, max: 8, state: "aviso" as const },
];

/** A 2D context that accepts every call and measures text at 6 units a character. */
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

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 520, h: 260, body: { x: 0, y: 32, w: 520, h: 228 }, px: 1, lod: "near", t: 10, dt: 1 / 60, reduced: false, hover: null, ...over });

const units = (n: number, value: (i: number) => unknown) => Array.from({ length: n }, (_, i) => ({ u: `U-${i}`, v: value(i) }));

describe("beeswarm spec", () => {
  it("fills defaults and refuses unknown fields", () => {
    expect(spec()).toEqual({ key: "u", value: "v", time: null, state: null, label: "", unit: "", decimals: null, rules: [], min: null, max: null });
    expect(beeswarm.schema.safeParse({ key: "u", value: "v", color: "red" }).success).toBe(false);
    expect(beeswarm.schema.safeParse({ value: "v" }).success).toBe(false);
  });

  it("parses its own sample", () => {
    const { spec: s, reading: r } = beeswarm.sample(3);
    expect(beeswarm.schema.safeParse(s).success).toBe(true);
    expect(beeswarm.update(null, r, beeswarm.schema.parse(s), 0).dots.size).toBe(60);
  });
});

describe("beeswarm update", () => {
  it("keeps dots by key, adds new ones and lets missing ones leave", () => {
    const s = spec({ rules: RULES });
    const a = beeswarm.update(null, reading([{ u: "A", v: "1.5" }, { u: "B", v: "7" }]), s, 1);
    beeswarm.draw(fakeCtx(), a, s, frame({ t: 1 }));
    const dotA = a.dots.get("A");
    const b = beeswarm.update(a, reading([{ u: "A", v: "9.25" }, { u: "C", v: "2" }]), s, 5);
    expect(b).toBe(a);
    expect(b.dots.get("A")).toBe(dotA);
    expect(b.dots.get("A")).toMatchObject({ value: 9.25, state: "critico", was: null, stateAt: 5 });
    expect(b.dots.get("C")).toMatchObject({ born: 5, placed: false });
    expect(b.dots.has("B")).toBe(false);
    expect(b.leaving.map((l) => l.key)).toEqual(["B"]);
    expect(b.counts).toEqual({ ok: 0, aviso: 0, critico: 1, inactivo: 0 });
  });

  it("takes the latest row per key by time and reads the state column when no rule applies", () => {
    const rows = [
      { u: "A", v: "3", e: "normal", ts: "2026-11-29T10:00:00Z" },
      { u: "A", v: "4", e: "alerta", ts: "2026-11-29T10:01:00Z" },
      { u: "B", v: "9", e: "ok", ts: "2026-11-29T10:00:00Z" },
    ];
    const m = beeswarm.update(null, reading(rows), spec({ time: "ts", state: "e", rules: [{ min: 8, max: null, state: "critico" }] }), 0);
    expect(m.dots.get("A")).toMatchObject({ value: 4, state: "aviso" });
    expect(m.dots.get("B")?.state).toBe("critico");
  });

  it("handles a missing column, no rows and one row", () => {
    expect(beeswarm.update(null, reading([{ u: "A" }]), spec(), 0).missing).toBe("v");
    const none = beeswarm.update(null, reading([], ["u", "v"]), spec(), 0);
    expect(beeswarm.summary(none, spec())).toMatch(/sin datos/);
    expect(beeswarm.draw(fakeCtx(), none, spec(), frame())).toBe(false);
    const one = beeswarm.update(null, reading([{ u: "A", v: 5 }]), spec(), 0);
    expect(one.x.tlo).toBeLessThan(5);
    expect(one.x.thi).toBeGreaterThan(5);
    beeswarm.draw(fakeCtx(), one, spec(), frame());
    expect(one.dots.get("A")!.placed).toBe(true);
  });

  it("caps large readings, keeping every flagged dot", () => {
    const rows = units(5000, (i) => (i % 500 === 0 ? 9 : (i % 50) / 10));
    const m = beeswarm.update(null, reading(rows), spec({ rules: RULES }), 0);
    expect(m.dots.size).toBe(MAX_DOTS);
    expect(m.total).toBe(5000);
    expect([...m.dots.values()].filter((d) => d.state === "critico")).toHaveLength(10);
  });
});

describe("beeswarm summary", () => {
  it("names the flagged elements first", () => {
    const s = spec({ rules: RULES, label: "Temperatura", unit: "°C", decimals: 1 });
    const m = beeswarm.update(null, reading([{ u: "A", v: 3 }, { u: "B", v: 8.5 }, { u: "C", v: 6.5 }]), s, 0);
    expect(beeswarm.summary(m, s)).toBe("Enjambre «Temperatura»: 3 elementos de 3,0 a 8,5 °C; 1 en crítico, 1 en aviso (B 8,5 °C, C 6,5 °C).");
  });

  it("lists the largest values without states", () => {
    const m = beeswarm.update(null, reading([{ u: "A", v: 3 }, { u: "B", v: 8 }]), spec(), 0);
    expect(beeswarm.summary(m, spec())).toBe("Enjambre «v»: 2 elementos de 3 a 8; mayores: B 8, A 3.");
  });
});

describe("beeswarm draw", () => {
  it("settles, then moves only after a new reading and stops moving", () => {
    const s = spec({ rules: RULES });
    const m: BeeswarmModel = beeswarm.update(null, reading(units(40, (i) => i / 5)), s, -Infinity);
    const ctx = fakeCtx();
    expect(beeswarm.draw(ctx, m, s, frame({ t: 100 }))).toBe(false);
    beeswarm.update(m, reading(units(40, (i) => (40 - i) / 5)), s, 100);
    expect(beeswarm.draw(ctx, m, s, frame({ t: 100.02 }))).toBe(true);
    let busy = true;
    for (let i = 0; i < 600 && busy; i++) busy = beeswarm.draw(ctx, m, s, frame({ t: 100.02 + i / 60 }));
    expect(busy).toBe(false);
    for (const d of m.dots.values()) {
      expect(d.y).toBeGreaterThanOrEqual(m.box!.y);
      expect(d.y).toBeLessThanOrEqual(m.box!.y + m.box!.h);
    }
  });

  it("finds the dot under the pointer and draws far and reduced views", () => {
    const s = spec({ rules: RULES });
    const m = beeswarm.update(null, reading(units(20, (i) => i / 2)), s, 0);
    const ctx = fakeCtx();
    beeswarm.draw(ctx, m, s, frame({ t: 5 }));
    const d = m.dots.get("U-7")!;
    expect(beeswarm.hit(m, s, frame(), { x: d.x, y: d.y })).toBe("U-7");
    expect(beeswarm.hit(m, s, frame(), { x: -50, y: -50 })).toBeNull();
    beeswarm.draw(ctx, m, s, frame({ hover: { x: d.x, y: d.y } }));
    expect(beeswarm.draw(ctx, m, s, frame({ lod: "far", px: 3, body: { x: 0, y: 0, w: 520, h: 260 }, t: 20 }))).toBe(false);
    beeswarm.update(m, reading(units(20, (i) => i)), s, 30);
    expect(beeswarm.draw(ctx, m, s, frame({ t: 31, reduced: true }))).toBe(false);
  });

  it("updates and draws 2,000 dots within budget", () => {
    const s = spec({ rules: RULES });
    const first = reading(units(5000, (i) => (Math.sin(i) * 5 + 5).toFixed(2)));
    const second = reading(units(5000, (i) => (Math.cos(i) * 5 + 5).toFixed(2)));
    const ctx = fakeCtx();
    const run = () => {
      const t0 = performance.now();
      const m = beeswarm.update(null, first, s, 0);
      beeswarm.draw(ctx, m, s, frame({ t: 1 }));
      beeswarm.update(m, second, s, 2);
      for (let i = 0; i < 10; i++) beeswarm.draw(ctx, m, s, frame({ t: 2 + i / 60 }));
      expect(m.dots.size).toBe(MAX_DOTS);
      return performance.now() - t0;
    };
    // Other test files share the CPU, and load only ever adds time, so the fastest of three runs measures the work.
    const fastest = Math.min(run(), run(), run());
    expect(fastest).toBeLessThan(1500);
  });
});
