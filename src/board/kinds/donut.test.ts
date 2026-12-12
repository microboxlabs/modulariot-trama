import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kindOf } from ".";
import { OTHERS } from "./color";
import { kind as donut, LEAF_CAP, type DonutModel, type DonutSpec } from "./donut";
import { placeCallouts, type Callout } from "./donut.labels";
import { fakeCtx } from "./fakectx";
import { SEP } from "./tree";
import type { Frame } from "./types";

const at = (...names: string[]) => names.join(SEP);

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const sp = (over: Partial<DonutSpec> = {}): DonutSpec => ({ parent: null, category: "c", key: null, value: "v", label: "", unit: "", decimals: null, shape: "donut", labels: "none", figure: "share", perspective: "flat", pull: null, ...over });

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 420, h: 260, body: { x: 0, y: 32, w: 420, h: 228 }, px: 1, lod: "near", t: 100, dt: 0.016, reduced: false, hover: null, ...over });

/** Centre and outer radius of the chart in `frame()` with no labels: 12 of padding and 7 of room for a lifted part. */
const CX = 210;
const CY = 146;
const R = 95;

const rowsOf = (pairs: [string, number | string][]) => pairs.map(([c, v]) => ({ c, v }));
const tops = (m: DonutModel) => (m.root?.children ?? []).map((n) => [n.data.name, n.value]);

const nested = [
  { g: "A", c: "a1", v: 30 },
  { g: "A", c: "a2", v: 20 },
  { g: "B", c: "b1", v: 40 },
  { g: "B", c: "b2", v: 10 },
];
const rings = (over: Partial<DonutSpec> = {}) => sp({ parent: "g", ...over });

/** Draws until nothing moves, at most `seconds`. */
function settle(m: DonutModel, s: DonutSpec, from = 100, seconds = 20): boolean {
  let busy = true;
  for (let i = 0; i < seconds / 0.05 && busy; i++) busy = donut.draw(fakeCtx(), m, s, frame({ t: from + i * 0.05, dt: 0.05 }));
  return busy;
}

describe("donut spec", () => {
  it("fills defaults, refuses unknown fields and is registered", () => {
    expect(donut.schema.safeParse({ category: "c", value: "v" }).data).toEqual(sp({ labels: "around" }));
    expect(donut.schema.safeParse({ category: "c", value: "v", shape: "ring" }).success).toBe(false);
    expect(donut.schema.safeParse({ value: "v" }).success).toBe(false);
    expect(kindOf("donut")).toBe(donut);
  });
});

describe("donut update", () => {
  it("sums rows per category, biggest first, and leaves out values at or below zero", () => {
    const m = donut.update(null, reading(rowsOf([["a", "10.5"], ["b", 30], ["a", 4.5], ["c", -8], ["d", 0]])), sp(), 0);
    expect(tops(m)).toEqual([["b", 30], ["a", 15]]);
    expect(m.total).toBe(45);
    expect(m.decimals).toBe(1);
  });

  it("folds the smallest categories into Otros, added to a category of that name and drawn last", () => {
    const m = donut.update(null, reading(rowsOf([[OTHERS, 100], ["a", 90], ["b", 80], ["c", 70], ["d", 60], ["e", 50], ["f", 40]])), sp(), 0);
    expect(tops(m)).toEqual([["a", 90], ["b", 80], ["c", 70], ["d", 60], [OTHERS, 190]]);
    expect(m.total).toBe(490);
    expect(m.count).toBe(7);
  });

  it("keeps arcs by path between readings, and handles empty rows and a missing column", () => {
    const a = donut.update(null, reading(rowsOf([["a", 1], ["b", 2]])), sp(), 1);
    const b = donut.update(a, reading(rowsOf([["b", 5], ["z", 1]])), sp(), 5);
    expect(b).toBe(a);
    expect([b.arcs.get("a")!.phase, b.arcs.get("b")!.phase, b.arcs.get("z")!.phase]).toEqual(["exit", "update", "enter"]);
    expect(donut.summary(donut.update(null, reading([], ["c", "v"]), sp(), 0), sp())).toMatch(/sin datos/);
    expect(donut.update(null, reading([{ c: "x" }]), sp(), 0).missing).toBe("v");
  });

  it("lays the levels out as rings: groups by size, each part inside the turn of its group", () => {
    const m = donut.update(null, reading(nested), rings(), -Infinity);
    expect(tops(m)).toEqual([["A", 50], ["B", 50]]);
    expect([...m.nodes.keys()]).toEqual(["", "A", "B", at("A", "a1"), at("A", "a2"), at("B", "b1"), at("B", "b2")]);
    const a = m.arcs.get("A")!.v;
    const a2 = m.arcs.get(at("A", "a2"))!.v;
    expect(a.a0).toBe(0);
    expect(a.a1).toBeCloseTo(Math.PI);
    expect(a2.a0).toBeCloseTo(Math.PI * 0.6);
    expect(a2.a1).toBeCloseTo(Math.PI);
    expect(a2.r0).toBeCloseTo(a.r1);
    expect(a2.r1).toBe(1);
    expect(a.r0).toBe(0.4);
    expect(a2.s).toBeLessThan(m.arcs.get(at("A", "a1"))!.v.s);
  });

  it("folds groups past the palette into Otros with their parts, and the smallest parts above the cap", () => {
    const many = Array.from({ length: 8 }, (_, g) => [{ g: `G${g}`, c: "x", v: 10 + g }, { g: `G${g}`, c: "y", v: 1 }]).flat();
    const m = donut.update(null, reading(many), rings(), 0);
    expect(tops(m).map(([name]) => name)).toEqual(["G7", "G6", "G5", "G4", "G3", OTHERS]);
    expect(m.nodes.get(at(OTHERS, "x"))!.value).toBe(33);
    expect(m.count).toBe(8);
    const wide = Array.from({ length: LEAF_CAP + 60 }, (_, i) => ({ g: i % 2 ? "A" : "B", c: `p${i}`, v: 1 + i }));
    const capped = donut.update(null, reading(wide), rings(), 0);
    expect(capped.shown).toBe(LEAF_CAP - 1);
    expect(capped.leaves).toBe(LEAF_CAP + 60);
    expect(capped.nodes.get(at("A", OTHERS))!.value).toBeGreaterThan(0);
    expect(capped.total).toBe(wide.reduce((a, r) => a + r.v, 0));
  });
});

describe("donut leaf cap", () => {
  const deep = (over: Partial<DonutSpec> = {}) => rings({ key: "k", ...over });

  it("stays under the cap when most groups hold one part: their parts add up in one Otros of the parent", () => {
    const rows = Array.from({ length: LEAF_CAP + 60 }, (_, i) => ({ g: "A", c: `c${i}`, k: "k", v: i + 1 }));
    const m = donut.update(null, reading(rows), deep(), 0);
    expect(m.root!.leaves()).toHaveLength(LEAF_CAP - 1);
    expect(m.shown).toBeLessThan(m.leaves);
    expect(m.nodes.get(at("A", OTHERS, OTHERS))!.value).toBe((62 * 63) / 2);
    expect(m.nodes.get(at("A", "c62", "k"))!.value).toBe(63);
    expect(m.total).toBe(rows.reduce((a, r) => a + r.v, 0));
  });

  it("adds the rest to a part already named Otros, so no two parts share a path", () => {
    const rows = [{ g: "A", c: OTHERS, v: 9000 }, ...Array.from({ length: LEAF_CAP + 20 }, (_, i) => ({ g: "A", c: `p${i}`, v: i + 1 }))];
    const m = donut.update(null, reading(rows), rings(), 0);
    const paths = m.root!.leaves().map((n) => n.data.path);
    expect(new Set(paths).size).toBe(paths.length);
    expect(m.arcs.size).toBe(paths.length + 1);
    expect(m.nodes.get(at("A", OTHERS))!.value).toBeGreaterThan(9000);
    expect(m.total).toBe(rows.reduce((a, r) => a + r.v, 0));
  });
});

describe("donut rows", () => {
  it("keeps apart names that hold the sign shown between the names of a path", () => {
    const m = donut.update(null, reading([{ g: "A›B", c: "C", v: 10 }, { g: "A", c: "B›C", v: 20 }]), rings(), 0);
    expect(tops(m)).toEqual([["A", 20], ["A›B", 10]]);
  });

  it("leaves out a number too large to hold", () => {
    const m = donut.update(null, reading(rowsOf([["a", "1e309"], ["b", 10]])), sp(), 0);
    expect(tops(m)).toEqual([["b", 10]]);
    expect(m.total).toBe(10);
  });
});

describe("donut summary", () => {
  it("ranks the shares by value, Otros included", () => {
    const m = donut.update(null, reading(rowsOf([["a", 10], ["b", 9], ["c", 8], ["d", 7], ["e", 6], ["f", 6], ["g", 6]])), sp(), 0);
    expect(tops(m).at(-1)).toEqual([OTHERS, 12]);
    expect(donut.summary(m, sp())).toMatch(/; Otros 23 %, a 19 %, b 17 %\.$/);
  });

  it("names the category count, the total and the three biggest shares", () => {
    const s = sp({ label: "Atrasos", unit: "h" });
    const m = donut.update(null, reading(rowsOf([["a", 50], ["b", 30], ["c", 15], ["d", 5]])), s, 0);
    expect(donut.summary(m, s)).toBe("Dona «Atrasos»: 4 categorías, total 100 h; a 50 %, b 30 %, c 15 %.");
  });

  it("names groups, the biggest part and the zoomed group of a view with rings", () => {
    const s = rings({ label: "Carga" });
    const m = donut.update(null, reading(nested), s, -Infinity);
    expect(donut.summary(m, s)).toBe("Dona «Carga»: total 100 en 2 grupos y 4 elementos; mayores A 50 %, B 50 %; parte mayor B › b1 40 %.");
    m.zoom = "B";
    expect(donut.summary(m, s)).toMatch(/; acercada a B\.$/);
  });
});

describe("donut interaction", () => {
  it("hits a slice by its angle, a part by its line of the list, and nothing in the hole", () => {
    const s = sp();
    const m = donut.update(null, reading(rowsOf([["a", 50], ["b", 25], ["c", 25]])), s, -Infinity);
    expect(donut.hit(m, s, frame(), { x: CX + R - 15, y: CY })).toBe("a");
    expect(donut.hit(m, s, frame(), { x: CX + R + 1, y: CY })).toBeNull();
    expect(donut.hit(m, s, frame(), { x: CX - 55, y: CY + 55 })).toBe("b");
    expect(donut.hit(m, s, frame(), { x: CX - 55, y: CY - 55 })).toBe("c");
    expect(donut.hit(m, s, frame(), { x: CX, y: CY })).toBeNull();
    expect(donut.hit(m, s, frame({ lod: "far" }), { x: CX + 80, y: CY })).toBeNull();
    const listed = sp({ labels: "list" });
    expect(donut.hit(m, listed, frame(), { x: 300, y: CY - 20 })).toBe("a");
    expect(donut.hit(m, listed, frame(), { x: 300, y: CY + 20 })).toBe("c");
  });

  it("hits through the tilt: the chart is wider, lower, and its far and near edges come closer", () => {
    const s = sp({ perspective: "tilted" });
    const m = donut.update(null, reading(rowsOf([["a", 60], ["b", 40]])), s, -Infinity);
    const flat = donut.update(null, reading(rowsOf([["a", 60], ["b", 40]])), sp(), -Infinity);
    // Tilted, the chart keeps 0.58 of its height and has a wall of 0.2 of its radius: radius 139.7, centre at y 132.
    const side = { x: CX + 120, y: 146 };
    expect(donut.hit(flat, sp(), frame(), side)).toBeNull();
    expect(donut.hit(m, s, frame(), side)).toBe("a");
    expect(donut.hit(m, s, frame(), { x: CX - 110, y: 132 })).toBe("b");
    expect(donut.hit(m, s, frame(), { x: CX - 5, y: 132 + 0.58 * 100 })).toBe("a");
    expect(donut.hit(m, s, frame(), { x: CX - 5, y: 132 + 0.58 * 60 })).toBeNull();
    expect(donut.hit(m, s, frame(), { x: CX - 5, y: 132 + 0.58 * 145 })).toBeNull();
  });

  it("zooms into a group on click, out from the centre, and keeps the zoom between readings", () => {
    const s = rings();
    const m = donut.update(null, reading(nested), s, -Infinity);
    const onB = { x: CX - 50, y: CY };
    expect(donut.hit(m, s, frame(), onB)).toBe("B");
    expect(donut.click!(m, s, frame({ reduced: true }), onB)).toBe(true);
    expect(m.zoom).toBe("B");
    donut.draw(fakeCtx(), m, s, frame({ reduced: true }));
    const b1 = m.arcs.get(at("B", "b1"))!.v;
    expect([b1.a0, b1.r1]).toEqual([0, 1]);
    expect(b1.a1).toBeCloseTo(Math.PI * 1.6);
    expect(m.arcs.get(at("A", "a1"))!.v.a1 - m.arcs.get(at("A", "a1"))!.v.a0).toBe(0);
    expect(m.arcs.get("B")!.v).toMatchObject({ a0: 0, a1: Math.PI * 2, r0: 0 });
    expect(donut.hit(m, s, frame(), { x: CX, y: CY })).toBeNull();
    expect(donut.click!(m, s, frame(), { x: CX + 80, y: CY })).toBe(false);
    expect(donut.update(m, reading(nested), s, 200).zoom).toBe("B");
    expect(donut.click!(m, s, frame({ reduced: true }), { x: CX, y: CY })).toBe(true);
    expect(m.zoom).toBe("");
    expect(donut.update(m, reading(nested.filter((r) => r.g === "A")), s, 300).zoom).toBe("");
  });

  it("goes to the group of a clicked part, and has nothing to zoom into with one ring", () => {
    const m = donut.update(null, reading(nested), rings(), -Infinity);
    expect(donut.hit(m, rings(), frame(), { x: CX + 85, y: CY })).toBe(at("A", "a1"));
    expect(donut.click!(m, rings(), frame(), { x: CX + 85, y: CY })).toBe(true);
    expect(m.zoom).toBe("A");
    const flat = donut.update(null, reading(rowsOf([["a", 50], ["b", 50]])), sp(), -Infinity);
    expect(donut.click!(flat, sp(), frame(), { x: CX + 80, y: CY })).toBe(false);
  });

  it("lifts the hovered part and the pulled one, and lets them back", () => {
    const s = rings({ pull: "B" });
    const m = donut.update(null, reading(nested), s, -Infinity);
    donut.draw(fakeCtx(), m, s, frame({ reduced: true, hover: { x: CX + 85, y: CY } }));
    expect([...m.lift]).toEqual([[at("A", "a1"), 1], ["B", 1]]);
    expect(donut.hit(m, s, frame(), { x: CX + 85, y: CY })).toBe(at("A", "a1"));
    expect(settle(m, s)).toBe(false);
    expect([...m.lift]).toEqual([["B", 1]]);
  });

  it("carries the model across a change of shape or tilt and starts over when a column changes", () => {
    const m = donut.update(null, reading(nested), rings(), -Infinity);
    expect(donut.carry!(m, rings(), rings({ shape: "pie", perspective: "tilted" }))).toBe(m);
    expect(donut.carry!(m, rings(), rings({ key: "c" }))).toBeNull();
    const pie = donut.update(m, reading(nested), rings({ shape: "pie", perspective: "tilted" }), 10);
    expect(pie.arcs.get("A")!.to.r0).toBe(0);
    expect(pie.tilt.tlo).toBe(1);
    expect(pie.tilt.lo).toBe(0);
    expect(settle(pie, rings({ shape: "pie", perspective: "tilted" }), 10)).toBe(false);
    expect(pie.tilt.lo).toBe(1);
  });
});

describe("donut draw", () => {
  it("draws every shape, label mode and level, and stops moving once settled", () => {
    const ctx = fakeCtx();
    const variants: Partial<DonutSpec>[] = [{}, { shape: "pie" }, { labels: "around" }, { labels: "list", figure: "value" }, { perspective: "tilted", labels: "around" }, { parent: "g", labels: "around" }, { parent: "g", perspective: "tilted", pull: "A" }];
    for (const over of variants) {
      const s = sp(over);
      const m = donut.update(null, reading(nested), s, 0);
      expect(donut.draw(ctx, m, s, frame({ t: 0.1 }))).toBe(true);
      for (const f of [frame({ lod: "far", body: { x: 0, y: 0, w: 420, h: 260 } }), frame({ px: 1.5 }), frame({ w: 200, body: { x: 0, y: 32, w: 200, h: 228 }, hover: { x: 150, y: 146 } }), frame({ hover: { x: CX + 60, y: CY } })]) donut.draw(ctx, m, s, f);
      expect(settle(m, s)).toBe(false);
    }
  });

  it("gives labels beside the chart only the room they have", () => {
    const s = sp({ labels: "around" });
    const m = donut.update(null, reading(rowsOf([["a", 50], ["b", 25], ["c", 25]])), s, -Infinity);
    donut.draw(fakeCtx(), m, s, frame({ reduced: true }));
    expect(m.side.w).toBe(6 + 5 + 24);
    expect(donut.hit(m, s, frame(), { x: CX + 90, y: CY })).toBe("a");
    const narrow = frame({ w: 150, body: { x: 0, y: 32, w: 150, h: 228 } });
    const long = donut.update(null, reading(rowsOf([["una categoría de nombre largo", 60], ["b", 40]])), s, -Infinity);
    donut.draw(fakeCtx(), long, s, narrow);
    expect(donut.hit(long, s, narrow, { x: 75 + 50, y: CY })).toBe("una categoría de nombre largo");
  });

  it("draws an empty reading and a missing column without throwing, and has a moving sample", () => {
    for (const r of [reading([], ["c", "v"]), reading([{ c: "x" }])]) expect(donut.draw(fakeCtx(), donut.update(null, r, sp(), 0), sp(), frame())).toBe(false);
    const a = donut.sample(0);
    expect(donut.schema.safeParse(a.spec).success).toBe(true);
    expect(a.reading.rows[0]).not.toEqual(donut.sample(3).reading.rows[0]);
  });

  it("updates and draws a tilted view at the cap quickly", () => {
    const s = rings({ key: "k", perspective: "tilted", labels: "around" });
    const rows = Array.from({ length: LEAF_CAP * 2 }, (_, i) => ({ g: `G${i % 4}`, c: `c${i % 12}`, k: `k${i}`, v: 1 + (i % 17) }));
    const start = performance.now();
    const m = donut.update(null, reading(rows), s, -Infinity);
    for (let i = 0; i < 10; i++) donut.draw(fakeCtx(), m, s, frame({ t: 100 + i * 0.016 }));
    expect(m.shown).toBeLessThanOrEqual(LEAF_CAP);
    expect(m.shown).toBeGreaterThan(LEAF_CAP - 12);
    expect(performance.now() - start).toBeLessThan(1500);
  });
});

describe("donut callouts", () => {
  const item = (key: string, side: 1 | -1, want: number, weight: number): Callout => ({ key, side, ax: 0, ay: want, bx: 0, want, y: want, weight });
  const ys = (list: Callout[]) => Object.fromEntries(list.map((c) => [c.key, c.y]));

  it("keeps labels where they point when they have room, each side on its own", () => {
    expect(ys(placeCallouts([item("a", 1, 20, 5), item("b", 1, 60, 3), item("c", -1, 22, 1)], 0, 200, 8))).toEqual({ a: 20, b: 60, c: 22 });
  });

  it("spaces crowded labels a row apart and keeps them inside the box", () => {
    expect(ys(placeCallouts([item("a", 1, 20, 5), item("b", 1, 24, 3), item("c", 1, 30, 2)], 0, 200, 8))).toEqual({ a: 20, b: 33, c: 46 });
    expect(ys(placeCallouts([item("a", 1, 190, 5), item("b", 1, 196, 3)], 0, 200, 8))).toEqual({ a: 187, b: 200 });
  });

  it("drops the lightest labels of a crowd, and those past the most a side takes", () => {
    const crowd = Array.from({ length: 8 }, (_, i) => item(`k${i}`, 1, 10 + i, 8 - i));
    expect(placeCallouts(crowd, 0, 200, 8).map((c) => c.key)).toEqual(["k0", "k1", "k2"]);
    const spread = Array.from({ length: 6 }, (_, i) => item(`k${i}`, 1, i * 30, i));
    expect(placeCallouts(spread, 0, 200, 2).map((c) => c.key)).toEqual(["k4", "k5"]);
  });
});

describe("donut list and overlap", () => {
  const texts = (s: DonutSpec, f = frame()) => {
    const out: string[] = [];
    const ctx = fakeCtx();
    ctx.fillText = (t: string) => void out.push(t);
    donut.draw(ctx, donut.update(null, reading(rowsOf([["a", 60], ["b", 40]])), s, -Infinity), s, f);
    return out;
  };

  it("gives the figure asked for in the list, and the other one too when the list is wide", () => {
    const narrow = texts(sp({ labels: "list", figure: "value", unit: "h" }));
    expect(narrow).toEqual(expect.arrayContaining(["60 h", "40 h"]));
    expect(narrow).not.toContain("60 %");
    expect(texts(sp({ labels: "list" }))).toContain("60 %");
    const wide = texts(sp({ labels: "list", figure: "value", unit: "h" }), frame({ w: 760, body: { x: 0, y: 32, w: 760, h: 228 } }));
    expect(wide).toEqual(expect.arrayContaining(["60 h", "60 %"]));
  });

  it("hits the arc drawn on top while two arcs change places", () => {
    const s = sp();
    const m = donut.update(null, reading(rowsOf([["a", 60], ["b", 40]])), s, -Infinity);
    donut.update(m, reading(rowsOf([["a", 40], ["b", 60]])), s, 100);
    let checked = false;
    for (let i = 1; i < 60 && !checked; i++) {
      const f = frame({ t: 100 + i * 0.02, dt: 0.02 });
      donut.draw(fakeCtx(), m, s, f);
      const [a, b] = [m.arcs.get("a")!.v, m.arcs.get("b")!.v];
      const lo = Math.max(a.a0, b.a0);
      const hi = Math.min(a.a1, b.a1);
      if (hi - lo < 0.2) continue;
      const mid = (lo + hi) / 2;
      const onTop = [...m.arcs.all()].map((x) => x.key).pop();
      expect(donut.hit(m, s, f, { x: CX + 85 * Math.sin(mid), y: CY - 85 * Math.cos(mid) })).toBe(onTop);
      checked = true;
    }
    expect(checked).toBe(true);
  });
});
