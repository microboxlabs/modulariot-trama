import { describe, expect, it } from "vitest";
import { overlaps } from "../map";
import { clusterBox, clusterHeight, countPill, overlapping, pinBox, separate, type SpreadPoint } from "./cluster";

const PIN = 28;

/** 2,500 units on a 900 × 460 map: most along a narrow coast with dense ports, the rest scattered inland. */
function fleet(n = 2500): SpreadPoint[] {
  let seed = 7;
  const rnd = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  const ports = [[300, 40], [320, 120], [310, 200], [330, 260], [345, 330], [360, 420]];
  return Array.from({ length: n }, (_, i) => {
    const r = rnd();
    let x: number;
    let y: number;
    if (r < 0.55) {
      const [px, py] = ports[i % ports.length];
      x = px + (rnd() - 0.5) * 18;
      y = py + (rnd() - 0.5) * 18;
    } else if (r < 0.9) {
      y = rnd() * 460;
      x = 300 + y * 0.12 + (rnd() - 0.5) * 30;
    } else {
      x = rnd() * 900;
      y = rnd() * 460;
    }
    return { key: `U${i}`, x, y, rank: i % 4 };
  });
}

function boxes(points: SpreadPoint[], groups: string[][]) {
  const at = new Map(points.map((p) => [p.key, p]));
  const inGroup = new Set(groups.flat());
  const clusters = groups.map((g) => {
    const x = g.reduce((t, k) => t + at.get(k)!.x, 0) / g.length;
    const y = g.reduce((t, k) => t + at.get(k)!.y, 0) / g.length;
    return clusterBox(x, y, g.length, PIN, 1);
  });
  const pins = points.filter((p) => !inGroup.has(p.key)).map((p) => pinBox(p.x, p.y, PIN));
  return { clusters, pins };
}

describe("pin clusters", () => {
  it("grow slowly with the count and stop at twice a pin", () => {
    expect(clusterHeight(PIN, 2)).toBeCloseTo(PIN * 1.325, 1);
    expect(clusterHeight(PIN, 100)).toBeCloseTo(PIN * 1.75);
    expect(clusterHeight(PIN, 1000)).toBe(PIN * 2);
    expect(clusterHeight(PIN, 2500)).toBe(PIN * 2);
    expect(countPill(2500, clusterHeight(PIN, 2500), 1).size).toBe(13);
  });

  it("keep the count and badge inside the footprint", () => {
    const h = clusterHeight(PIN, 640);
    const p = countPill(640, h, 1);
    const b = clusterBox(0, 0, 640, PIN, 1);
    expect(b.x0).toBeLessThanOrEqual(p.dx - p.w / 2);
    expect(b.y1).toBeGreaterThanOrEqual(p.dy + p.h / 2);
    expect(b.y0).toBeLessThan(-0.57 * h);
  });

  it("never overlap each other or a pin, for 2,500 units at any scale, and keep every unit once", () => {
    for (const spread of [0.05, 0.2, 0.5, 1, 2, 4, 12]) {
      const points = fleet().map((p) => ({ ...p, x: 450 + (p.x - 450) * spread, y: 230 + (p.y - 230) * spread }));
      const groups = separate(points, overlaps(points, PIN * 0.45 * 2.2), PIN, 1);
      const keys = groups.flat();
      expect(new Set(keys).size).toBe(keys.length);
      const { clusters, pins } = boxes(points, groups);
      for (let i = 0; i < clusters.length; i++) {
        for (let j = i + 1; j < clusters.length; j++) expect(overlapping(clusters[i], clusters[j]), `clusters ${i} and ${j} at ×${spread}`).toBe(false);
        for (const p of pins) expect(overlapping(clusters[i], p), `cluster ${i} and a pin at ×${spread}`).toBe(false);
      }
    }
  });

  it("merges two clusters whose drops are apart but whose count reaches the other", () => {
    const pair = (x: number, prefix: string): SpreadPoint[] => Array.from({ length: 60 }, (_, i) => ({ key: `${prefix}${i}`, x: x + (i % 3), y: 100 + (i % 4), rank: 0 }));
    const points = [...pair(100, "a"), ...pair(140, "b")];
    const groups = overlaps(points, PIN);
    expect(groups).toHaveLength(2);
    expect(separate(points, groups, PIN, 1)).toHaveLength(1);
    const far = [...pair(100, "a"), ...pair(260, "b")];
    expect(separate(far, overlaps(far, PIN), PIN, 1)).toHaveLength(2);
  });
});
