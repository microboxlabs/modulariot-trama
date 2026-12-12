import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kind as treemap, LEAF_CAP, type TreemapModel, type TreemapSpec } from "./treemap";
import { SEP } from "./tree";
import type { Frame } from "./types";

const at = (...names: string[]) => names.join(SEP);

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const spec = (over: Partial<TreemapSpec> = {}): TreemapSpec => ({ parent: null, category: "cat", key: "item", value: "v", state: null, label: "Stock", unit: "", decimals: null, rules: [], ...over });

/** A 2D context that accepts every call and measures text at 6 units per character. */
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

const rows = [
  { cat: "A", item: "a1", v: "10.50" },
  { cat: "A", item: "a2", v: 20 },
  { cat: "B", item: "b1", v: 30 },
];

describe("treemap spec", () => {
  it("fills defaults and refuses unknown fields and missing roles", () => {
    expect(treemap.schema.parse({ category: "c", key: "k", value: "v" })).toEqual({ parent: null, category: "c", key: "k", value: "v", state: null, label: "", unit: "", decimals: null, rules: [] });
    expect(treemap.schema.safeParse({ category: "c", key: "k", value: "v", color: "red" }).success).toBe(false);
    expect(treemap.schema.safeParse({ category: "c", value: "v" }).success).toBe(false);
  });
});

describe("treemap update", () => {
  it("builds groups and leaves from numeric text and sums repeated paths", () => {
    const m = treemap.update(null, reading([...rows, { cat: "B", item: "b1", v: "5" }]), spec(), 0);
    expect(m.total).toBeCloseTo(65.5);
    expect(m.root!.children!.map((g) => [g.data.name, g.value])).toEqual([["A", 30.5], ["B", 35]]);
    expect(m.decimals).toBe(2);
  });

  it("keeps the model, the zoom and the first-seen order between readings; new and gone leaves enter and leave", () => {
    const s = spec();
    const a = treemap.update(null, reading(rows), s, 0);
    treemap.draw(fakeCtx(), a, s, frame({ t: 0 }));
    a.zoom = "A";
    const b = treemap.update(a, reading([{ cat: "B", item: "b1", v: 99 }, { cat: "A", item: "a2", v: 1 }, { cat: "A", item: "a3", v: 4 }]), s, 1);
    expect(b).toBe(a);
    expect(b.root!.children!.map((g) => g.data.name)).toEqual(["A", "B"]);
    treemap.draw(fakeCtx(), b, s, frame({ t: 1 }));
    expect(b.tiles.get(at("A", "a3"))?.phase).toBe("enter");
    expect(b.tiles.get(at("A", "a1"))?.phase).toBe("exit");
    expect(b.zoom).toBe("A");
    treemap.draw(fakeCtx(), b, s, frame({ t: 5 }));
    expect(b.tiles.get(at("A", "a1"))).toBeUndefined();
  });

  it("handles a missing column, no rows, one row and a parent level", () => {
    expect(treemap.update(null, reading([{ cat: "A", item: "x" }]), spec(), 0).missing).toBe("v");
    const none = treemap.update(null, reading([], ["cat", "item", "v"]), spec(), 0);
    expect(treemap.summary(none, spec())).toMatch(/sin datos/);
    expect(treemap.draw(fakeCtx(), none, spec(), frame())).toBe(false);
    const one = treemap.update(null, reading([{ cat: "A", item: "x", v: 3 }]), spec(), 0);
    expect(one.root!.leaves()).toHaveLength(1);
    const deep = treemap.update(null, reading([{ p: "N", cat: "A", item: "x", v: 3 }]), spec({ parent: "p" }), 0);
    expect(deep.root!.leaves()[0].data.path).toBe(at("N", "A", "x"));
  });

  it("colours by state from rules and a state column", () => {
    const m = treemap.update(null, reading([...rows, { cat: "B", item: "b2", v: 1, st: "crítico" }], ["cat", "item", "v", "st"]), spec({ state: "st", rules: [{ min: 25, max: null, state: "aviso" }] }), 0);
    const states = Object.fromEntries(m.root!.leaves().map((l) => [l.data.name, l.data.state]));
    expect(states).toEqual({ a1: null, a2: null, b1: "aviso", b2: "critico" });
    expect(treemap.summary(m, spec())).toContain("1 en crítico, 1 en aviso");
  });

  it("folds the smallest leaves into Otros above the cap", () => {
    const many = Array.from({ length: LEAF_CAP + 200 }, (_, i) => ({ cat: `G${i % 4}`, item: `i${i}`, v: i + 1 }));
    const m = treemap.update(null, reading(many), spec(), 0);
    expect(m.shown).toBeLessThanOrEqual(LEAF_CAP);
    expect(m.leaves).toBe(LEAF_CAP + 200);
    expect(m.root!.leaves().filter((l) => l.data.name === "Otros")).toHaveLength(4);
    expect(m.total).toBe(((LEAF_CAP + 200) * (LEAF_CAP + 201)) / 2);
  });
});

describe("treemap interaction", () => {
  const s = spec();
  const ready = (): TreemapModel => {
    const m = treemap.update(null, reading(rows), s, 0);
    treemap.draw(fakeCtx(), m, s, frame());
    return m;
  };

  it("hits leaves, zooms into a group on click and out from the breadcrumb", () => {
    const m = ready();
    const tile = m.tiles.get(at("B", "b1"))!.to;
    const p = { x: 10 + (tile.x0 + tile.x1) / 2, y: 32 + 6 + 20 + (tile.y0 + tile.y1) / 2 };
    expect(treemap.hit(m, s, frame(), p)).toBe(at("B", "b1"));
    expect(treemap.click!(m, s, frame(), p)).toBe(true);
    expect(m.zoom).toBe("B");
    expect(treemap.summary(m, s)).toContain("acercada a B");
    expect(treemap.click!(m, s, frame(), { x: 200, y: 32 + 12 })).toBe(true);
    expect(m.zoom).toBe("");
    expect(treemap.click!(m, s, frame(), { x: 200, y: 32 + 12 })).toBe(false);
  });

  it("summarises groups, shares and the biggest leaf", () => {
    expect(treemap.summary(ready(), s)).toBe("Jerarquía «Stock»: total 60,50 en 2 grupos y 3 elementos; mayores A 30,50 (50 %), B 30,00 (50 %); elemento mayor B › b1 30,00.");
  });

  it("draws far, mid and near and stops animating once settled", () => {
    const m = ready();
    for (const f of [frame({ lod: "far", body: { x: 0, y: 0, w: 480, h: 360 } }), frame({ px: 2 }), frame({ hover: { x: 100, y: 120 } })]) {
      expect(() => treemap.draw(fakeCtx(), m, s, f)).not.toThrow();
    }
    expect(treemap.draw(fakeCtx(), m, s, frame({ t: 50 }))).toBe(false);
  });

  it("updates and draws 600 leaves quickly", () => {
    const many = Array.from({ length: 600 }, (_, i) => ({ p: `P${i % 3}`, cat: `C${i % 12}`, item: `i${i}`, v: (i % 97) + 1 }));
    const sp = spec({ parent: "p" });
    const t0 = performance.now();
    const m = treemap.update(null, reading(many), sp, 0);
    treemap.draw(fakeCtx(), m, sp, frame({ t: 0.3 }));
    treemap.update(m, reading(many.map((r, i) => ({ ...r, v: r.v + (i % 5) }))), sp, 1);
    treemap.draw(fakeCtx(), m, sp, frame({ t: 1.3 }));
    expect(performance.now() - t0).toBeLessThan(400);
  });
});
