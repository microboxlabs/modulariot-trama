import { describe, expect, it } from "vitest";
import { sampleReading } from "./draw";
import { fakeCtx } from "./fakectx";
import { kind, swapAlpha } from "./ranking";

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

describe("ranking group colours", () => {
  it("gives a group the same colour whichever group leads the ranking", () => {
    const spec = { ...kind.sample!().spec, key: "marca", value: "pct", category: "tipo" };
    const first = kind.update(null, sampleReading([{ marca: "A", pct: 9, tipo: "Competidor" }, { marca: "B", pct: 5, tipo: "Propia" }]), spec, 0);
    const second = kind.update(null, sampleReading([{ marca: "B", pct: 9, tipo: "Propia" }, { marca: "A", pct: 5, tipo: "Competidor" }]), spec, 0);
    const drawn = (m: typeof first) => Object.fromEntries([...m.entries.values()].sort((a, b) => a.rank - b.rank).map((e) => [e.category, m.colors.color(e.category!)]));
    expect(drawn(second)).toEqual(drawn(first));
    expect(drawn(first).Propia).not.toBe(drawn(first).Competidor);
  });

  it("names the groups in a legend above the bars", () => {
    const spec = { ...kind.sample!().spec, key: "marca", value: "pct", category: "tipo" };
    const m = kind.update(null, sampleReading([{ marca: "A", pct: 9, tipo: "Propia" }, { marca: "B", pct: 5, tipo: "Competidor" }]), spec, 0);
    const out: string[] = [];
    const ctx = fakeCtx();
    ctx.fillText = (text: string) => void out.push(text);
    kind.draw(ctx, m, spec, { w: 400, h: 300, body: { x: 0, y: 32, w: 400, h: 268 }, px: 1, lod: "near", t: 10, dt: 0.016, reduced: true, hover: null });
    expect(out.slice(0, 2)).toEqual(["Competidor", "Propia"]);
  });
});
