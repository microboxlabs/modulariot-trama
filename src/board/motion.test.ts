import { describe, expect, it } from "vitest";
import {
  DRAG_SPRING,
  SETTLE_SPRING,
  approach,
  decay,
  easeOutBack,
  flightView,
  planFlight,
  springAtRest,
  stepSpring,
} from "./motion";

function run(params: typeof DRAG_SPRING, seconds: number, dt = 1 / 60) {
  const s = { p: 0, v: 0 };
  let peak = 0;
  for (let t = 0; t < seconds; t += dt) {
    stepSpring(s, 100, params, dt);
    peak = Math.max(peak, s.p);
  }
  return { s, peak };
}

describe("stepSpring", () => {
  it("settles the drag spring within half a second with little overshoot", () => {
    const { s, peak } = run(DRAG_SPRING, 0.5);
    expect(springAtRest(s, 100)).toBe(true);
    expect(peak).toBeLessThan(101);
  });

  it("gives the release spring a visible overshoot and then settles", () => {
    const { s, peak } = run(SETTLE_SPRING, 1.5);
    expect(peak).toBeGreaterThan(105);
    expect(springAtRest(s, 100)).toBe(true);
  });

  it("does not depend on the frame length", () => {
    const fast = run(SETTLE_SPRING, 0.2, 1 / 120).s.p;
    const slow = run(SETTLE_SPRING, 0.2, 1 / 20).s.p;
    expect(Math.abs(fast - slow)).toBeLessThan(3);
  });
});

describe("approach", () => {
  it("covers the same distance for one long frame or many short ones", () => {
    let a = 0;
    for (let i = 0; i < 10; i++) a = approach(a, 1, 14, 0.01);
    expect(a).toBeCloseTo(approach(0, 1, 14, 0.1), 10);
  });
});

describe("easeOutBack", () => {
  it("starts at 0, overshoots, ends at 1", () => {
    expect(easeOutBack(0)).toBeCloseTo(0, 10);
    expect(easeOutBack(1)).toBe(1);
    expect(Math.max(...[0.6, 0.7, 0.8].map(easeOutBack))).toBeGreaterThan(1);
  });
});

describe("decay", () => {
  it("slows a fling and stops it", () => {
    const vel = { x: 1500, y: 0 };
    let frames = 0;
    while (decay(vel, 1 / 60)) frames++;
    expect(vel.x).toBe(0);
    expect(frames).toBeGreaterThan(60);
    expect(frames).toBeLessThan(200);
  });
});

describe("planFlight", () => {
  it("starts at the current view and ends at the target", () => {
    const f = planFlight([0, 0, 1000], [500, 200, 400], 10);
    expect(f.duration).toBeGreaterThanOrEqual(0.45);
    expect(f.duration).toBeLessThanOrEqual(1.4);
    const start = flightView(f, 10).view;
    expect(start[0]).toBeCloseTo(0);
    expect(start[2]).toBeCloseTo(1000);
    const end = flightView(f, 10 + f.duration);
    expect(end.done).toBe(true);
    expect(end.view[0]).toBeCloseTo(500);
    expect(end.view[2]).toBeCloseTo(400);
  });
});
