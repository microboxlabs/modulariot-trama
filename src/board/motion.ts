import { interpolateZoom, type ZoomInterpolator, type ZoomView } from "d3-interpolate";

// @types/d3-interpolate omits interpolateZoom.rho (d3-interpolate 2+).
const zoomPath = (
  interpolateZoom as unknown as { rho(r: number): (a: ZoomView, b: ZoomView) => ZoomInterpolator }
).rho(1.25);

export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);

export const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
export const easeInOutCubic = (t: number) =>
  t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
export function easeOutBack(t: number) {
  const c1 = 1.4;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}

/** Frame-rate independent exponential approach: `rate` is 1/seconds. */
export const approach = (from: number, to: number, rate: number, dt: number) =>
  from + (to - from) * (1 - Math.exp(-rate * dt));

export interface Spring1 {
  p: number;
  v: number;
}

export interface SpringParams {
  stiffness: number;
  damping: number;
}

export const DRAG_SPRING: SpringParams = { stiffness: 420, damping: 0.9 };
export const SETTLE_SPRING: SpringParams = { stiffness: 170, damping: 0.62 };

const SUBSTEP = 1 / 120;

/** Damped spring toward `target`; `damping` is the damping ratio (1 = critical). */
export function stepSpring(s: Spring1, target: number, { stiffness, damping }: SpringParams, dt: number) {
  const c = 2 * Math.sqrt(stiffness) * damping;
  for (let left = dt; left > 0; left -= SUBSTEP) {
    const h = Math.min(SUBSTEP, left);
    s.v += ((target - s.p) * stiffness - s.v * c) * h;
    s.p += s.v * h;
  }
}

export const springAtRest = (s: Spring1, target: number) =>
  Math.abs(target - s.p) < 0.05 && Math.abs(s.v) < 1;

export const PAN_FRICTION = 4.2;
const MIN_FLING = 5;

/** Decays a pan velocity in px/s; returns false once it is too slow to matter. */
export function decay(vel: { x: number; y: number }, dt: number): boolean {
  const f = Math.exp(-PAN_FRICTION * dt);
  vel.x *= f;
  vel.y *= f;
  if (Math.hypot(vel.x, vel.y) < MIN_FLING) {
    vel.x = 0;
    vel.y = 0;
    return false;
  }
  return true;
}

export interface Flight {
  at: (t: number) => ZoomView;
  t0: number;
  duration: number;
}

/** A pan-and-zoom path between two views given as [centerX, centerY, visibleWidth] in world units. */
export function planFlight(from: ZoomView, to: ZoomView, t0: number): Flight {
  const at = zoomPath(from, to);
  return { at, t0, duration: clamp((at.duration / 1000) * 0.8, 0.45, 1.4) };
}

export function flightView(f: Flight, now: number): { view: ZoomView; done: boolean } {
  const t = clamp((now - f.t0) / f.duration, 0, 1);
  return { view: f.at(easeInOutCubic(t)), done: t >= 1 };
}
