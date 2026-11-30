import { describe, expect, it } from "vitest";
import { Cameras, revealCenter } from "./camera";

describe("map cameras", () => {
  it("follows the data until the person moves the map", () => {
    const c = new Cameras();
    expect(c.follows("m")).toBe(true);
    expect(c.recall("m", 1)).toBeNull();
    c.remember("m", { center: [-70.6, -33.4], zoom: 11 }, 1);
    expect(c.follows("m")).toBe(false);
    expect(c.follows("other")).toBe(true);
  });

  it("gives a recreated map the view the person left, at any board zoom", () => {
    const c = new Cameras();
    c.remember("m", { center: [-70.6, -33.4], zoom: 11 }, 2);
    expect(c.recall("m", 2)).toEqual({ center: [-70.6, -33.4], zoom: 11 });
    expect(c.recall("m", 1)?.zoom).toBeCloseTo(10);
    expect(c.recall("m", 4)?.zoom).toBeCloseTo(12);
  });

  it("reframes back to following the data", () => {
    const c = new Cameras();
    c.remember("m", { center: [0, 0], zoom: 5 }, 1);
    c.reframe("m");
    expect(c.follows("m")).toBe(true);
    expect(c.recall("m", 1)).toBeNull();
  });

  it("pans only to a selected unit that is out of view", () => {
    const shown: [number, number, number, number] = [-71, -34, -70, -33];
    expect(revealCenter(shown, [-70.5, -33.5])).toBeNull();
    expect(revealCenter(shown, [-72, -33.5])).toEqual([-72, -33.5]);
  });
});
