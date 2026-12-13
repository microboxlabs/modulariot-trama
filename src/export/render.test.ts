import { describe, expect, it, vi } from "vitest";
import { strokeBand } from "../board/bands";
import { emptyBoard, type BoardDoc } from "../board/document";
import type { NodeState } from "../prep/types";
import { renderBoard } from "./render";

vi.mock("./fonts", async (real) => ({ ...(await real<typeof import("./fonts")>()), loadExportFonts: async () => {} }));
vi.mock("../board/bands", async (real) => ({ ...(await real<typeof import("../board/bands")>()), strokeBand: vi.fn() }));

/** A context that accepts every call and property. */
function anyContext(): CanvasRenderingContext2D {
  const any: object = new Proxy(function () {}, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => 0 : any),
    apply: () => any,
    set: () => true,
  });
  return any as CanvasRenderingContext2D;
}

/** Two chains far apart: a large one on the right and a small one on the left. */
function board(): { doc: BoardDoc; states: Record<string, NodeState> } {
  const doc = emptyBoard("Preparación");
  const node = (id: string, kind: "source" | "step", x: number, y: number, spec: Record<string, unknown>) => ({ id, kind, x, y, w: 280, h: 120, z: 1, spec });
  doc.nodes.s_big = node("s_big", "source", 2000, 0, { name: "grande", title: "Grande", origin: { type: "file" } });
  doc.nodes.p_big = node("p_big", "step", 2400, 0, { name: "grande_limpio", title: "Grande limpio", technique: "clean", says: "", language: "sql", code: "select * from grande" });
  doc.nodes.s_small = node("s_small", "source", 0, 0, { name: "chica", title: "Chica", origin: { type: "file" } });
  doc.nodes.p_small = node("p_small", "step", 400, 0, { name: "chica_limpia", title: "Chica limpia", technique: "clean", says: "", language: "sql", code: "select * from chica" });
  doc.edges.e_big = { id: "e_big", from: "s_big", to: "p_big" };
  doc.edges.e_small = { id: "e_small", from: "s_small", to: "p_small" };
  const done = (rowsOut: number): NodeState => ({ status: "done", quality: "complete", rowsOut });
  return { doc, states: { s_big: done(90_000), p_big: done(90_000), s_small: done(100), p_small: done(100) } };
}

describe("renderBoard", () => {
  it("draws the bands of a region on the scale of the whole board", async () => {
    const { doc, states } = board();
    const src = { doc, live: null, prep: { nodeState: (_b: string, id: string) => states[id] } };
    const widths = async (region?: { x: number; y: number; w: number; h: number }) => {
      vi.mocked(strokeBand).mockClear();
      const picture = await renderBoard(src, { basemap: false, data: {}, ...(region ? { region } : {}) });
      picture.draw(anyContext(), 1);
      return vi.mocked(strokeBand).mock.calls.map((c) => c[3]);
    };
    const whole = await widths();
    const region = await widths({ x: -40, y: -40, w: 800, h: 200 });
    expect(whole).toHaveLength(2);
    expect(region).toEqual(whole);
  });
});
