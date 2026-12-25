import { scaleLinear, scaleLog, scaleTime, type ScaleLinear } from "d3-scale";
import { z } from "zod";
import { THEME } from "../../theme";
import { fit, font, measureCtx } from "./draw";
import { bucketLabel, sig, tickText } from "./format";
import { choice } from "./options";
import type { OptionDef } from "./types";

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Side = "left" | "right" | "top" | "bottom";

/** Spec fields of a kind with a horizontal and a vertical axis. */
export const axesShape = {
  xAxis: z.enum(["bottom", "top"]).default("bottom"),
  yAxis: z.enum(["left", "right"]).default("left"),
  xTitle: z.string().trim().max(40).default(""),
  yTitle: z.string().trim().max(40).default(""),
};

export interface AxesSpec {
  xAxis: "bottom" | "top";
  yAxis: "left" | "right";
  xTitle: string;
  yTitle: string;
}

export const AXES: AxesSpec = { xAxis: "bottom", yAxis: "left", xTitle: "", yTitle: "" };

export const axesOptions: OptionDef[] = [
  choice("xAxis", "Posición del eje horizontal", [["bottom", "Abajo"], ["top", "Arriba"]]),
  choice("yAxis", "Posición del eje vertical", [["left", "A la izquierda"], ["right", "A la derecha"]]),
  { id: "xTitle", label: "Título del eje horizontal", type: "text", max: 40 },
  { id: "yTitle", label: "Título del eje vertical", type: "text", max: 40 },
];

/** Spec fields of a kind whose axes of numbers take a declared scale and limits. */
export const scalesShape = {
  xScale: z.enum(["linear", "log"]).default("linear"),
  yScale: z.enum(["linear", "log"]).default("linear"),
  xMin: z.number().nullable().default(null),
  xMax: z.number().nullable().default(null),
  yMin: z.number().nullable().default(null),
  yMax: z.number().nullable().default(null),
};

export interface ScalesSpec {
  xScale: "linear" | "log";
  yScale: "linear" | "log";
  xMin: number | null;
  xMax: number | null;
  yMin: number | null;
  yMax: number | null;
}

export const SCALES: ScalesSpec = { xScale: "linear", yScale: "linear", xMin: null, xMax: null, yMin: null, yMax: null };

const KINDS: [string, string][] = [["linear", "Lineal"], ["log", "Logarítmica"]];
const limit = (id: string, label: string): OptionDef => ({ id, label, type: "number", min: -1e12, max: 1e12 });

export const scalesOptions: OptionDef[] = [
  choice("xScale", "Escala del eje horizontal", KINDS),
  limit("xMin", "Mínimo del eje horizontal"),
  limit("xMax", "Máximo del eje horizontal"),
  choice("yScale", "Escala del eje vertical", KINDS),
  limit("yMin", "Mínimo del eje vertical"),
  limit("yMax", "Máximo del eje vertical"),
];

/** The scale options a kind offers when it does not take all of them. */
export const scaleOptions = (...ids: string[]) => scalesOptions.filter((o) => ids.includes(o.id));

/** What a spec declares for one axis of numbers. */
export interface Declared {
  scale: "linear" | "log";
  min: number | null;
  max: number | null;
}

export const declaredX = (s: Pick<ScalesSpec, "xScale" | "xMin" | "xMax">): Declared => ({ scale: s.xScale, min: s.xMin, max: s.xMax });
export const declaredY = (s: Pick<ScalesSpec, "yScale" | "yMin" | "yMax">): Declared => ({ scale: s.yScale, min: s.yMin, max: s.yMax });
export const LINEAR: Declared = { scale: "linear", min: null, max: null };

/**
 * The range of an axis of numbers in its own units: values on a linear axis, powers of ten on a log one.
 * `own` is the range the kind would use on a linear axis; `values` are what it draws, with a zero when
 * it draws from zero, which a log axis puts at the power of ten under the smallest value.
 */
export function numberDomain(d: Declared, own: [number, number], values: readonly number[]): [number, number] {
  const ends = (lo: number, hi: number, min: number | null, max: number | null): [number, number] => {
    // A maximum alone under everything drawn keeps its place; the low end goes under it.
    if (min === null && max !== null && max <= lo) return [max - (hi - lo || 1), max];
    const from = min ?? lo;
    const to = max ?? hi;
    return to > from ? [from, to] : [from, Math.max(hi, from + 1)];
  };
  if (d.scale === "linear") return ends(own[0], own[1], d.min, d.max);
  const unit = (v: number | null) => (v !== null && v > 0 ? Math.log10(v) : null);
  const logs = values.filter((v) => v > 0).map(Math.log10);
  if (!logs.length) return ends(0, 1, unit(d.min), unit(d.max));
  const [least, most] = [Math.min(...logs), Math.max(...logs)];
  const pad = (most - least || 1) * 0.06;
  const lo = values.some((v) => v <= 0) ? Math.ceil(least) - 1 : least - pad;
  return ends(lo, most + pad, unit(d.min), unit(d.max));
}

/** Where a value goes on an axis of numbers; `units` is the same scale over the axis's own units, for the ticks. */
export interface NumberScale {
  (v: number): number;
  units: ScaleLinear<number, number>;
  log: boolean;
}

export function numberScale(scale: Declared["scale"], lo: number, hi: number, range: [number, number]): NumberScale {
  const units = scaleLinear().domain([lo, hi]).range(range);
  const log = scale === "log";
  const unit = (v: number) => (v > 0 ? Math.log10(v) : lo);
  return Object.assign((v: number) => units(log ? unit(v) : v), { units, log });
}

const TICKS = 18;
const TITLE = 14;

/** Height a kind leaves above the plot for the titles that go there; 0 without one. A tick label at the top of a vertical axis reaches 5 above the plot. */
export function titleRoom(a: AxesSpec): number {
  if (a.xAxis === "top") return a.xTitle || a.yTitle ? TITLE + 2 : 0;
  return a.yTitle ? TITLE + 8 : 0;
}

/** The plot inside `area`, with room for the tick labels on the side of each axis; `yRoom` is the width of the vertical axis's labels. */
export function plotBox(area: Box, a: AxesSpec, yRoom: number): Box {
  const top = a.xAxis === "top" ? TICKS : 0;
  const under = a.xTitle ? TITLE : 0;
  const bottom = a.xAxis === "top" ? 10 : 24 + under;
  const left = a.yAxis === "left" ? yRoom : 16;
  const right = a.yAxis === "right" ? yRoom : 16;
  return { x: area.x + left, y: area.y + top, w: Math.max(10, area.w - left - right), h: Math.max(10, area.h - top - bottom) };
}

/** Room beside a vertical value axis from `lo` to `hi` for its widest tick label, at least `least`. */
export function valueRoom(lo: number, hi: number, least: number): number {
  const ticks = scaleLinear().domain([lo, hi]).ticks(4);
  const ctx = measureCtx();
  if (ctx) ctx.font = font(10.5);
  const width = (text: string) => (ctx ? ctx.measureText(text).width : text.length * 6.2);
  const widest = ticks.reduce((a, t) => Math.max(a, width(tickText(t, ticks))), 0);
  return Math.max(least, Math.ceil(widest) + 12);
}

/** Where a tick label goes for a position `at` along the axis on `side` of `box`; sets the text alignment. */
export function tickAt(ctx: CanvasRenderingContext2D, box: Box, side: Side, at: number, gap = 6): [number, number] {
  if (side === "top" || side === "bottom") {
    ctx.textAlign = "center";
    ctx.textBaseline = side === "top" ? "bottom" : "top";
    return [at, side === "top" ? box.y - gap : box.y + box.h + gap];
  }
  ctx.textAlign = side === "left" ? "right" : "left";
  ctx.textBaseline = "middle";
  return [side === "left" ? box.x - gap : box.x + box.w + gap, at];
}

export interface LinearAxis {
  scale: ScaleLinear<number, number>;
  side: Side;
  box: Box;
  /** One screen pixel in the units of the drawing. */
  px: number;
  ticks?: number[];
  text?: (v: number, ticks: readonly number[]) => string;
  /** A line across the plot at each tick. Default true. */
  grid?: boolean;
  /** Draw the line at zero darker. */
  zero?: boolean;
}

function gridLine(ctx: CanvasRenderingContext2D, box: Box, across: boolean, at: number, alpha: number) {
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},${alpha})`;
  ctx.beginPath();
  if (across) {
    ctx.moveTo(at, box.y);
    ctx.lineTo(at, box.y + box.h);
  } else {
    ctx.moveTo(box.x, at);
    ctx.lineTo(box.x + box.w, at);
  }
  ctx.stroke();
}

/** Ticks of a number scale on one side of the plot, with their grid lines. */
export function linearAxis(ctx: CanvasRenderingContext2D, o: LinearAxis) {
  const { box, side, scale } = o;
  const across = side === "top" || side === "bottom";
  const ticks = o.ticks ?? scale.ticks(across ? Math.max(2, Math.floor(box.w / 80)) : 4);
  ctx.font = font(10.5);
  ctx.lineWidth = o.px;
  for (const v of ticks) {
    const at = Math.round(scale(v) / o.px) * o.px;
    if (o.grid !== false) gridLine(ctx, box, across, at, o.zero && v === 0 ? 0.3 : 0.06);
    ctx.fillStyle = THEME.faint;
    ctx.fillText((o.text ?? tickText)(v, ticks), ...tickAt(ctx, box, side, at));
  }
  ctx.textAlign = "left";
}

/** Ticks of a scale over log10 of the values on one side of the plot, named by the values; `text` gets the values. */
export function logAxis(ctx: CanvasRenderingContext2D, o: Omit<LinearAxis, "ticks" | "zero">) {
  const [lo, hi] = o.scale.domain();
  const across = o.side === "top" || o.side === "bottom";
  const count = across ? Math.max(2, Math.floor(o.box.w / 80)) : 4;
  const log = scaleLog().domain([10 ** lo, 10 ** hi]);
  const named = log.tickFormat(count);
  const values = log.ticks(count);
  const text = (v: number) => (o.text ? o.text(v, values) : sig(v));
  const names = new Map(values.map((v) => [Math.log10(v), named(v) === "" ? "" : text(v)]));
  linearAxis(ctx, { ...o, ticks: [...names.keys()], text: (v) => names.get(v) ?? "" });
}

/** The ticks of an axis of numbers of either scale. */
export function numberAxis(ctx: CanvasRenderingContext2D, scale: NumberScale, o: Omit<LinearAxis, "scale">) {
  if (scale.log) logAxis(ctx, { side: o.side, box: o.box, px: o.px, grid: o.grid, text: o.text, scale: scale.units });
  else linearAxis(ctx, { ...o, scale: scale.units });
}

/** Ticks of a scale over epoch ms on one side of the plot: a number scale with time ticks and their labels. */
export function timeAxis(ctx: CanvasRenderingContext2D, o: Omit<LinearAxis, "ticks" | "text">) {
  const [lo, hi] = o.scale.domain();
  const ticks = scaleTime().domain([lo, hi]).ticks(Math.max(2, Math.floor(o.box.w / 90))).map((d) => d.getTime());
  const span = ticks.length > 1 ? ticks[1] - ticks[0] : 60_000;
  linearAxis(ctx, { ...o, ticks, text: (v) => bucketLabel(v, span) });
}

/** Width of the band the names of a vertical category axis go in, inside a body `width` wide. */
export function namesRoom(labels: readonly string[], width: number): number {
  const chars = labels.reduce((a, l) => Math.max(a, l.length), 0);
  return Math.min(width * 0.32, chars * 7 + 12) + 12;
}

const SLANT_MAX = 110;

/** Height the names of a horizontal category axis `width` long take written slanted; 0 when they fit side by side or are too many to read. */
export function slantRoom(labels: readonly string[], width: number): number {
  const step = width / Math.max(1, labels.length);
  const widest = labels.reduce((a, l) => Math.max(a, l.length), 0) * 5.8;
  if (widest + 10 <= step || step < 13) return 0;
  return Math.min(SLANT_MAX, widest) * Math.SQRT1_2 + 6;
}

/** `box` with room for the slanted names of a horizontal category axis on `side`. */
export function slantBox(box: Box, side: "top" | "bottom", labels: readonly string[]): Box {
  const room = slantRoom(labels, box.w);
  return { ...box, y: box.y + (side === "top" ? room : 0), h: Math.max(10, box.h - room) };
}

function slanted(ctx: CanvasRenderingContext2D, o: BandAxis) {
  const top = o.side === "top";
  ctx.textAlign = top ? "left" : "right";
  ctx.textBaseline = "middle";
  o.labels.forEach((label, i) => {
    ctx.save();
    ctx.translate(o.at(i), top ? o.box.y - 6 : o.box.y + o.box.h + 6);
    ctx.rotate(-Math.PI / 4);
    // A slanted name runs toward the side of the plot: it gets the length that stays on the card.
    const free = (top ? o.box.x + o.box.w + 12 - o.at(i) : o.at(i) - o.box.x + 40) * Math.SQRT2;
    ctx.fillText(fit(ctx, label, Math.min(SLANT_MAX, free)), 0, 0);
    ctx.restore();
  });
  ctx.textAlign = "left";
}

export interface BandAxis {
  labels: readonly string[];
  /** Centre of category `i` along the axis. */
  at: (i: number) => number;
  /** The names are dates in order: when they do not fit, every n-th is written instead of slanting them all. */
  dates?: boolean;
  /** Length of one category along the axis. */
  step: number;
  side: Side;
  box: Box;
  /** Width for the names on a vertical axis. */
  room: number;
}

/** Category names on one side of the plot. On a horizontal axis, names that do not fit side by side are slanted; when too many for that, every n-th and the last. */
export function bandAxis(ctx: CanvasRenderingContext2D, o: BandAxis) {
  const across = o.side === "top" || o.side === "bottom";
  ctx.font = font(10.5);
  ctx.fillStyle = THEME.faint;
  if (across && !o.dates && slantRoom(o.labels, o.box.w) > 0) return slanted(ctx, o);
  const widest = across ? o.labels.reduce((a, l) => Math.max(a, ctx.measureText(l).width), 0) : 12;
  const every = Math.max(1, Math.ceil((widest + (across ? 10 : 0)) / o.step));
  o.labels.forEach((label, i) => {
    if ((o.labels.length - 1 - i) % every) return;
    ctx.fillText(across ? label : fit(ctx, label, o.room - 10), ...tickAt(ctx, o.box, o.side, o.at(i), across ? 6 : 8));
  });
  ctx.textAlign = "left";
}

export interface Titles extends Pick<AxesSpec, "xAxis" | "yAxis"> {
  /** Text of each title; empty for none. An axis of numbers gets an arrow in its direction. */
  x: string;
  y: string;
  xNumbers?: boolean;
  yNumbers?: boolean;
}

/** Width the titles take at each end of the line above the plot; a legend or a note goes between them. */
export interface TitleRoom {
  left: number;
  right: number;
}

/**
 * The names of the axes: the vertical one on the line above the plot, at the side of its axis; the horizontal one at the
 * end of its axis, under the ticks or on the line above.
 */
export function axisTitles(ctx: CanvasRenderingContext2D, box: Box, body: { x: number; w: number }, t: Titles): TitleRoom {
  const line = box.y - (t.xAxis === "top" ? TICKS + 3 : 8);
  ctx.font = font(10, 600);
  ctx.fillStyle = THEME.faint;
  const y = yTitle(ctx, body, t, line);
  const x = xTitle(ctx, box, body, t, line);
  ctx.textAlign = "left";
  return { left: Math.max(y.left, x.left), right: Math.max(y.right, x.right) };
}

const NONE: TitleRoom = { left: 0, right: 0 };

function yTitle(ctx: CanvasRenderingContext2D, body: { x: number; w: number }, t: Titles, line: number): TitleRoom {
  if (!t.y) return NONE;
  const text = fit(ctx, t.yNumbers ? `↑ ${t.y}` : t.y, body.w * 0.45);
  const left = t.yAxis === "left";
  ctx.textBaseline = "bottom";
  ctx.textAlign = left ? "left" : "right";
  ctx.fillText(text, left ? body.x + 12 : body.x + body.w - 12, line);
  const room = ctx.measureText(text).width + 16;
  return left ? { left: room, right: 0 } : { left: 0, right: room };
}

function xTitle(ctx: CanvasRenderingContext2D, box: Box, body: { x: number; w: number }, t: Titles, line: number): TitleRoom {
  if (!t.x) return NONE;
  const text = fit(ctx, t.xNumbers ? `${t.x} →` : t.x, body.w * 0.45);
  if (t.xAxis === "bottom") {
    ctx.textAlign = "right";
    ctx.textBaseline = "top";
    ctx.fillText(text, box.x + box.w, box.y + box.h + 21);
    return NONE;
  }
  const start = t.yAxis === "right";
  ctx.textBaseline = "bottom";
  ctx.textAlign = start ? "left" : "right";
  ctx.fillText(text, start ? body.x + 12 : box.x + box.w, line);
  const width = ctx.measureText(text).width;
  return start ? { left: width + 16, right: 0 } : { left: 0, right: body.x + body.w - (box.x + box.w) + width + 4 };
}
