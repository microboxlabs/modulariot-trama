import { describe, expect, it } from "vitest";
import { RestGuard } from "./rest";

describe("rest guard", () => {
  it("warns once after ten seconds of frames in a row, naming the cause", () => {
    const warnings: string[] = [];
    const g = new RestGuard(10, (m) => warnings.push(m));
    for (let t = 0; t <= 12; t += 0.5) g.frame(true, ["node m"], t);
    expect(warnings).toEqual(["The board redrew for 10 s without rest: node m"]);
  });

  it("starts over when a frame rests", () => {
    const warnings: string[] = [];
    const g = new RestGuard(10, (m) => warnings.push(m));
    for (let t = 0; t <= 30; t += 0.5) g.frame(t % 5 !== 0, ["flow"], t);
    expect(warnings).toEqual([]);
  });
});
