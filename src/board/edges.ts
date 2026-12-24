import type { BoardEdge, Rect } from "./document";
import { NORMAL, SIDES, sidePoint, type Point, type Side } from "./geometry";

export interface Route {
  p0: Point;
  c0: Point;
  c1: Point;
  p1: Point;
  from: Side;
  to: Side | null;
}

const center = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });
const dot = (a: Point, b: Point) => a.x * b.x + a.y * b.y;

function handleLength(p0: Point, p1: Point) {
  return Math.min(160, Math.max(24, Math.hypot(p1.x - p0.x, p1.y - p0.y) * 0.4));
}

/** How far `q` lies in front of side `s` of a rectangle, measured from that side's midpoint `p`. */
const ahead = (s: Side, p: Point, q: Point) => dot(NORMAL[s], { x: q.x - p.x, y: q.y - p.y });
const MIN_AHEAD = 12;

function pairScore(a: Rect, b: Rect, from: Side, to: Side): number {
  const ca = center(a);
  const cb = center(b);
  const p0 = sidePoint(a, from);
  const p1 = sidePoint(b, to);
  const d = Math.hypot(p1.x - p0.x, p1.y - p0.y);
  const facesB = dot(NORMAL[from], { x: cb.x - ca.x, y: cb.y - ca.y }) > 0;
  const facesA = dot(NORMAL[to], { x: ca.x - cb.x, y: ca.y - cb.y }) > 0;
  const clear = ahead(from, p0, p1) >= MIN_AHEAD && ahead(to, p1, p0) >= MIN_AHEAD;
  return d + (facesB ? 0 : 1e6) + (facesA ? 0 : 1e6) + (clear ? 0 : 1e3);
}

/**
 * Picks the pair of side midpoints that are closest, preferring sides that face
 * each other and ends that lie in front of the other end's side, and bends the
 * curve out along both side normals, no further than the other end.
 */
export function route(a: Rect, b: Rect): Route {
  let best: { from: Side; to: Side; score: number } | null = null;
  for (const from of SIDES) {
    for (const to of SIDES) {
      const score = pairScore(a, b, from, to);
      if (!best || score < best.score) best = { from, to, score };
    }
  }
  const { from, to } = best!;
  const p0 = sidePoint(a, from);
  const p1 = sidePoint(b, to);
  const k = handleLength(p0, p1);
  const k0 = Math.min(k, Math.max(24, ahead(from, p0, p1)));
  const k1 = Math.min(k, Math.max(24, ahead(to, p1, p0)));
  return {
    p0,
    c0: { x: p0.x + NORMAL[from].x * k0, y: p0.y + NORMAL[from].y * k0 },
    c1: { x: p1.x + NORMAL[to].x * k1, y: p1.y + NORMAL[to].y * k1 },
    p1,
    from,
    to,
  };
}

/** Curve from a given side of `a` to a loose point, for an edge being drawn. */
export function routeToPoint(a: Rect, from: Side, p1: Point): Route {
  const p0 = sidePoint(a, from);
  const k = handleLength(p0, p1);
  return { p0, c0: { x: p0.x + NORMAL[from].x * k, y: p0.y + NORMAL[from].y * k }, c1: p1, p1, from, to: null };
}

export function bezier(r: Route, t: number): Point {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  return {
    x: a * r.p0.x + b * r.c0.x + c * r.c1.x + d * r.p1.x,
    y: a * r.p0.y + b * r.c0.y + c * r.c1.y + d * r.p1.y,
  };
}

function segmentDistance(p: Point, a: Point, b: Point) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l = dx * dx + dy * dy;
  const t = l ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l)) : 0;
  return Math.hypot(a.x + t * dx - p.x, a.y + t * dy - p.y);
}

export function distanceToRoute(r: Route, p: Point, steps = 32): number {
  let min = Infinity;
  let prev = r.p0;
  for (let i = 1; i <= steps; i++) {
    const q = bezier(r, i / steps);
    min = Math.min(min, segmentDistance(p, prev, q));
    prev = q;
  }
  return min;
}

/** True when an edge between the two notes would be a self-edge or repeat an existing one in either direction. */
export function edgeBlocked(edges: Record<string, BoardEdge>, from: string, to: string): boolean {
  if (from === to) return true;
  return Object.values(edges).some(
    (e) => (e.from === from && e.to === to) || (e.from === to && e.to === from),
  );
}
