import { describe, expect, it } from "vitest";
import { drawDots, FlowClock, flowMode, MAX_DOTS } from "./flow";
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
    c.note("q", "2026-01-01T00:00:00Z", 1);
    expect(c.burstsOf("q")).toBeUndefined();
    c.note("q", "2026-01-01T00:00:00Z", 2);
    expect(c.burstsOf("q")).toBeUndefined();
    c.note("q", "2026-01-01T00:00:30Z", 3);
    expect(c.burstsOf("q")?.[0]).toBe(3);
  });

  it("caps the dots on an edge and stops asking for frames when nothing moves", () => {
    const c = new FlowClock();
    c.note("q", "a", 0);
    c.note("q", "b", 10);
    c.note("q", "c", 10.05);
    c.note("q", "d", 10.1);
    const f = { t: 10.5, px: 1, reduced: false, night: false };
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
});
