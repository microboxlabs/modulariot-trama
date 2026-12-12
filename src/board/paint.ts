import { FONT, THEME } from "../theme";
import type { Route } from "./edges";
import { clampLines, wrapText } from "./text";

export const PAD_X = 14;
export const PAD_TOP = 14;
export const PAD_BOTTOM = 12;
export const FONT_PX = 14;
export const LINE_H = 20;
export const NOTE_FONT = `500 ${FONT_PX}px ${FONT}`;
export const edgeInk = () => `rgba(${THEME.edgeRgb}, 0.34)`;
export const edgeInkHover = () => `rgba(${THEME.edgeRgb}, 0.6)`;

export function noteLines(ctx: CanvasRenderingContext2D, text: string, w: number, h: number) {
  ctx.font = NOTE_FONT;
  const measure = (s: string) => ctx.measureText(s).width;
  const maxW = w - PAD_X * 2;
  const maxLines = Math.floor((h - PAD_TOP - PAD_BOTTOM) / LINE_H);
  const lines = clampLines(wrapText(text, maxW, measure), maxLines, maxW, measure);
  return { lines, widths: lines.map(measure) };
}

export function strokeRoute(ctx: CanvasRenderingContext2D, r: Route) {
  ctx.beginPath();
  ctx.moveTo(r.p0.x, r.p0.y);
  ctx.bezierCurveTo(r.c0.x, r.c0.y, r.c1.x, r.c1.y, r.p1.x, r.p1.y);
  ctx.stroke();
}

export function arrowHead(ctx: CanvasRenderingContext2D, r: Route, size: number) {
  let dx = r.p1.x - r.c1.x;
  let dy = r.p1.y - r.c1.y;
  let l = Math.hypot(dx, dy);
  if (l < 1e-6) {
    dx = r.p1.x - r.p0.x;
    dy = r.p1.y - r.p0.y;
    l = Math.hypot(dx, dy) || 1;
  }
  const ux = dx / l, uy = dy / l;
  ctx.beginPath();
  ctx.moveTo(r.p1.x, r.p1.y);
  ctx.lineTo(r.p1.x - ux * size - uy * size * 0.55, r.p1.y - uy * size + ux * size * 0.55);
  ctx.lineTo(r.p1.x - ux * size + uy * size * 0.55, r.p1.y - uy * size - ux * size * 0.55);
  ctx.closePath();
  ctx.fill();
}
