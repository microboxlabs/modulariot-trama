import { describe, expect, it } from "vitest";
import { AWAKE_S, drawDots, FlowClock, flowMode, IDLE_EVERY_S, IDLE_PASS_S, idleDotAt, IdleFlow, MAX_DOTS } from "./flow";
import type { Route } from "./edges";

const r: Route = { p0: { x: 0, y: 0 }, c0: { x: 50, y: 0 }, c1: { x: 50, y: 100 }, p1: { x: 100, y: 100 }, from: "right", to: "left" };

function counter() {
  let arcs = 0;
  const ctx = { globalAlpha: 1, fillStyle: "", beginPath() {}, arc() { arcs++; }, fill() {} } as unknown as CanvasRenderingContext2D;
  return { ctx, dots: () => arcs / 2 };
}

describe("edge flow", () => {
  it("moves only while the query is live, and dims failing ones", () => {
    expect(flowMode("vivo", false)).toBe("live");
    expect(flowMode("vivo", true)).toBe("still");
    for (const s of ["sin_conexion", "error", "atrasado"] as const) expect(flowMode(s, false)).toBe("dim");
    expect(flowMode("cargando", false)).toBe("still");
  });

  it("bursts on a new reading after the first, never on the first", () => {
    const c = new FlowClock();
    expect(c.note("q", "2026-01-01T00:00:00Z", 1)).toBe(false);
    expect(c.burstsOf("q")).toBeUndefined();
    expect(c.note("q", "2026-01-01T00:00:00Z", 2)).toBe(false);
    expect(c.burstsOf("q")).toBeUndefined();
    expect(c.note("q", "2026-01-01T00:00:30Z", 3)).toBe(true);
    expect(c.burstsOf("q")?.[0]).toBe(3);
  });

  it("caps the dots on an edge and stops asking for frames when nothing moves", () => {
    const c = new FlowClock();
    c.note("q", "a", 0);
    c.note("q", "b", 10);
    c.note("q", "c", 10.05);
    c.note("q", "d", 10.1);
    const f = { t: 10.5, pass: -1, px: 1, reduced: false, night: false };
    const live = counter();
    expect(drawDots(live.ctx, r, false, "live", c.burstsOf("q"), 0, f)).toBe("burst");
    expect(live.dots()).toBeLessThanOrEqual(MAX_DOTS);
    expect(drawDots(counter().ctx, r, false, "live", c.burstsOf("q"), 0, { ...f, t: 20 })).toBe("idle");
    expect(drawDots(counter().ctx, r, false, "still", c.burstsOf("q"), 0, { ...f, t: 20 })).toBe("none");
    const reduced = counter();
    expect(drawDots(reduced.ctx, r, false, "live", c.burstsOf("q"), 0, { ...f, reduced: true })).toBe("none");
    expect(reduced.dots()).toBe(0);
    expect(drawDots(counter().ctx, r, false, "dim", c.burstsOf("q"), 0, f)).toBe("none");
  });

  it("draws idle dots only during a pass, and still reports the live edge between passes", () => {
    const during = counter();
    const f = { t: 0, pass: 1, px: 1, reduced: false, night: false };
    expect(drawDots(during.ctx, r, false, "live", undefined, 0, f)).toBe("idle");
    expect(during.dots()).toBeGreaterThan(0);
    const between = counter();
    expect(drawDots(between.ctx, r, false, "live", undefined, 0, { ...f, pass: -1 })).toBe("idle");
    expect(between.dots()).toBe(0);
    expect(idleDotAt(0, 0, 0)).toBe(0);
    expect(idleDotAt(IDLE_PASS_S, 0, 0)).toBe(-1);
    expect(idleDotAt(IDLE_PASS_S, 1, 0.999)).toBe(-1);
  });
});

describe("idle flow schedule", () => {
  it("is asleep until woken and asks for no frames", () => {
    const idle = new IdleFlow();
    expect(idle.passTime(100)).toBe(-1);
    expect(idle.delayMs(100)).toBeNull();
  });

  it("starts a pass on wake, then waits for the next one", () => {
    const idle = new IdleFlow();
    expect(idle.wake(100)).toBe(true);
    expect(idle.wake(101)).toBe(false);
    expect(idle.passTime(101)).toBe(1);
    expect(idle.delayMs(101)).toBe(33);
    const gap = 100 + IDLE_PASS_S + 1;
    expect(idle.passTime(gap)).toBe(-1);
    expect(idle.delayMs(gap)).toBe(Math.ceil((100 + IDLE_EVERY_S - gap) * 1000));
    expect(idle.passTime(100 + IDLE_EVERY_S + 0.5)).toBeCloseTo(0.5);
  });

  it("finishes a pass that started while awake, then stops", () => {
    const idle = new IdleFlow();
    idle.wake(0);
    idle.wake(1);
    const lastStart = 3 * IDLE_EVERY_S;
    expect(lastStart).toBeLessThan(1 + AWAKE_S);
    expect(idle.passTime(lastStart + 1.5)).toBeCloseTo(1.5);
    expect(idle.delayMs(lastStart + IDLE_PASS_S + 0.1)).toBeNull();
    expect(idle.wake(lastStart + IDLE_PASS_S + 5)).toBe(true);
    expect(idle.passTime(lastStart + IDLE_PASS_S + 5)).toBe(0);
  });

  it("stops at once on sleep", () => {
    const idle = new IdleFlow();
    idle.wake(0);
    idle.sleep();
    expect(idle.passTime(1)).toBe(-1);
    expect(idle.delayMs(1)).toBeNull();
  });
});
