import { describe, expect, it } from "vitest";
import type { NodeState } from "../prep/types";
import type { Route } from "./edges";
import { BAND_DASHED, BAND_HATCH_MIN, BAND_MAX, BAND_MIN, bandOf, bandWidth, EasedWidths, maxRows, rowsShort, stackBands, strokeBand, stubOf, WIDTH_S } from "./bands";
import { drawRunDots } from "./flow";

const done = (s: Partial<NodeState>): NodeState => ({ status: "done", quality: "complete", ...s });
const r: Route = { p0: { x: 0, y: 0 }, c0: { x: 50, y: 0 }, c1: { x: 50, y: 100 }, p1: { x: 100, y: 100 }, from: "right", to: "left" };

describe("bands", () => {
  it("grow with the square root of their rows on one scale per board", () => {
    expect(bandWidth(10_000, 10_000)).toBe(BAND_MAX);
    expect(bandWidth(2_500, 10_000)).toBeCloseTo(3 + 25 * 0.5);
    expect(bandWidth(0, 10_000)).toBe(BAND_MIN);
    expect(bandWidth(20_000, 10_000)).toBe(BAND_MAX);
    expect(bandWidth(5, 0)).toBe(BAND_MIN);
    expect(maxRows([done({ rowsOut: 8931 }), done({ rowsOut: 100, rowsLeftOut: 9500 }), undefined])).toBe(9500);
  });

  it("are hatched for example and sample data, and at least 4 wide then", () => {
    expect(bandOf(done({ quality: "example", rowsOut: 20 }), 9000)).toEqual({ rows: 20, hatched: true, w: Math.max(BAND_HATCH_MIN, bandWidth(20, 9000)) });
    expect(bandOf(done({ quality: "example", rowsOut: 1 }), 1_000_000).w).toBe(BAND_HATCH_MIN);
    expect(bandOf(done({ quality: "sample", rowsOut: 5000 }), 9000).hatched).toBe(true);
    expect(bandOf(done({ rowsOut: 5000 }), 9000).hatched).toBe(false);
  });

  it("are thin and dashed before the node they leave has a count", () => {
    expect(bandOf(undefined, 9000)).toEqual({ rows: null, hatched: false, w: BAND_DASHED });
    expect(bandOf({ status: "waiting_file" }, 9000).rows).toBeNull();
    const dashes: number[][] = [];
    const ctx = new Proxy({ setLineDash: (d: number[]) => dashes.push(d) } as Record<string, unknown>, {
      get: (o, k) => (k in o ? o[k as string] : () => undefined),
      set: (o, k, v) => ((o[k as string] = v), true),
    }) as unknown as CanvasRenderingContext2D;
    strokeBand(ctx, r, bandOf(undefined, 9000), BAND_DASHED, { px: 1, night: false, selected: false, hovered: false });
    expect(dashes).toEqual([[4, 4]]);
  });

  it("put a stub only under a keyed step that left rows out", () => {
    expect(stubOf(done({ rowsOut: 8618, rowsLeftOut: 313 }), true, 8931)).toEqual({ rows: 313, w: Math.max(BAND_HATCH_MIN, bandWidth(313, 8931)) });
    expect(stubOf(done({ rowsOut: 8618, rowsLeftOut: 313 }), false, 8931)).toBeNull();
    expect(stubOf(done({ rowsOut: 8931, rowsLeftOut: 0 }), true, 8931)).toBeNull();
    expect(stubOf(done({ rowsOut: 8931 }), true, 8931)).toBeNull();
  });

  it("write their count short", () => {
    expect([rowsShort(20), rowsShort(9243), rowsShort(1_400_000)]).toEqual(["20", "9,2 mil", "1,4 M"]);
  });

  it("ease a width change over 420 ms", () => {
    const e = new EasedWidths();
    expect(e.at("a", 10, 0, false)).toEqual({ w: 10, moving: false });
    expect(e.at("a", 20, 1, false)).toEqual({ w: 10, moving: true });
    const mid = e.at("a", 20, 1 + WIDTH_S / 2, false);
    expect(mid.w).toBeGreaterThan(10);
    expect(mid.w).toBeLessThan(20);
    expect(e.at("a", 20, 1.5, false)).toEqual({ w: 20, moving: false });
    expect(e.at("a", 5, 3, true)).toEqual({ w: 5, moving: false });
  });

  it("lie side by side where they reach the same side of a node", () => {
    const rects: Record<string, { x: number; y: number; w: number; h: number }> = {
      a: { x: 0, y: 0, w: 100, h: 50 },
      b: { x: 0, y: 200, w: 100, h: 50 },
      c: { x: 300, y: 100, w: 100, h: 50 },
    };
    const into = (y: number): Route => ({ p0: { x: 100, y }, c0: { x: 200, y }, c1: { x: 200, y: 125 }, p1: { x: 300, y: 125 }, from: "right", to: "left" });
    const out = stackBands([{ id: "ac", from: "a", to: "c", r: into(25), w: 10 }, { id: "bc", from: "b", to: "c", r: into(225), w: 6 }], (id) => rects[id]);
    expect(out.get("ac")!.p1.y).toBe(125 - 5);
    expect(out.get("bc")!.p1.y).toBe(125 + 7);
    expect(out.get("ac")!.p0.y).toBe(25);
  });

  it("carry dots while the node at their end runs, except with reduced motion", () => {
    let arcs = 0;
    const ctx = new Proxy({ arc: () => void arcs++ } as Record<string, unknown>, {
      get: (o, k) => (k in o ? o[k as string] : () => undefined),
      set: (o, k, v) => ((o[k as string] = v), true),
    }) as unknown as CanvasRenderingContext2D;
    expect(drawRunDots(ctx, r, 10, 0, { t: 1, pass: -1, px: 1, reduced: false, night: false })).toBe("burst");
    expect(arcs).toBeGreaterThan(0);
    arcs = 0;
    expect(drawRunDots(ctx, r, 10, 0, { t: 1, pass: -1, px: 1, reduced: true, night: false })).toBe("none");
    expect(arcs).toBe(0);
  });
});
