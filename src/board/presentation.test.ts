import { describe, expect, it } from "vitest";
import type { BoardDoc } from "./document";
import { isDataNode, isShownEdge, presented } from "./presentation";

const node = (id: string, kind: string, extra: object = {}) => ({ id, kind, x: 0, y: 0, w: 100, h: 50, z: 1, spec: {}, ...extra });

const doc = {
  nodes: {
    q: node("q", "query", { queryId: "q_1" }),
    f: node("f", "filter"),
    v: node("v", "live", { view: { kind: "table", spec: {} } }),
    n: node("n", "note"),
  },
  edges: {
    qf: { id: "qf", from: "q", to: "f" },
    fv: { id: "fv", from: "f", to: "v" },
    nv: { id: "nv", from: "n", to: "v" },
    gone: { id: "gone", from: "n", to: "x" },
  },
} as unknown as Pick<BoardDoc, "nodes" | "edges">;

describe("presented", () => {
  it("keeps views and notes and the edges between them", () => {
    const p = presented(doc);
    expect(Object.keys(p.nodes)).toEqual(["v", "n"]);
    expect(Object.keys(p.edges)).toEqual(["nv"]);
  });

  it("names query and filter nodes as data nodes", () => {
    expect(Object.values(doc.nodes).map(isDataNode)).toEqual([true, true, false, false]);
    expect(isShownEdge(doc, doc.edges.fv)).toBe(false);
    expect(isShownEdge(doc, doc.edges.gone)).toBe(false);
  });
});
