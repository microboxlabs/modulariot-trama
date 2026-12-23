import { line } from "d3-shape";
import { FONT, THEME } from "../../theme";
import { categorical } from "./color";

export const font = (size: number, weight = 500) => `${weight} ${size}px ${FONT}`;

/** Brand ink for a single series; the validated categorical palette when there are several. */
export function seriesColor(i: number, count: number): string {
  return count <= 1 ? THEME.brandInk : categorical(i);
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

/** What a view shows when its spec names a column the rows lack, and where to fix it. */
export function missingMessage(ctx: CanvasRenderingContext2D, column: string, x: number, y: number, w: number, h: number) {
  message(ctx, `La consulta no tiene la columna «${column}»`, x, y - 9, w, h, 12);
  message(ctx, "Elige otra en el menú del nodo › Columnas y etiqueta…", x, y + 9, w, h, 11);
}

/** Draws the message of a view that has a missing column or no marks; false when the view has something to draw. */
export function blank(ctx: CanvasRenderingContext2D, missing: string | null, marks: number, f: { body: { x: number; y: number; w: number; h: number } }): boolean {
  if (missing) missingMessage(ctx, missing, f.body.x, f.body.y, f.body.w, f.body.h);
  else if (!marks) message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
  return !!missing || !marks;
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

export interface TipLine {
  label?: string;
  value: string;
  color?: string;
}

export interface Tip {
  title: string;
  lines: TipLine[];
  /** Small text under the lines, such as the time of the value. */
  foot?: string;
}

const TIP_LINE = 16;

/** The hover card every kind uses: a title, value lines with an optional colour swatch, and a foot. */
export function tooltip(ctx: CanvasRenderingContext2D, tip: Tip, at: { x: number; y: number }, bounds: { x: number; y: number; w: number; h: number }) {
  ctx.save();
  ctx.textBaseline = "top";
  ctx.font = font(11.5, 650);
  let tw = ctx.measureText(tip.title).width;
  ctx.font = font(11, 500);
  for (const l of tip.lines) tw = Math.max(tw, Math.ceil(ctx.measureText(l.label ? l.label + "  " : "").width + ctx.measureText(l.value).width) + 1 + (l.color ? 14 : 0));
  if (tip.foot) tw = Math.max(tw, ctx.measureText(tip.foot).width);
  const w = Math.min(bounds.w - 8, tw + 18);
  const h = 10 + TIP_LINE + tip.lines.length * TIP_LINE + (tip.foot ? TIP_LINE : 0);
  let x = at.x + 12;
  if (x + w > bounds.x + bounds.w - 4) x = at.x - 12 - w;
  x = clampTo(x, bounds.x + 4, bounds.x + bounds.w - w - 4);
  const y = clampTo(at.y - h / 2, bounds.y + 4, bounds.y + bounds.h - h - 4);
  ctx.fillStyle = THEME.inverse;
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, 7);
  ctx.fill();
  ctx.fillStyle = THEME.onInverse;
  ctx.font = font(11.5, 650);
  ctx.fillText(fit(ctx, tip.title, w - 18), x + 9, y + 7);
  ctx.font = font(11, 500);
  tip.lines.forEach((l, i) => {
    const ly = y + 7 + TIP_LINE * (i + 1);
    let lx = x + 9;
    if (l.color) {
      ctx.fillStyle = l.color;
      ctx.beginPath();
      ctx.roundRect(lx, ly + 2.5, 8, 8, 2);
      ctx.fill();
      lx += 14;
    }
    ctx.fillStyle = THEME.onInverse;
    ctx.globalAlpha = 0.72;
    const label = l.label ? l.label + "  " : "";
    ctx.fillText(label, lx, ly);
    ctx.globalAlpha = 1;
    ctx.fillText(fit(ctx, l.value, x + w - 9 - lx - ctx.measureText(label).width), lx + ctx.measureText(label).width, ly);
  });
  if (tip.foot) {
    ctx.globalAlpha = 0.6;
    ctx.fillText(fit(ctx, tip.foot, w - 18), x + 9, y + 7 + TIP_LINE * (tip.lines.length + 1));
  }
  ctx.restore();
}

function clampTo(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

/** The view's title in far view, sized to the node; returns the y below it. */
export function farTitle(ctx: CanvasRenderingContext2D, text: string, f: { w: number; h: number }): number {
  const pad = Math.max(10, f.h * 0.06);
  const size = clampTo(f.h * 0.09, 10, 40);
  ctx.font = font(size, 600);
  ctx.fillStyle = THEME.muted;
  ctx.textBaseline = "top";
  ctx.fillText(fit(ctx, text, f.w - pad * 2 - size), pad, pad);
  return farTitleH(f.h);
}

/** Height farTitle takes in a node `h` tall. */
export function farTitleH(h: number): number {
  return Math.max(10, h * 0.06) + clampTo(h * 0.09, 10, 40) * 1.45;
}

/** A row of swatches and names; returns its height. */
export function legend(ctx: CanvasRenderingContext2D, items: { label: string; color: string }[], x: number, y: number, maxW: number): number {
  ctx.font = font(10.5, 550);
  ctx.textBaseline = "middle";
  const width = (cap: number) => items.reduce((a, it) => a + 26 + ctx.measureText(fit(ctx, it.label, cap)).width, 0);
  const cap = LEGEND_CAPS.find((c) => width(c) <= maxW) ?? LEGEND_CAPS.at(-1)!;
  let lx = x;
  for (const [i, it] of items.entries()) {
    const text = fit(ctx, it.label, cap);
    const w = 14 + ctx.measureText(text).width;
    if (lx + w > x + maxW) {
      ctx.fillStyle = THEME.faint;
      ctx.fillText(`+${items.length - i}`, lx, y + 6.5);
      break;
    }
    ctx.fillStyle = it.color;
    ctx.beginPath();
    ctx.roundRect(lx, y + 2, 8, 8, 2);
    ctx.fill();
    ctx.fillStyle = THEME.muted;
    ctx.fillText(text, lx + 12, y + 6.5);
    lx += w + 12;
  }
  return 16;
}

/** Text on one line, or on two when it does not fit in `w`; what still does not fit ends in «…». */
export function twoLines(ctx: CanvasRenderingContext2D, text: string, w: number): string[] {
  if (ctx.measureText(text).width <= w) return [text];
  const words = text.split(" ");
  if (words.length === 1) return [fit(ctx, text, w)];
  let n = 1;
  while (n < words.length - 1 && ctx.measureText(words.slice(0, n + 1).join(" ")).width <= w) n++;
  return [fit(ctx, words.slice(0, n).join(" "), w), fit(ctx, words.slice(n).join(" "), w)];
}

/** Widest label of a legend item, tried in turn until every item fits. */
const LEGEND_CAPS = [Infinity, 120, 90, 64, 44];

/** Small muted text at the bottom right of the body, for notes such as "40 de 512 filas". */
export function cornerNote(ctx: CanvasRenderingContext2D, text: string, f: { body: { x: number; y: number; w: number; h: number } }) {
  ctx.font = font(10, 500);
  ctx.fillStyle = THEME.faint;
  ctx.textAlign = "right";
  ctx.textBaseline = "alphabetic";
  ctx.fillText(text, f.body.x + f.body.w - 10, f.body.y + f.body.h - 6);
  ctx.textAlign = "left";
}

/** Deterministic noise in [-1, 1], for palette samples that move the same way every time. */
export function noise(n: number): number {
  const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return (x - Math.floor(x)) * 2 - 1;
}

/** A reading of `rows` for palette samples. */
export function sampleReading(rows: Record<string, unknown>[]) {
  return { columns: Object.keys(rows[0] ?? {}), rows, at: new Date(Date.UTC(2026, 0, 1, 12)).toISOString(), rowCount: rows.length, truncated: false };
}

let scratch: CanvasRenderingContext2D | null | undefined;

/** A 2D context for measuring text outside a draw call, or null where there is no canvas. */
export function measureCtx(): CanvasRenderingContext2D | null {
  if (scratch === undefined) scratch = typeof document === "undefined" ? null : document.createElement("canvas").getContext("2d");
  return scratch;
}

/** Text with a card-coloured outline, so it reads over marks. */
export function haloText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, width = 3) {
  ctx.save();
  ctx.lineJoin = "round";
  ctx.lineWidth = width;
  ctx.strokeStyle = THEME.card;
  ctx.strokeText(text, x, y);
  ctx.restore();
  ctx.fillText(text, x, y);
}
