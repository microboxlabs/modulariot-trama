import type { LiveStatus } from "../live/client";
import { THEME } from "../theme";
import type { Route } from "./edges";

/** How the edge from a query node to one of its views moves. */
export type FlowMode = "still" | "live" | "dim";

export const BURST_DOTS = 5;
const BURST_GAP_S = 0.08;
const BURST_S = 1.1;
const BURSTS_KEPT = 2;
const IDLE_DOTS = 2;
const IDLE_PERIOD_S = 6;
const HIGHLIGHT_S = 0.9;
/** At most this many dots on one edge at a time. */
export const MAX_DOTS = BURST_DOTS * BURSTS_KEPT + IDLE_DOTS;
const DOT_R = 2;
const GLOW_R = 5.5;

export function flowMode(status: LiveStatus, paused: boolean): FlowMode {
  if (paused) return "still";
  if (status === "vivo") return "live";
  if (status === "sin_conexion" || status === "error" || status === "atrasado") return "dim";
  return "still";
}

/** What an edge has to draw right now; `none` lets the animation loop stop. */
export type FlowNeed = "none" | "idle" | "burst";

const NEED_RANK: Record<FlowNeed, number> = { none: 0, idle: 1, burst: 2 };
export const moreUrgent = (a: FlowNeed, b: FlowNeed): FlowNeed => (NEED_RANK[a] >= NEED_RANK[b] ? a : b);

/** Readings seen per query and when the last ones arrived, to send bursts of dots. */
export class FlowClock {
  private seen = new Map<string, string>();
  private bursts = new Map<string, Float64Array>();

  /** Records the reading time of a query; a new one after the first starts a burst at `t`. */
  note(queryId: string, readingAt: string | undefined, t: number) {
    if (!readingAt) return;
    const before = this.seen.get(queryId);
    if (before === readingAt) return;
    this.seen.set(queryId, readingAt);
    if (before === undefined) return;
    let ring = this.bursts.get(queryId);
    if (!ring) {
      ring = new Float64Array(BURSTS_KEPT).fill(-Infinity);
      this.bursts.set(queryId, ring);
    }
    ring[1] = ring[0];
    ring[0] = t;
  }

  /** Start times of the latest bursts of a query, newest first. */
  burstsOf(queryId: string): Float64Array | undefined {
    return this.bursts.get(queryId);
  }

  clear() {
    this.seen.clear();
    this.bursts.clear();
  }
}

function pointAt(r: Route, t: number, out: { x: number; y: number }) {
  const u = 1 - t;
  const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
  out.x = a * r.p0.x + b * r.c0.x + c * r.c1.x + d * r.p1.x;
  out.y = a * r.p0.y + b * r.c0.y + c * r.c1.y + d * r.p1.y;
}

const at = { x: 0, y: 0 };

function dot(ctx: CanvasRenderingContext2D, r: Route, t: number, reversed: boolean, alpha: number, px: number, night: boolean) {
  if (alpha <= 0.01) return;
  pointAt(r, reversed ? 1 - t : t, at);
  const base = ctx.globalAlpha;
  ctx.globalAlpha = base * alpha * (night ? 0.2 : 0.16);
  ctx.fillStyle = night ? THEME.accent : THEME.accentText;
  ctx.beginPath();
  ctx.arc(at.x, at.y, GLOW_R * px, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = base * alpha;
  ctx.fillStyle = THEME.accent;
  ctx.beginPath();
  ctx.arc(at.x, at.y, DOT_R * px, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = base;
}

/** Stable offset in [0, 1) so idle dots of different edges do not move in step. */
export function phaseOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return (h % 997) / 997;
}

export interface FlowFrame {
  t: number;
  px: number;
  reduced: boolean;
  night: boolean;
}

/** Strength in [0, 1] of the reduced-motion highlight after the latest reading. */
export function highlight(bursts: Float64Array | undefined, t: number): number {
  if (!bursts) return 0;
  const k = 1 - (t - bursts[0]) / HIGHLIGHT_S;
  return k > 0 && k <= 1 ? k : 0;
}

/** Dots of the bursts that are still on the edge; true while one of them has not arrived. */
function burstDots(ctx: CanvasRenderingContext2D, r: Route, reversed: boolean, bursts: Float64Array, f: FlowFrame): boolean {
  let moving = false;
  for (let b = 0; b < bursts.length; b++) {
    const start = bursts[b];
    for (let i = 0; i < BURST_DOTS; i++) {
      const k = (f.t - start - i * BURST_GAP_S) / BURST_S;
      if (k >= 1 || k < -1) continue;
      moving = true;
      if (k >= 0) dot(ctx, r, 1 - (1 - k) * (1 - k), reversed, Math.sin(k * Math.PI) * 0.6 + 0.4, f.px, f.night);
    }
  }
  return moving;
}

/**
 * Dots travelling from the query node to the view: bursts after readings, a
 * slow idle flow while live. Returns what it still needs to animate.
 */
export function drawDots(ctx: CanvasRenderingContext2D, r: Route, reversed: boolean, mode: FlowMode, bursts: Float64Array | undefined, phase: number, f: FlowFrame): FlowNeed {
  if (f.reduced || mode === "dim") return "none";
  const moving = !!bursts && burstDots(ctx, r, reversed, bursts, f);
  if (mode === "live") {
    for (let i = 0; i < IDLE_DOTS; i++) {
      const k = (f.t / IDLE_PERIOD_S + i / IDLE_DOTS + phase) % 1;
      dot(ctx, r, k, reversed, Math.sin(k * Math.PI) * 0.55, f.px, f.night);
    }
  }
  if (moving) return "burst";
  return mode === "live" ? "idle" : "none";
}
