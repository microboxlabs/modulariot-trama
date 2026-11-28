import type { Rect } from "./document";

export interface Point {
  x: number;
  y: number;
}

export type Side = "top" | "right" | "bottom" | "left";
export type Corner = "nw" | "ne" | "se" | "sw";

export const SIDES: Side[] = ["top", "right", "bottom", "left"];
export const CORNERS: Corner[] = ["nw", "ne", "se", "sw"];

export const MIN_W = 96;
export const MIN_H = 64;

export const contains = (r: Rect, p: Point, pad = 0) =>
  p.x >= r.x - pad && p.x <= r.x + r.w + pad && p.y >= r.y - pad && p.y <= r.y + r.h + pad;

export const intersects = (a: Rect, b: Rect) =>
  a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

export function rectFrom(a: Point, b: Point): Rect {
  return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}

export function bounds(rects: Rect[]): Rect | null {
  if (!rects.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

export function cornerPoint(r: Rect, c: Corner): Point {
  return { x: c === "nw" || c === "sw" ? r.x : r.x + r.w, y: c === "nw" || c === "ne" ? r.y : r.y + r.h };
}

export function sidePoint(r: Rect, s: Side): Point {
  switch (s) {
    case "top":
      return { x: r.x + r.w / 2, y: r.y };
    case "bottom":
      return { x: r.x + r.w / 2, y: r.y + r.h };
    case "left":
      return { x: r.x, y: r.y + r.h / 2 };
    case "right":
      return { x: r.x + r.w, y: r.y + r.h / 2 };
  }
}

export const NORMAL: Record<Side, Point> = {
  top: { x: 0, y: -1 },
  right: { x: 1, y: 0 },
  bottom: { x: 0, y: 1 },
  left: { x: -1, y: 0 },
};

/** Topmost item whose rect contains `p`; `items` are in paint order (last is on top). */
export function topHit<T extends Rect>(items: T[], p: Point): T | null {
  for (let i = items.length - 1; i >= 0; i--) if (contains(items[i], p)) return items[i];
  return null;
}

export function hitCorner(r: Rect, p: Point, tol: number): Corner | null {
  for (const c of CORNERS) {
    const q = cornerPoint(r, c);
    if (Math.abs(q.x - p.x) <= tol && Math.abs(q.y - p.y) <= tol) return c;
  }
  return null;
}

export function hitSide(r: Rect, p: Point, offset: number, tol: number): Side | null {
  for (const s of SIDES) {
    const q = sidePoint(r, s);
    const n = NORMAL[s];
    if (Math.hypot(q.x + n.x * offset - p.x, q.y + n.y * offset - p.y) <= tol) return s;
  }
  return null;
}

/** New rect after dragging `corner` by (dx, dy); the opposite corner stays put. */
export function resizeRect(start: Rect, corner: Corner, dx: number, dy: number): Rect {
  const west = corner === "nw" || corner === "sw";
  const north = corner === "nw" || corner === "ne";
  const w = Math.max(MIN_W, start.w + (west ? -dx : dx));
  const h = Math.max(MIN_H, start.h + (north ? -dy : dy));
  return {
    x: west ? start.x + start.w - w : start.x,
    y: north ? start.y + start.h - h : start.y,
    w,
    h,
  };
}

/** Ids of the items the marquee touches. */
export function marquee<T extends Rect & { id: string }>(items: T[], area: Rect): string[] {
  return items.filter((n) => intersects(n, area)).map((n) => n.id);
}
