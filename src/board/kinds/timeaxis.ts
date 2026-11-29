import { scaleTime } from "d3-scale";
import { THEME } from "../../theme";
import { font } from "./draw";
import { bucketLabel } from "./format";

/** Time ticks under a plot from `x` to `x + w`, with an optional note at the right end that the ticks leave room for. */
export function timeAxis(ctx: CanvasRenderingContext2D, domain: readonly [number, number], box: { x: number; w: number; y: number }, note = "") {
  const { x, w, y } = box;
  ctx.textBaseline = "top";
  let stop = x + w;
  if (note) {
    ctx.font = font(10, 500);
    ctx.fillStyle = THEME.faint;
    ctx.textAlign = "right";
    ctx.fillText(note, x + w, y + 0.5);
    stop -= ctx.measureText(note).width + 14;
  }
  const scale = scaleTime().domain([domain[0], domain[1]]).range([x, x + w]);
  const ticks = scale.ticks(Math.max(2, Math.floor(w / 90)));
  const span = ticks.length > 1 ? ticks[1].getTime() - ticks[0].getTime() : 60_000;
  ctx.font = font(10.5);
  ctx.fillStyle = THEME.faint;
  ctx.textAlign = "center";
  for (const tk of ticks) {
    const text = bucketLabel(tk.getTime(), span);
    const half = ctx.measureText(text).width / 2;
    const tx = Math.max(scale(tk), x + half);
    if (tx + half > stop) continue;
    ctx.fillText(text, tx, y);
  }
  ctx.textAlign = "left";
}
