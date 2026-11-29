import { describe, expect, it } from "vitest";
import { swapAlpha } from "./ranking";

describe("ranking swap labels", () => {
  it("shows a moving bar's label at both ends and fades it in between", () => {
    expect(swapAlpha(3, 3, 3)).toBe(1);
    expect(swapAlpha(5, 5, 1)).toBe(1);
    expect(swapAlpha(1, 5, 1)).toBe(1);
    expect(swapAlpha(3, 5, 1)).toBeCloseTo(0.15);
    expect(swapAlpha(0.5, 0, 1)).toBeCloseTo(0.15);
    expect(swapAlpha(0.1, 0, 1)).toBeGreaterThan(0.8);
  });
});
