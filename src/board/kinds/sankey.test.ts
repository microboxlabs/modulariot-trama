import { describe, expect, it } from "vitest";
import type { Reading } from "../../live/data";
import { acyclic, aggregate, kind as sankey, MAX_LINKS, type SankeySpec } from "./sankey";
import type { Frame } from "./types";

const parseSpec = (_id: string, raw: unknown) => {
  const r = sankey.schema.safeParse(raw);
  return r.success ? { spec: r.data } : { problem: r.error.message };
};

const reading = (rows: Record<string, unknown>[], columns = Object.keys(rows[0] ?? {})): Reading => ({
  columns,
  rows,
  at: "2026-11-29T10:00:00Z",
  rowCount: rows.length,
  truncated: false,
});

const sk = (over: Partial<SankeySpec> = {}): SankeySpec => ({ source: "o", target: "d", value: "v", label: "", unit: "", decimals: null, particles: true, align: "justify", ...over });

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
  w: 560,
  h: 340,
  body: { x: 0, y: 32, w: 560, h: 308 },
  px: 1,
  lod: "near",
  t: 100,
  dt: 0.016,
  reduced: false,
  hover: null,
  ...over,
});

const ROWS = [
  { o: "Web", d: "Bodega A", v: "30.5" },
  { o: "Web", d: "Bodega B", v: 10 },
  { o: "Tienda", d: "Bodega A", v: 20 },
  { o: "Bodega A", d: "Entregado", v: 45 },
  { o: "Bodega B", d: "Entregado", v: 8 },
];

describe("sankey spec", () => {
  it("fills defaults and refuses unknown fields", () => {
    expect(parseSpec("sankey", { source: "o", target: "d", value: "v" })).toEqual({ spec: sk() });
    expect(parseSpec("sankey", { source: "o", target: "d", value: "v", color: "red" })).toHaveProperty("problem");
    expect(parseSpec("sankey", { source: "o", value: "v" })).toHaveProperty("problem");
    expect(parseSpec("sankey", { source: "o", target: "d", value: "v", align: "center" })).toHaveProperty("problem");
  });
});

describe("sankey flows", () => {
  it("sums pairs, reads numeric text and drops self-links and non-positive totals", () => {
    const flows = aggregate(reading([...ROWS, { o: "Web", d: "Bodega A", v: "1.5" }, { o: "X", d: "X", v: 4 }, { o: "Y", d: "Z", v: 0 }, { o: "Y", d: "W", v: "n/a" }]), sk());
    expect(flows.find((f) => f.source === "Web" && f.target === "Bodega A")?.value).toBe(32);
    expect(flows.some((f) => f.source === f.target || f.source === "Y")).toBe(false);
  });

  it("drops the smaller link of a cycle and caps the number of links", () => {
    const r = acyclic([{ source: "a", target: "b", value: 10 }, { source: "b", target: "c", value: 8 }, { source: "c", target: "a", value: 2 }]);
    expect(r.cycles).toBe(1);
    expect(r.kept.map((f) => f.target)).toEqual(["b", "c"]);
    const many = Array.from({ length: 400 }, (_, i) => ({ source: `s${i}`, target: `t${i % 7}`, value: i + 1 }));
    const capped = acyclic(many);
    expect(capped.kept).toHaveLength(MAX_LINKS);
    expect(capped.dropped).toBe(400 - MAX_LINKS);
    expect(capped.kept[0].value).toBe(400);
  });
});

describe("sankey model", () => {
  it("handles a missing column, empty rows and one row", () => {
    expect(sankey.update(null, reading([{ o: "a", v: 1 }]), sk(), 0).missing).toBe("d");
    const none = sankey.update(null, reading([], ["o", "d", "v"]), sk(), 0);
    expect(sankey.summary(none, sk())).toMatch(/sin datos/);
    const one = sankey.update(null, reading([{ o: "a", d: "b", v: "12.50" }]), sk(), 0);
    expect(one.flows).toEqual([{ source: "a", target: "b", value: 12.5 }]);
    expect(one.decimals).toBe(2);
    expect(sankey.draw(fakeCtx(), one, sk(), frame({ t: 0.1 }))).toBe(true);
  });

  it("keeps the model between readings, bumps the version only when flows change, and marks enter and leave by key", () => {
    const a = sankey.update(null, reading(ROWS), sk(), 1);
    sankey.draw(fakeCtx(), a, sk(), frame({ t: 1 }));
    expect(a.linkMarks.get("Web→Bodega A")).toBeDefined();
    const v = a.version;
    const same = sankey.update(a, reading(ROWS), sk(), 5);
    expect(same).toBe(a);
    expect(same.version).toBe(v);
    expect(same.changedAt).toBe(1);
    const next = sankey.update(a, reading([...ROWS.filter((r) => r.o !== "Tienda"), { o: "Teléfono", d: "Bodega B", v: 5 }]), sk(), 9);
    expect(next.version).toBe(v + 1);
    expect(next.changedAt).toBe(9);
    sankey.draw(fakeCtx(), next, sk(), frame({ t: 9 }));
    expect(next.linkMarks.get("Tienda→Bodega A")?.phase).toBe("exit");
    expect(next.linkMarks.get("Teléfono→Bodega B")?.phase).toBe("enter");
    expect(next.nodeMarks.get("Web")?.phase).toBe("update");
    expect(next.order.indexOf("Web")).toBe(0);
    sankey.draw(fakeCtx(), next, sk(), frame({ t: 20 }));
    expect(next.linkMarks.get("Tienda→Bodega A")).toBeUndefined();
  });

  it("idles once the marks and particles are done", () => {
    const m = sankey.update(null, reading(ROWS), sk(), 1);
    expect(sankey.draw(fakeCtx(), m, sk(), frame({ t: 1.2 }))).toBe(true);
    expect(sankey.draw(fakeCtx(), m, sk(), frame({ t: 4 }))).toBe(true);
    expect(sankey.draw(fakeCtx(), m, sk(), frame({ t: 5.5 }))).toBe(false);
    expect(sankey.draw(fakeCtx(), m, sk(), frame({ t: 30 }))).toBe(false);
    const quiet = sankey.update(null, reading(ROWS), sk({ particles: false }), 1);
    sankey.draw(fakeCtx(), quiet, sk({ particles: false }), frame({ t: 1 }));
    expect(sankey.draw(fakeCtx(), quiet, sk({ particles: false }), frame({ t: 3 }))).toBe(false);
  });

  it("finds nodes and links under the pointer", () => {
    const m = sankey.update(null, reading(ROWS), sk(), -Infinity);
    sankey.draw(fakeCtx(), m, sk(), frame());
    const web = m.nodeMarks.get("Web")!.v;
    expect(sankey.hit(m, sk(), frame(), { x: (web.x0 + web.x1) / 2, y: (web.y0 + web.y1) / 2 })).toBe("n:Web");
    const link = m.linkMarks.get("Bodega A→Entregado")!.v;
    const x = (link.sx + link.tx) / 2;
    expect(sankey.hit(m, sk(), frame(), { x, y: (link.y0 + link.y1) / 2 })).toBe("l:Bodega A→Entregado");
    expect(sankey.hit(m, sk(), frame(), { x: 2, y: 335 })).toBeNull();
    expect(() => sankey.draw(fakeCtx(), m, sk(), frame({ hover: { x, y: (link.y0 + link.y1) / 2 } }))).not.toThrow();
  });

  it("summarises nodes, links, the total entering and the largest flows", () => {
    const m = sankey.update(null, reading(ROWS), sk({ label: "Pedidos", unit: "u" }), 0);
    expect(sankey.summary(m, sk({ label: "Pedidos", unit: "u" }))).toBe(
      "Flujo «Pedidos»: 5 nodos, 5 enlaces, total 60,5 u; mayores: Bodega A → Entregado 45,0, Web → Bodega A 30,5, Tienda → Bodega A 20,0.",
    );
    const cyc = sankey.update(null, reading([...ROWS, { o: "Entregado", d: "Web", v: 1 }]), sk(), 0);
    expect(sankey.summary(cyc, sk())).toContain("1 enlace circular omitido");
  });

  it("draws far, mid and near views and the palette sample", () => {
    const { reading: r, spec } = sankey.sample(3);
    const s = parseSpec("sankey", spec) as { spec: SankeySpec };
    const m = sankey.update(null, r, s.spec, -Infinity);
    expect(m.missing).toBeNull();
    for (const f of [frame({ lod: "far", body: { x: 0, y: 0, w: 560, h: 340 } }), frame({ px: 1.6 }), frame()]) {
      expect(() => sankey.draw(fakeCtx(), m, s.spec, f)).not.toThrow();
    }
    const v = m.version;
    expect(sankey.update(m, sankey.sample(4).reading, s.spec, 5).version).toBe(v + 1);
  });

  it("lays out and draws 150 links of 2,000 rows quickly", () => {
    const rows = Array.from({ length: 2000 }, (_, i) => ({ o: `Origen ${i % 40}`, d: `Destino ${i % 60}`, v: ((i * 37) % 100) + 1 }));
    const t0 = performance.now();
    const m = sankey.update(null, reading(rows), sk(), 1);
    for (let k = 0; k < 10; k++) sankey.draw(fakeCtx(), m, sk(), frame({ t: 1 + k * 0.1 }));
    const m2 = sankey.update(m, reading(rows.map((r) => ({ ...r, v: r.v + 1 }))), sk(), 3);
    sankey.draw(fakeCtx(), m2, sk(), frame({ t: 3.1 }));
    expect(performance.now() - t0).toBeLessThan(800);
    expect(m.flows.length).toBeLessThanOrEqual(MAX_LINKS);
  });
});
