import { describe, expect, it } from "vitest";
import { copySelection, instantiate } from "./clipboard";
import { emptyBoard, noteNode } from "./document";
import { distanceToRoute, edgeBlocked, route, routeToPoint } from "./edges";
import {
  MIN_H,
  MIN_W,
  hitCorner,
  hitSide,
  marquee,
  rectFrom,
  resizeRect,
  topHit,
} from "./geometry";
import { clampLines, wrapText } from "./text";

const box = (id: string, x: number, y: number, w = 100, h = 60) => ({ id, x, y, w, h });

describe("hit testing", () => {
  it("returns the topmost note under the point", () => {
    const items = [box("a", 0, 0), box("b", 50, 30)];
    expect(topHit(items, { x: 60, y: 40 })?.id).toBe("b");
    expect(topHit(items, { x: 10, y: 10 })?.id).toBe("a");
    expect(topHit(items, { x: 500, y: 500 })).toBeNull();
  });

  it("finds corners and side handles within the tolerance", () => {
    const r = box("a", 0, 0);
    expect(hitCorner(r, { x: 103, y: 62 }, 6)).toBe("se");
    expect(hitCorner(r, { x: 50, y: 30 }, 6)).toBeNull();
    expect(hitSide(r, { x: 50, y: -10 }, 10, 5)).toBe("top");
    expect(hitSide(r, { x: 112, y: 30 }, 10, 5)).toBe("right");
    expect(hitSide(r, { x: 50, y: 30 }, 10, 5)).toBeNull();
  });
});

describe("resizeRect", () => {
  const start = { x: 0, y: 0, w: 200, h: 100 };
  it("keeps the opposite corner fixed", () => {
    expect(resizeRect(start, "se", 20, 10)).toEqual({ x: 0, y: 0, w: 220, h: 110 });
    expect(resizeRect(start, "nw", 20, 10)).toEqual({ x: 20, y: 10, w: 180, h: 90 });
  });
  it("never goes below the minimum size", () => {
    const r = resizeRect(start, "nw", 500, 500);
    expect(r).toEqual({ x: 200 - MIN_W, y: 100 - MIN_H, w: MIN_W, h: MIN_H });
  });
});

describe("marquee", () => {
  it("selects every note the area touches, dragged in any direction", () => {
    const items = [box("a", 0, 0), box("b", 200, 0), box("c", 0, 200)];
    expect(marquee(items, rectFrom({ x: 250, y: 50 }, { x: 50, y: -10 }))).toEqual(["a", "b"]);
    expect(marquee(items, rectFrom({ x: 120, y: 80 }, { x: 180, y: 180 }))).toEqual([]);
  });
});

describe("edge routing", () => {
  it("anchors to the facing sides", () => {
    const r = route(box("a", 0, 0), box("b", 300, 20));
    expect([r.from, r.to]).toEqual(["right", "left"]);
    expect(r.p0).toEqual({ x: 100, y: 30 });
    expect(r.p1).toEqual({ x: 300, y: 50 });
    const v = route(box("a", 0, 0), box("b", 10, 300));
    expect([v.from, v.to]).toEqual(["bottom", "top"]);
  });

  it("bends out along the side normals", () => {
    const r = route(box("a", 0, 0), box("b", 300, 0));
    expect(r.c0.x).toBeGreaterThan(r.p0.x);
    expect(r.c1.x).toBeLessThan(r.p1.x);
    expect(r.c0.y).toBe(r.p0.y);
  });

  it("measures distance to the curve for hit testing", () => {
    const r = route(box("a", 0, 0), box("b", 300, 0));
    expect(distanceToRoute(r, { x: 200, y: 30 })).toBeLessThan(1);
    expect(distanceToRoute(r, { x: 200, y: 80 })).toBeGreaterThan(40);
  });

  it("draws a pending edge to the pointer", () => {
    const r = routeToPoint(box("a", 0, 0), "bottom", { x: 50, y: 200 });
    expect(r.p0).toEqual({ x: 50, y: 60 });
    expect(r.p1).toEqual({ x: 50, y: 200 });
  });

  it("blocks self edges and duplicates in either direction", () => {
    const edges = { e1: { id: "e1", from: "a", to: "b" } };
    expect(edgeBlocked(edges, "a", "a")).toBe(true);
    expect(edgeBlocked(edges, "a", "b")).toBe(true);
    expect(edgeBlocked(edges, "b", "a")).toBe(true);
    expect(edgeBlocked(edges, "a", "c")).toBe(false);
  });
});

describe("text wrapping", () => {
  const measure = (s: string) => s.length * 10;

  it("wraps at word boundaries and keeps explicit newlines", () => {
    expect(wrapText("uno dos tres cuatro", 80, measure)).toEqual(["uno dos", "tres", "cuatro"]);
    expect(wrapText("a\n\nb", 80, measure)).toEqual(["a", "", "b"]);
    expect(wrapText("", 80, measure)).toEqual([""]);
  });

  it("splits a word longer than the line", () => {
    expect(wrapText("abcdefghijkl", 50, measure)).toEqual(["abcde", "fghij", "kl"]);
  });

  it("ellipsizes the last visible line when text overflows", () => {
    const lines = ["primera", "segunda", "tercera"];
    expect(clampLines(lines, 3, 80, measure)).toEqual(lines);
    expect(clampLines(lines, 2, 80, measure)).toEqual(["primera", "segunda…"]);
    expect(clampLines(lines, 2, 60, measure)).toEqual(["primera", "segun…"]);
    expect(clampLines(lines, 0, 80, measure)).toEqual([]);
  });
});

describe("clipboard", () => {
  it("copies notes with only the edges between them and pastes fresh ids", () => {
    const doc = emptyBoard();
    const a = { ...noteNode(0, 0, 1), id: "a" };
    const b = { ...noteNode(300, 0, 2), id: "b" };
    const c = { ...noteNode(600, 0, 3), id: "c" };
    doc.nodes = { a, b, c };
    doc.edges = { e1: { id: "e1", from: "a", to: "b" }, e2: { id: "e2", from: "b", to: "c" } };

    const clip = copySelection(doc, ["a", "b"]);
    expect(clip.nodes.map((n) => n.id)).toEqual(["a", "b"]);
    expect(clip.edges.map((e) => e.id)).toEqual(["e1"]);

    const pasted = instantiate(clip, 24, 24, 10);
    const [pa, pb] = pasted.nodes;
    expect(pa.id).not.toBe("a");
    expect(pa.x).toBe(a.x + 24);
    expect(pasted.nodes.map((n) => n.z)).toEqual([11, 12]);
    expect(pasted.edges).toEqual([{ id: pasted.edges[0].id, from: pa.id, to: pb.id }]);
    expect(doc.nodes.a.x).toBe(a.x);
  });
});

describe("live nodes on the clipboard", () => {
  const withLive = () => {
    const doc = emptyBoard();
    doc.queries.q1 = { connectionId: "c", operationId: "o", parameters: {}, refresh: { everySeconds: 30 } };
    doc.nodes.n_live = { id: "n_live", kind: "live", x: 0, y: 0, w: 300, h: 200, z: 1, spec: {}, queryId: "q1", view: { kind: "indicator", spec: { value: "v" } } };
    return doc;
  };

  it("keeps the shared query when pasted on the same board", () => {
    const doc = withLive();
    const clip = copySelection(doc, ["n_live"]);
    expect(clip.queries).toEqual({ q1: doc.queries.q1 });
    const pasted = instantiate(clip, 24, 24, 1, doc);
    expect(pasted.queries).toEqual({});
    expect(pasted.nodes[0].queryId).toBe("q1");
  });

  it("copies the query to another board, under a new id when that id means something else there", () => {
    const clip = copySelection(withLive(), ["n_live"]);
    const empty = emptyBoard();
    expect(instantiate(clip, 0, 0, 0, empty).queries).toEqual({ q1: clip.queries.q1 });
    const other = emptyBoard();
    other.queries.q1 = { connectionId: "x", operationId: "y", parameters: {}, refresh: { everySeconds: 10 } };
    const pasted = instantiate(clip, 0, 0, 0, other);
    const [id] = Object.keys(pasted.queries);
    expect(id).not.toBe("q1");
    expect(pasted.nodes[0].queryId).toBe(id);
  });
});
