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
/** A pass of idle dots starts this often while someone is around. */
export const IDLE_EVERY_S = 20;
const IDLE_TRAVEL_S = 3;
const IDLE_GAP_S = 0.6;
const IDLE_SPREAD_S = 1;
export const IDLE_PASS_S = IDLE_SPREAD_S + IDLE_GAP_S * (IDLE_DOTS - 1) + IDLE_TRAVEL_S;
/** Idle passes stop this long after the last input or focus; a new reading sends a burst and does not extend them. */
export const AWAKE_S = 60;
const IDLE_FRAME_MS = 33;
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
  private readonly seen = new Map<string, string>();
  private readonly bursts = new Map<string, Float64Array>();

  /** Records the reading time of a query; a new one after the first starts a burst at `t` and returns true. */
  note(queryId: string, readingAt: string | undefined, t: number): boolean {
    if (!readingAt) return false;
    const before = this.seen.get(queryId);
    if (before === readingAt) return false;
    this.seen.set(queryId, readingAt);
    if (before === undefined) return false;
    let ring = this.bursts.get(queryId);
    if (!ring) {
      ring = new Float64Array(BURSTS_KEPT).fill(-Infinity);
      this.bursts.set(queryId, ring);
    }
    ring[1] = ring[0];
    ring[0] = t;
    return true;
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
  sized(ctx, r, t, reversed, { alpha, radius: DOT_R * px, glow: GLOW_R * px, night });
}

function sized(
  ctx: CanvasRenderingContext2D,
  r: Route,
  t: number,
  reversed: boolean,
  { alpha, radius, glow, night }: { alpha: number; radius: number; glow: number; night: boolean },
) {
  if (alpha <= 0.01) return;
  pointAt(r, reversed ? 1 - t : t, at);
  const base = ctx.globalAlpha;
  ctx.globalAlpha = base * alpha * (night ? 0.2 : 0.16);
  ctx.fillStyle = night ? THEME.accent : THEME.accentText;
  ctx.beginPath();
  ctx.arc(at.x, at.y, glow, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = base * alpha;
  ctx.fillStyle = THEME.accent;
  ctx.beginPath();
  ctx.arc(at.x, at.y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha = base;
}

export const RUN_DOTS = 4;
const RUN_GAP_S = 0.26;
const RUN_TRAVEL_S = 0.9;
const RUN_CYCLE_S = RUN_TRAVEL_S + RUN_GAP_S * RUN_DOTS;

/** Dot radius on a band `w` units wide: it grows with the band up to 3.5, and never gets smaller than the edge dots on screen. */
export const runDotRadius = (w: number, px: number) => Math.max(DOT_R * px, Math.min(3.5, 1.6 + w * 0.09));

/** Dots that keep travelling a band while the node at its end runs; none with reduced motion. */
export function drawRunDots(ctx: CanvasRenderingContext2D, r: Route, w: number, phase: number, f: FlowFrame): FlowNeed {
  if (f.reduced) return "none";
  const radius = runDotRadius(w, f.px);
  for (let i = 0; i < RUN_DOTS; i++) {
    const k = ((((f.t + phase * RUN_CYCLE_S - i * RUN_GAP_S) % RUN_CYCLE_S) + RUN_CYCLE_S) % RUN_CYCLE_S) / RUN_TRAVEL_S;
    if (k < 1) sized(ctx, r, k, false, { alpha: Math.sin(k * Math.PI) * 0.6 + 0.4, radius, glow: radius * 2.6, night: f.night });
  }
  return "burst";
}

/** Seconds the amber pulse of a legend change takes from the map to the filter it wrote to. */
export const PULSE_S = 0.45;

/** One amber dot at `k` in [0, 1) along an edge, for a change that just travelled it. */
export function pulseDot(ctx: CanvasRenderingContext2D, r: Route, k: number, reversed: boolean, px: number, night: boolean) {
  dot(ctx, r, 1 - (1 - k) * (1 - k), reversed, 1, px * 1.25, night);
}

/** Stable offset in [0, 1) so idle dots of different edges do not move in step. */
export function phaseOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + (id.codePointAt(i) ?? 0)) >>> 0;
  return (h % 997) / 997;
}

/** When idle dots pass: a short pass every IDLE_EVERY_S, the first one at wake, none while asleep. */
export class IdleFlow {
  private origin = 0;
  private awakeUntil = -Infinity;

  /** Keeps passes going for AWAKE_S more; returns true when it was asleep, so a pass starts now. */
  wake(t: number): boolean {
    const asleep = t >= this.awakeUntil;
    if (asleep) this.origin = t;
    this.awakeUntil = t + AWAKE_S;
    return asleep;
  }

  sleep() {
    this.awakeUntil = -Infinity;
  }

  private cycleStart(t: number): number {
    return t - ((t - this.origin) % IDLE_EVERY_S);
  }

  /** Seconds since the current pass started, or -1 between passes and while asleep. */
  passTime(t: number): number {
    const start = this.cycleStart(t);
    if (start >= this.awakeUntil) return -1;
    return t - start < IDLE_PASS_S ? t - start : -1;
  }

  /** Milliseconds until the next idle frame, or null when none comes before the next wake. */
  delayMs(t: number): number | null {
    if (this.passTime(t) >= 0) return IDLE_FRAME_MS;
    const next = this.cycleStart(t) + IDLE_EVERY_S;
    return next < this.awakeUntil ? Math.ceil((next - t) * 1000) : null;
  }
}

export interface FlowFrame {
  t: number;
  /** Seconds into the current idle pass, -1 when no idle dots show. */
  pass: number;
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
  for (const start of bursts) {
    for (let i = 0; i < BURST_DOTS; i++) {
      const k = (f.t - start - i * BURST_GAP_S) / BURST_S;
      if (k >= 1 || k < -1) continue;
      moving = true;
      if (k >= 0) dot(ctx, r, 1 - (1 - k) * (1 - k), reversed, Math.sin(k * Math.PI) * 0.6 + 0.4, f.px, f.night);
    }
  }
  return moving;
}

/** Position in [0, 1) of idle dot `i` on an edge `pass` seconds into a pass, or -1 while it is not on the edge. */
export function idleDotAt(pass: number, i: number, phase: number): number {
  if (pass < 0) return -1;
  const k = (pass - phase * IDLE_SPREAD_S - i * IDLE_GAP_S) / IDLE_TRAVEL_S;
  return k >= 0 && k < 1 ? k : -1;
}

/**
 * Dots travelling from the query node to the view: bursts after readings,
 * idle passes while live. Returns what it still needs to animate.
 */
export function drawDots(ctx: CanvasRenderingContext2D, r: Route, reversed: boolean, mode: FlowMode, bursts: Float64Array | undefined, phase: number, f: FlowFrame): FlowNeed {
  if (f.reduced || mode === "dim") return "none";
  const moving = !!bursts && burstDots(ctx, r, reversed, bursts, f);
  if (mode === "live") {
    for (let i = 0; i < IDLE_DOTS; i++) {
      const k = idleDotAt(f.pass, i, phase);
      if (k >= 0) dot(ctx, r, k, reversed, Math.sin(k * Math.PI) * 0.55, f.px, f.night);
    }
  }
  if (moving) return "burst";
  return mode === "live" ? "idle" : "none";
}
