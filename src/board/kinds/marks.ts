import { easeCubicInOut, easeCubicOut } from "d3-ease";
import { interpolate } from "d3-interpolate";
import type { Frame } from "./types";

export type MarkValues = Record<string, number | string>;

export type Phase = "enter" | "update" | "exit";

export interface Mark<V extends MarkValues> {
  key: string;
  /** Current values, interpolated between the last two targets. */
  v: V;
  /** Target values of the latest reading. */
  to: V;
  /** 0 to 1 while entering, 1 to 0 while leaving. */
  alpha: number;
  phase: Phase;
  /** Seconds when the latest change of this mark started. */
  since: number;
}

interface Item<V extends MarkValues> extends Mark<V> {
  at: (k: number) => V;
  a0: number;
  a1: number;
  t0: number;
  order: number;
}

export interface MarksOptions<V extends MarkValues> {
  /** Seconds a change takes. */
  duration?: number;
  /** Values a new mark starts from; its target when absent. */
  enter?: (to: V) => V;
  /** Values a leaving mark goes to; where it is when absent. */
  exit?: (v: V) => V;
  /** Seconds of delay per position in the target list, for a short stagger. */
  stagger?: number;
}

export const MOVE_S = 0.75;

/** A time axis that advanced scrolls to its new range in the time between the two readings, up to this many seconds. */
export const FLOW_MAX_S = 30;

/**
 * Keyed marks that keep their identity between readings: new keys enter,
 * known keys move from where they are now, missing keys leave and are dropped
 * when their exit ends.
 */
export class Marks<V extends MarkValues> {
  private readonly items = new Map<string, Item<V>>();
  private list: Item<V>[] = [];
  private readonly o: Required<Pick<MarksOptions<V>, "duration" | "stagger">> & MarksOptions<V>;

  constructor(o: MarksOptions<V> = {}) {
    this.o = { duration: MOVE_S, stagger: 0, ...o };
  }

  /** Sets the targets of a new reading at `t` seconds; their order is the drawing order. */
  set(targets: Iterable<readonly [string, V]>, t: number): void {
    const seen = new Set<string>();
    let order = 0;
    for (const [key, to] of targets) {
      seen.add(key);
      this.target(key, to, t, order++);
    }
    for (const item of this.items.values()) {
      if (!seen.has(item.key) && item.phase !== "exit") this.leave(item, t, order++);
    }
    this.list = [...this.items.values()].sort((a, b) => a.order - b.order);
  }

  private target(key: string, to: V, t: number, order: number) {
    const animate = Number.isFinite(t);
    const t0 = t + this.o.stagger * order;
    const old = this.items.get(key);
    if (old) {
      Object.assign(old, { to, at: interpolate({ ...old.v }, to) as (k: number) => V, t0, since: t, a0: old.alpha, a1: 1, order });
      old.phase = "update";
      if (!animate) this.finish(old);
      return;
    }
    const from = animate ? (this.o.enter?.(to) ?? to) : to;
    const item: Item<V> = { key, v: { ...from }, to, alpha: animate ? 0 : 1, phase: "enter", since: t, at: interpolate({ ...from }, to) as (k: number) => V, a0: 0, a1: 1, t0, order };
    if (!animate) this.finish(item);
    this.items.set(key, item);
  }

  private leave(item: Item<V>, t: number, order: number) {
    const to = this.o.exit?.(item.v) ?? { ...item.v };
    Object.assign(item, { to, at: interpolate({ ...item.v }, to) as (k: number) => V, t0: t, since: t, a0: item.alpha, a1: 0, order });
    item.phase = "exit";
    if (!Number.isFinite(t)) this.items.delete(item.key);
  }

  private finish(item: Item<V>) {
    item.v = item.to;
    item.alpha = item.a1;
    item.at = () => item.to;
  }

  /** Moves every mark to time `t`; returns true while any is still moving. */
  step(t: number, reduced: boolean): boolean {
    let busy = false;
    let dropped = false;
    for (const item of this.list) {
      const raw = reduced ? 1 : (t - item.t0) / this.o.duration;
      const k = raw < 0 ? 0 : Math.min(1, raw);
      if (k < 1) busy = true;
      const ease = item.phase === "update" ? easeCubicInOut(k) : easeCubicOut(k);
      item.v = k >= 1 ? item.to : item.at(ease);
      item.alpha = item.a0 + (item.a1 - item.a0) * ease;
      if (k >= 1 && item.phase === "exit") {
        this.items.delete(item.key);
        dropped = true;
      }
    }
    if (dropped) this.list = this.list.filter((i) => this.items.has(i.key));
    return busy;
  }

  /** Marks in drawing order, leaving ones included. */
  all(): readonly Mark<V>[] {
    return this.list;
  }

  get(key: string): Mark<V> | undefined {
    return this.items.get(key);
  }

  get size(): number {
    return this.list.length;
  }
}

/** Ease for a one-off effect that started at `since` and lasts `seconds`; 1 when done. */
export function progress(f: Pick<Frame, "t" | "reduced">, since: number, seconds: number): number {
  if (f.reduced) return 1;
  const k = (f.t - since) / seconds;
  if (k <= 0) return 0;
  return k >= 1 ? 1 : easeCubicOut(k);
}

/** "far" outside the near level, "mid" while one screen pixel is still more than ~1.2 layout units, else "near". */
export type Detail = "far" | "mid" | "near";

export function detail(f: Pick<Frame, "lod" | "px">): Detail {
  if (f.lod === "far") return "far";
  return f.px > 1.2 ? "mid" : "near";
}

/** A scale domain that glides to its target, frame-rate independent. */
export class Glide {
  lo: number;
  hi: number;
  tlo: number;
  thi: number;

  constructor(lo = 0, hi = 1) {
    this.lo = this.tlo = lo;
    this.hi = this.thi = hi;
  }

  private left = 0;
  private seen: number | null = null;

  /** New target; the first one is taken at once when `snap`. With `seconds` it gets there at constant speed in that time. */
  to(lo: number, hi: number, snap = false, seconds = 0) {
    this.tlo = lo;
    this.thi = hi;
    this.left = snap ? 0 : seconds;
    this.seen = null;
    if (snap) {
      this.lo = lo;
      this.hi = hi;
    }
  }

  /** A timed move counts the seconds since the previous step of the same target when the frame has `t`: the board caps `dt`. */
  step(f: Pick<Frame, "dt" | "reduced"> & { t?: number }, rate = 6): boolean {
    const dt = f.t !== undefined && this.seen !== null ? f.t - this.seen : f.dt;
    this.seen = f.t ?? null;
    const eps = Math.abs(this.thi - this.tlo) * 0.0005 || 1e-9;
    if (f.reduced || (Math.abs(this.lo - this.tlo) < eps && Math.abs(this.hi - this.thi) < eps)) {
      this.lo = this.tlo;
      this.hi = this.thi;
      return false;
    }
    const k = this.left > 0 ? Math.min(1, dt / this.left) : 1 - Math.exp(-rate * f.dt);
    this.left = Math.max(0, this.left - dt);
    this.lo += (this.tlo - this.lo) * k;
    this.hi += (this.thi - this.hi) * k;
    return true;
  }
}
