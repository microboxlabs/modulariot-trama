import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { kind as graph, MAX_LINKS, MAX_NODES, type GraphModel, type GraphSpec } from "./graph";
import type { Frame } from "./types";

const parseSpec = (_id: string, raw: unknown) => {
  const r = graph.schema.safeParse(raw);
  return r.success ? { spec: r.data } : { problem: r.error.message };
};

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({ columns, rows, at: "2026-11-29T10:00:00Z", rowCount: rows.length, truncated: false });

const spec = (over: Partial<GraphSpec> = {}): GraphSpec => ({ source: "a", target: "b", value: "v", category: null, label: "", unit: "", decimals: null, labels: "auto", ...over });

/** A 2D context that accepts every call and measures text at 6 units per character. */
function fakeCtx(): CanvasRenderingContext2D {
  const target: Record<string | symbol, unknown> = { measureText: (t: string) => ({ width: t.length * 6 }), globalAlpha: 1 };
  return new Proxy(target, {
    get: (o, k) => (k in o ? o[k] : () => undefined),
    set: (o, k, v) => {
      o[k] = v;
      return true;
    },
  }) as unknown as CanvasRenderingContext2D;
}

const frame = (over: Partial<Frame> = {}): Frame => ({ w: 520, h: 400, body: { x: 0, y: 32, w: 520, h: 368 }, px: 1, lod: "near", t: 100, dt: 1 / 60, reduced: false, hover: null, ...over });

const fixed = (n: number) => {
  const rows = [{ a: "A", b: "B", v: "10.5" }, { a: "A", b: "C", v: "2" }, { a: "C", b: "D", v: 1 }];
  return reading(rows.slice(0, n));
};

describe("graph spec", () => {
  it("fills defaults and refuses unknown fields and missing roles", () => {
    expect(parseSpec("graph", { source: "a", target: "b" })).toEqual({ spec: spec({ value: null }) });
    expect(parseSpec("graph", { source: "a", target: "b", color: "red" })).toHaveProperty("problem");
    expect(parseSpec("graph", { source: "a" })).toHaveProperty("problem");
    expect(parseSpec("graph", { source: "a", target: "b", labels: "all" })).toHaveProperty("problem");
  });

  it("accepts its own sample", () => {
    const { spec: raw } = graph.sample(3);
    expect(parseSpec("graph", raw)).toHaveProperty("spec");
  });
});

describe("graph update", () => {
  it("sums links, reads numeric text and counts rows without a value column", () => {
    const m = graph.update(null, reading([{ a: "A", b: "B", v: "1.25" }, { a: "A", b: "B", v: "2.50" }, { a: "B", b: "B", v: 9 }]), spec(), 0);
    expect(m.links.size).toBe(1);
    expect([...m.links.values()][0].value).toBe(3.75);
    expect(m.decimals).toBe(2);
    const c = graph.update(null, reading([{ a: "A", b: "B" }, { a: "A", b: "B" }]), spec({ value: null }), 0);
    expect(c.nodes.get("A")!.weight).toBe(2);
  });

  it("keeps nodes by name and their positions, enters new ones beside a neighbour and lets missing ones leave", () => {
    const a = graph.update(null, fixed(2), spec(), 1);
    const nodeA = a.nodes.get("A")!;
    const x = nodeA.x;
    const b = graph.update(a, reading([{ a: "A", b: "B", v: 3 }, { a: "B", b: "E", v: 1 }]), spec(), 5);
    expect(b).toBe(a);
    expect(b.nodes.get("A")).toBe(nodeA);
    expect(nodeA.x).toBe(x);
    expect(b.nodes.get("E")!.born).toBe(5);
    expect(nodeA.born).toBe(1);
    expect(b.leavingNodes.map((n) => n.id)).toEqual(["C"]);
    expect(b.leavingLinks.map((l) => l.key)).toEqual(["A\u0000C"]);
    expect(b.sim.alpha()).toBeGreaterThanOrEqual(0.3);
    const e = b.nodes.get("E")!;
    const nb = b.nodes.get("B")!;
    expect(Math.hypot(e.x! - nb.x!, e.y! - nb.y!)).toBeLessThan(80);
  });

  it("settles at once without animation and gives groups to nodes from their neighbours", () => {
    const r = reading([{ a: "S1", b: "G", v: 1, g: "Frío" }, { a: "S2", b: "G", v: 1, g: "Frío" }, { a: "G", b: "X", v: 1, g: "" }]);
    const m = graph.update(null, r, spec({ category: "g" }), -Infinity);
    expect(m.sim.alpha()).toBe(0);
    expect(m.nodes.get("S1")!.group).toBe("Frío");
    expect(m.nodes.get("G")!.group).toBe("Frío");
    expect(m.nodes.get("X")!.group).toBeNull();
  });

  it("caps nodes and links, keeping the heaviest", () => {
    const rows = Array.from({ length: 3000 }, (_, i) => ({ a: `N${i % 900}`, b: `N${(i * 7 + 1) % 900}`, v: i }));
    const m = graph.update(null, reading(rows), spec(), -Infinity);
    expect(m.links.size).toBeLessThanOrEqual(MAX_LINKS);
    expect(m.nodes.size).toBeLessThanOrEqual(MAX_NODES);
    expect(graph.summary(m, spec())).toContain("se muestran");
  });
});

describe("graph edge cases and summary", () => {
  it("handles empty rows, one row and a missing column", () => {
    const none = graph.update(null, reading([], ["a", "b", "v"]), spec(), 0);
    expect(graph.summary(none, spec())).toMatch(/sin datos/);
    const one = graph.update(null, fixed(1), spec(), 0);
    expect(one.nodes.size).toBe(2);
    const miss = graph.update(null, reading([{ a: "A", b: "B" }]), spec(), 0);
    expect(miss.missing).toBe("v");
    expect(graph.summary(miss, spec())).toBe("Red «a → b»: falta la columna «v».");
  });

  it("names the totals and the most connected nodes", () => {
    const m = graph.update(null, fixed(3), spec({ label: "Red", unit: "msj" }), 0);
    expect(graph.summary(m, spec({ label: "Red", unit: "msj" }))).toBe("Red «Red»: 4 nodos, 3 enlaces, peso total 13,5 msj; más conectados: A (2 enlaces, 12,5 msj), B (1 enlace, 10,5 msj), C (2 enlaces, 3,0 msj).");
  });
});

describe("graph draw", () => {
  it("draws every level of detail, hovers and selects a node, and comes to rest", () => {
    const m: GraphModel = graph.update(null, fixed(3), spec(), 0);
    const ctx = fakeCtx();
    for (const lod of ["far", "near"] as const) expect(typeof graph.draw(ctx, m, spec(), frame({ lod }))).toBe("boolean");
    expect(graph.draw(ctx, m, spec(), frame({ px: 1.5 }))).toBe(true);
    let t = 100;
    let busy = true;
    for (let i = 0; i < 2000 && busy; i++) busy = graph.draw(ctx, m, spec(), frame({ t: (t += 1 / 60) }));
    expect(busy).toBe(false);
    const f = frame({ t });
    const a = m.nodes.get("A")!;
    let hit: string | null = null;
    for (let x = 0; x < 520 && !hit; x += 2) for (let y = 40; y < 400 && !hit; y += 2) if (graph.hit(m, spec(), f, { x, y }) === "A") hit = `${x},${y}`;
    expect(hit).not.toBeNull();
    const [hx, hy] = hit!.split(",").map(Number);
    expect(graph.click!(m, spec(), f, { x: hx, y: hy })).toBe(true);
    expect(m.selected).toBe(a.id);
    graph.draw(ctx, m, spec(), { ...f, hover: { x: hx, y: hy } });
    expect(graph.click!(m, spec(), f, { x: -50, y: -50 })).toBe(true);
    expect(m.selected).toBeNull();
  });

  it("draws missing and empty states without moving", () => {
    const ctx = fakeCtx();
    expect(graph.draw(ctx, graph.update(null, reading([{ a: 1 }]), spec(), 0), spec(), frame())).toBe(false);
    expect(graph.draw(ctx, graph.update(null, reading([], ["a", "b", "v"]), spec(), 0), spec(), frame())).toBe(false);
  });

  it("updates and draws 400 nodes and 1,500 links within budget", () => {
    const rows = Array.from({ length: 1500 }, (_, i) => ({ a: `N${i % 400}`, b: `N${(i * 13 + 7) % 400}`, v: String((i % 50) + 0.5), g: `G${i % 6}` }));
    const s = spec({ category: "g" });
    const t0 = performance.now();
    const m = graph.update(null, reading(rows), s, 0);
    graph.update(m, reading(rows.slice(100)), s, 10);
    const ctx = fakeCtx();
    for (let i = 0; i < 10; i++) graph.draw(ctx, m, s, frame({ t: 10 + i / 60 }));
    expect(performance.now() - t0).toBeLessThan(1500);
  });
});
