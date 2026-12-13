import { describe, expect, it } from "vitest";
import { rulesSchema, stateMapSchema, stateOfText, stateOfValue, KeyColors, OTHERS, CATEGORY_SLOTS } from "./color";
import { compact, num } from "./format";
import { detail, Glide, Marks, MOVE_S } from "./marks";

type V = { x: number };

describe("keyed marks", () => {
  it("enters new keys, moves known ones from where they are and drops leaving ones after their exit", () => {
    const m = new Marks<V>({ enter: (to) => ({ x: to.x - 10 }) });
    m.set([["a", { x: 0 }], ["b", { x: 10 }]], 0);
    expect(m.all().map((k) => [k.key, k.phase, k.v.x, k.alpha])).toEqual([["a", "enter", -10, 0], ["b", "enter", 0, 0]]);
    expect(m.step(MOVE_S / 2, false)).toBe(true);
    expect(m.get("a")!.v.x).toBeGreaterThan(-10);
    expect(m.step(MOVE_S, false)).toBe(false);
    expect(m.get("a")).toMatchObject({ v: { x: 0 }, alpha: 1 });

    m.set([["b", { x: 20 }], ["c", { x: 5 }]], 10);
    expect(m.get("a")!.phase).toBe("exit");
    expect(m.get("b")).toMatchObject({ phase: "update", v: { x: 10 } });
    m.step(10 + MOVE_S / 2, false);
    const mid = m.get("b")!.v.x;
    expect(mid).toBeGreaterThan(10);
    expect(mid).toBeLessThan(20);
    m.set([["b", { x: 0 }], ["c", { x: 5 }]], 10 + MOVE_S / 2);
    expect(m.get("b")!.v.x).toBe(mid);
    m.step(20, false);
    expect(m.get("a")).toBeUndefined();
    expect(m.all().map((k) => k.key)).toEqual(["b", "c"]);
  });

  it("takes targets at once without a finite time or with reduced motion", () => {
    const m = new Marks<V>({ enter: () => ({ x: -1 }) });
    m.set([["a", { x: 3 }]], -Infinity);
    expect(m.get("a")).toMatchObject({ v: { x: 3 }, alpha: 1 });
    m.set([["a", { x: 7 }]], 1);
    expect(m.step(1, true)).toBe(false);
    expect(m.get("a")!.v.x).toBe(7);
  });

  it("interpolates colours", () => {
    const m = new Marks<{ c: string }>();
    m.set([["a", { c: "#000000" }]], -Infinity);
    m.set([["a", { c: "#ffffff" }]], 0);
    m.step(MOVE_S / 2, false);
    expect(m.get("a")!.v.c).toBe("rgb(128, 128, 128)");
  });
});

describe("glide", () => {
  it("approaches the target and settles", () => {
    const g = new Glide(0, 10);
    g.to(0, 20);
    expect(g.step({ dt: 0.1, reduced: false })).toBe(true);
    expect(g.hi).toBeGreaterThan(10);
    for (let i = 0; i < 100; i++) g.step({ dt: 0.1, reduced: false });
    expect(g.step({ dt: 0.1, reduced: false })).toBe(false);
    expect(g.hi).toBe(20);
  });
});

describe("detail", () => {
  it("is far below the near zoom and mid while text would be small", () => {
    expect(detail({ lod: "far", px: 3 })).toBe("far");
    expect(detail({ lod: "near", px: 1.5 })).toBe("mid");
    expect(detail({ lod: "near", px: 1 })).toBe("near");
  });
});

describe("states and colours", () => {
  it("applies the first matching rule", () => {
    const rules = rulesSchema.parse([{ min: 8, state: "critico" }, { min: 6, max: 8, state: "aviso" }]);
    expect([9, 8, 7, 5, null].map((v) => stateOfValue(v, rules))).toEqual(["critico", "critico", "aviso", null, null]);
    expect(() => rulesSchema.parse([{ min: 1, state: "rojo" }])).toThrow();
  });

  it("reads states from text cells", () => {
    expect(["Crítico", "warning", "En ruta", "otro", 3].map((v) => stateOfText(v))).toEqual(["critico", "aviso", "ok", null, null]);
    const map = stateMapSchema.parse([{ value: "Sin Senal", state: "inactivo" }, { value: "3", state: "aviso" }, { value: "en ruta", state: "critico" }]);
    expect(["sin señal", "SIN SEÑAL", 3, "En ruta", "crítico", "otro"].map((v) => stateOfText(v, map))).toEqual(["inactivo", "inactivo", "aviso", "critico", "critico", null]);
    expect(() => stateMapSchema.parse([{ value: "x", state: "gris" }])).toThrow();
    expect(rulesSchema.parse([{ min: 0, state: "inactivo" }])[0].state).toBe("inactivo");
  });

  it("keeps a key's slot across readings and folds keys past the palette", () => {
    const c = new KeyColors();
    expect(c.slot("b")).toBe(0);
    expect(c.slot("a")).toBe(1);
    expect(c.slot("b")).toBe(0);
    expect(c.slot(OTHERS)).toBe(CATEGORY_SLOTS);
  });

  it("frees the slot of a key a reading no longer has without moving the others", () => {
    const c = new KeyColors();
    c.keep(["a", "b", "c"]);
    c.keep(["b", "c"]);
    expect([c.slot("b"), c.slot("c")]).toEqual([1, 2]);
    expect(c.slot("a")).toBe(0);
    c.keep(["b", "c", "d"]);
    expect([c.slot("b"), c.slot("c"), c.slot("d")]).toEqual([1, 2, 0]);
    c.keep(["c", "d", "e", "f"]);
    expect([c.slot("c"), c.slot("d"), c.slot("e"), c.slot("f")]).toEqual([2, 0, 1, 3]);
    c.keep(["c", "a"]);
    expect([c.slot("c"), c.slot("a")]).toEqual([2, 0]);
  });
});

describe("Spanish formats", () => {
  it("groups thousands with a dot and uses a decimal comma", () => {
    expect(num(1234.5, 1)).toBe("1.234,5");
    expect(num(-3, 0)).toBe("−3");
    expect(compact(12_500)).toBe("12,5 k");
    expect(compact(3_100_000)).toBe("3,1 M");
    expect(compact(950)).toBe("950");
  });
});
