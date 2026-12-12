import { scaleLinear } from "d3-scale";
import { describe, expect, it } from "vitest";
import { AXES, axisTitles, linearAxis, plotBox, type AxesSpec } from "./axes";
import { fakeCtx } from "./fakectx";

const area = { x: 0, y: 40, w: 400, h: 200 };
const texts = (run: (ctx: CanvasRenderingContext2D) => void) => {
  const out: { text: string; x: number; y: number }[] = [];
  const ctx = fakeCtx();
  ctx.fillText = (text: string, x: number, y: number) => void out.push({ text, x, y });
  run(ctx);
  return out;
};

describe("plotBox", () => {
  it("leaves the room for the tick labels on the side of each axis", () => {
    expect(plotBox(area, AXES, 44)).toEqual({ x: 44, y: 40, w: 340, h: 176 });
    expect(plotBox(area, { ...AXES, xAxis: "top", yAxis: "right" }, 44)).toEqual({ x: 16, y: 58, w: 340, h: 172 });
  });

  it("leaves a line under a bottom axis for its title", () => {
    expect(plotBox(area, { ...AXES, xTitle: "km" }, 44).h).toBe(162);
    expect(plotBox(area, { ...AXES, xAxis: "top", xTitle: "km" }, 44).h).toBe(172);
  });
});

describe("linearAxis", () => {
  const box = { x: 44, y: 40, w: 340, h: 176 };
  const scale = scaleLinear().domain([0, 100]).range([box.x, box.x + box.w]);

  it("writes the ticks outside the plot on its side", () => {
    const below = texts((ctx) => linearAxis(ctx, { scale, side: "bottom", box, px: 1 }));
    const above = texts((ctx) => linearAxis(ctx, { scale, side: "top", box, px: 1 }));
    expect(below.every((t) => t.y > box.y + box.h)).toBe(true);
    expect(above.every((t) => t.y < box.y)).toBe(true);
    expect(above.map((t) => t.text)).toEqual(below.map((t) => t.text));
  });

  it("takes the ticks and their text from the caller", () => {
    const got = texts((ctx) => linearAxis(ctx, { scale, side: "bottom", box, px: 1, ticks: [0, 50], text: (v) => `${v} %` }));
    expect(got.map((t) => t.text)).toEqual(["0 %", "50 %"]);
  });
});

describe("axisTitles", () => {
  const body = { x: 0, w: 400 };
  const titles = (a: Partial<AxesSpec>) => {
    const spec = { ...AXES, ...a };
    const box = plotBox(area, spec, 44);
    let used = { left: 0, right: 0 };
    const got = texts((ctx) => {
      used = axisTitles(ctx, box, body, { xAxis: spec.xAxis, yAxis: spec.yAxis, x: spec.xTitle, y: spec.yTitle, xNumbers: true });
    });
    return { got, used, box };
  };

  it("writes the horizontal title under a bottom axis and above a top one", () => {
    const bottom = titles({ xTitle: "km" });
    expect(bottom.got).toEqual([{ text: "km →", x: 384, y: bottom.box.y + bottom.box.h + 21 }]);
    const top = titles({ xTitle: "km", xAxis: "top" });
    expect(top.got[0].y).toBeLessThan(top.box.y - 18);
  });

  it("returns the width the titles take at each end of the line above the plot", () => {
    expect(titles({ xTitle: "km" }).used).toEqual({ left: 0, right: 0 });
    expect(titles({ yTitle: "región" }).used).toEqual({ left: 52, right: 0 });
    expect(titles({ yTitle: "región", yAxis: "right" }).used).toEqual({ left: 0, right: 52 });
    expect(titles({ xTitle: "km", xAxis: "top", yAxis: "right" }).used.left).toBeGreaterThan(16);
    expect(titles({ xTitle: "km", xAxis: "top" }).used.right).toBeGreaterThan(16);
  });
});
