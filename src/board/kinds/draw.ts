import { line } from "d3-shape";
import { FONT, THEME } from "../../theme";

export const font = (size: number, weight = 500) => `${weight} ${size}px ${FONT}`;

const EXTRA_DAY = ["#2f7fb0", "#8a5cc2"];
const EXTRA_NIGHT = ["#6bb8e3", "#b49cf0"];

export function seriesColor(i: number): string {
  const night = document.documentElement.dataset.theme === "night";
  const list = [THEME.brandInk, THEME.accent, THEME.ok, ...(night ? EXTRA_NIGHT : EXTRA_DAY)];
  return list[i % list.length];
}

/** Centered muted text, for empty and failed states. */
export function message(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, w: number, h: number, size = 12) {
  ctx.font = font(size);
  ctx.fillStyle = THEME.faint;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(fit(ctx, text, w - 16), x + w / 2, y + h / 2);
  ctx.textAlign = "left";
}

/** Text cut with an ellipsis to `max` width. */
export function fit(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let lo = 0, hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (ctx.measureText(text.slice(0, mid) + "…").width <= max) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo) + "…";
}

/** A line through values scaled into the box; nulls break it. */
export function sparkline(
  ctx: CanvasRenderingContext2D,
  values: (number | null)[],
  box: { x: number; y: number; w: number; h: number },
  color: string,
  width: number,
) {
  const finite = values.filter((v): v is number => v !== null);
  if (!finite.length) return;
  let lo = Math.min(...finite), hi = Math.max(...finite);
  if (lo === hi) { lo -= 1; hi += 1; }
  const n = values.length;
  const x = (i: number) => box.x + (n === 1 ? box.w : (i / (n - 1)) * box.w);
  const y = (v: number) => box.y + box.h - ((v - lo) / (hi - lo)) * box.h;
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineJoin = "round";
  ctx.beginPath();
  line<number | null>().defined((v) => v !== null).x((_, i) => x(i)).y((v) => y(v!)).context(ctx)(values);
  ctx.stroke();
  const last = values[n - 1];
  if (last !== null) {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x(n - 1), y(last), width * 1.6, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** Readings for palette previews: a slow wave over `n` minutes ending at a fixed time. */
export function sampleRows(n: number, value: (i: number) => number) {
  const end = Date.UTC(2026, 0, 1, 12, 0, 0);
  const rows = Array.from({ length: n }, (_, i) => ({ ts: new Date(end - (n - 1 - i) * 60_000).toISOString(), valor: Math.round(value(i) * 10) / 10 }));
  return { columns: ["ts", "valor"], rows, at: new Date(end).toISOString(), rowCount: n, truncated: false };
}
