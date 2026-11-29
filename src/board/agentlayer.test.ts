import { describe, expect, it } from "vitest";
import { RECENT_S, hitsIndicator, holdEdge } from "./agentlayer";

describe("edge indicator", () => {
  it("stays where it is while the pointer is near it", () => {
    const prev = { x: 1324, y: 700 };
    const next = { x: 1285, y: 755 };
    expect(holdEdge(prev, next, { x: 1320, y: 705 })).toBe(prev);
    expect(holdEdge(prev, next, { x: 900, y: 400 })).toBe(next);
    expect(holdEdge(prev, next, null)).toBe(next);
    expect(holdEdge(null, next, { x: 1285, y: 755 })).toBe(next);
  });

  it("takes a click where it was a moment ago, not long ago", () => {
    const seen = [{ x: 1324, y: 700, t: 10 }];
    const now = { x: 1285, y: 755 };
    expect(hitsIndicator(now, seen, { x: 1290, y: 750 }, 10.2)).toBe(true);
    expect(hitsIndicator(now, seen, { x: 1322, y: 702 }, 10 + RECENT_S - 0.1)).toBe(true);
    expect(hitsIndicator(now, seen, { x: 1322, y: 702 }, 10 + RECENT_S + 0.1)).toBe(false);
    expect(hitsIndicator(null, [], { x: 1322, y: 702 }, 10)).toBe(false);
  });
});
