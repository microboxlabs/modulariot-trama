import { bin, extent, greatest, max, mean, min, pairs, quantileSorted, rollup, sum } from "d3-array";
import { contourDensity } from "d3-contour";
import { hexbin } from "d3-hexbin";
import { scaleLinear } from "d3-scale";
import { cellText, isDateOnly, toNumber, toTime, type Reading, type Row } from "../../live/data";
import { KeyColors, OTHERS } from "./color";
import { Motion } from "./plot.motion";
import { bucketLabel, dateOnly, dateTime, num, periodLabel, periodOf, sig, withGaps } from "./format";
import { FLOW_MAX_S, Glide } from "./marks";
import { MARK_LABEL, type MarkOf, type MarkSpec, type PlotSpec } from "./plot.schema";
import { decimalsIn, keyText } from "./rows";
import { fold } from "./stream";

export type AxisType = "band" | "time" | "linear" | "log";

export interface PlotAxis {
  type: AxisType;
  /** Domain: category indexes from 0 for a band axis, epoch ms for time, values for numbers. */
  glide: Glide;
  /** Names of the categories of a band axis, in order. */
  labels: string[];
  /** The categories of a band axis are dates. */
  dates: boolean;
  /** A mark measures from zero on this axis, so it draws the zero line. */
  zero: boolean;
}

export interface TipData {
  title: string;
  lines: { label: string; value: string }[];
}

/** What a mark draws, in axis units; `color` is a series or mark name, null for the single colour. */
export type Shape =
  | { kind: "rect"; horizontal: boolean; a0: number; a1: number; v0: number; v1: number; color: string | null; tip: TipData; label?: { text: string; at: "end" | "middle" }; free?: boolean; fill?: number; accent?: boolean }
  | { kind: "dot"; x: number; y: number; size: number; color: string | null; tip: TipData }
  | { kind: "tick"; x: number; y: number; color: string | null; tip: TipData }
  | { kind: "path"; points: [number, number][]; tips: TipData[]; color: string | null }
  /** `tips` has null at a position the series has no row for. */
  | { kind: "area"; points: [x: number, y0: number, y1: number][]; tips: (TipData | null)[]; color: string | null }
  /** `dot`: size of a dot at the same position, which the text is drawn above; null without one. */
  /** `on` is the cell under the text, for text written inside a cell. */
  | { kind: "text"; x: number; y: number; text: string; dot: number | null; on?: { fill: number; tone: "down" | "up" | null } }
  /**
   * Quartiles of the rows of a category: the box from `q1` to `q3`, the whiskers out to `lo` and `hi`.
   * With `tone` it is a candle: the box goes from the open to the close and takes the colour of its direction.
   */
  | { kind: "box"; horizontal: boolean; a0: number; a1: number; lo: number; q1: number; mid: number; q3: number; hi: number; color: string | null; tone?: "up" | "down"; tip: TipData }
  | { kind: "arrow"; x: number; y: number; x2: number; y2: number; color: string | null; tip: TipData }
  /**
   * A filled outline in axis units: a cell of a grid or a level of a density. `id` says which one it is between readings,
   * `fill` is its opacity, `line` draws its edge in its colour.
   */
  | { kind: "poly"; id: string; rings: [number, number][][]; fill: number; line: boolean; color: string | null; tip: TipData | null; cell?: Cell; zero?: boolean }
  | { kind: "rule"; x: number | null; y: number | null; label: string };

/** A poly that is a rectangle of a grid: `tone` is the side of zero its value is on when the colours diverge. */
export interface Cell {
  tone: "up" | "down" | null;
}

/** What the opacity of the cells means: the values at its ends; `diverging` when it grows away from zero in two colours, `reversed` when the colours of the two sides swap. */
export interface Ramp {
  label: string;
  lo: number;
  hi: number;
  diverging: boolean;
  reversed: boolean;
  decimals: number;
}

export interface PlotModel {
  x: PlotAxis;
  y: PlotAxis;
  /** The shapes of each mark of the spec, in its order. */
  layers: Shape[][];
  motion: Motion;
  /** Seconds when the latest reading came. */
  readAt: number;
  colors: KeyColors;
  /** Names the legend lists; empty when one colour says it all. */
  legend: string[];
  maxSize: number;
  notes: string[];
  /** One phrase per mark, for the summary. */
  phrases: string[];
  ramp: Ramp | null;
  /** Why the marks cannot share the axes; nothing is drawn. */
  problem: string | null;
  missing: string | null;
  /** With a facet column: one plot per value, on shared axes. This model then holds the legend and no shapes. */
  panels: Panel[];
}

export interface Panel {
  name: string;
  model: PlotModel;
}

export const MAX_PANELS = 12;

const MAX_CATS = 60;
const MAX_CELLS = 400;
const MAX_POINTS = 2000;
const MAX_TEXTS = 500;
/** Share of a category's slot its bars take, and the gap before them. */
const BAND = 0.78;
const GAP = (1 - BAND) / 2;

const axis = (): PlotAxis => ({ type: "linear", glide: new Glide(0, 1), labels: [], dates: false, zero: false });

export function emptyPlot(over: Partial<PlotModel> = {}): PlotModel {
  return { x: axis(), y: axis(), layers: [], motion: new Motion(), readAt: -Infinity, colors: new KeyColors(), legend: [], maxSize: 0, notes: [], phrases: [], ramp: null, problem: null, missing: null, panels: [], ...over };
}

type ColType = "number" | "time" | "text";

function typeOf(rows: readonly Row[], column: string): ColType {
  let number = true;
  let time = true;
  for (const row of rows) {
    const v = row[column];
    if (cellText(v).trim() === "") continue;
    if (toNumber(v) === null) number = false;
    if (toTime(v) === null) time = false;
    if (!number && !time) return "text";
  }
  if (number) return "number";
  return time ? "time" : "text";
}

/** The column a mark reads on an axis, and whether the mark needs categories there. */
interface Use {
  column: string;
  band: boolean;
  /** Most categories the mark draws on a band axis; the default when absent. */
  cap?: number;
}

function usesOf(m: MarkSpec): { x: Use[]; y: Use[] } {
  const use = (column: string, band = false): Use => ({ column, band });
  switch (m.type) {
    case "cell":
      return { x: [{ column: m.x, band: true, cap: MAX_CELLS }], y: [{ column: m.y, band: true, cap: MAX_CELLS }] };
    case "rule":
      return { x: [], y: [] };
    case "bins":
      return { x: [use(m.x)], y: [] };
    case "bar": {
      const flat = m.orientation === "horizontal";
      const start = m.base === null ? [] : [use(m.base)];
      return { x: [use(m.x, !flat), ...(flat ? start : [])], y: [use(m.y, flat), ...(flat ? [] : start)] };
    }
    case "box": {
      const flat = m.orientation === "horizontal";
      return { x: [use(m.x, !flat)], y: [use(m.y, flat)] };
    }
    case "arrow":
      return { x: [use(m.x), use(m.x2)], y: [use(m.y), use(m.y2)] };
    case "rect":
      return { x: [use(m.x), use(m.x2)], y: [use(m.y), ...(m.y2 === null ? [] : [use(m.y2)])] };
    case "candle":
      return { x: [use(m.x)], y: [m.open, m.close, m.high, m.low].map((c) => use(c)) };
    default:
      return { x: [use(m.x)], y: [use(m.y)] };
  }
}

function axisType(rows: readonly Row[], uses: Use[]): AxisType | null {
  if (uses.some((u) => u.band)) return "band";
  const types = new Set(uses.map((u) => typeOf(rows, u.column)));
  if (types.has("text")) return "band";
  if (types.has("time")) return types.has("number") ? null : "time";
  return "linear";
}

const declared = (type: AxisType | null, scale: "linear" | "log"): AxisType | null => (type === "linear" && scale === "log" ? "log" : type);

/** Key of a cell on a band axis: the epoch ms of a date, so dates sort and get short names; else its text. */
const bandKey = (v: unknown) => {
  const t = toTime(v);
  return t === null ? keyText(v) : `@${t}`;
};

interface Scale {
  type: AxisType;
  /** Most categories a band axis shows. */
  cap: number;
  /** Position of a cell on the axis; null when it has none. */
  pos: (v: unknown) => number | null;
  /** Text of a cell for tooltips. */
  text: (v: unknown) => string;
  labels: string[];
  /** The categories are dates. */
  dates?: boolean;
  /** Categories before the cap. */
  count: number;
}

const natural = new Intl.Collator("es", { numeric: true }).compare;
const ms = (k: string) => Number(k.slice(1));

/** Date keys in time order, with the periods between them that have no row. */
function datesInOrder(keys: string[], utc: boolean, cap: number): string[] {
  const times = keys.map(ms);
  const whole = periodOf(times);
  return (whole ? withGaps(times, whole, utc, cap) : times.toSorted((a, b) => a - b)).map((t) => `@${t}`);
}

type BandOrder = Map<string, number> | "name" | null;

function namesInOrder(keys: string[], order: BandOrder): string[] {
  if (order === "name") return keys.toSorted(natural);
  if (!order) return keys;
  return keys.map((k, i) => ({ k, i })).sort((a, b) => (order.get(b.k) ?? 0) - (order.get(a.k) ?? 0) || a.i - b.i).map((x) => x.k);
}

function bandScale(rows: readonly Row[], columns: string[], order: BandOrder, cap: number): Scale {
  const keys = new Set<string>();
  for (const row of rows) for (const c of columns) if (cellText(row[c]).trim() !== "") keys.add(bandKey(row[c]));
  const found = [...keys];
  const temporal = found.length > 0 && found.every((k) => k.startsWith("@"));
  const utc = temporal && found.every((k) => ms(k) % 86_400_000 === 0);
  const all = temporal ? datesInOrder(found, utc, cap) : namesInOrder(found, order);
  const kept = temporal ? all.slice(-cap) : all.slice(0, cap);
  const times = temporal ? kept.map(ms) : [];
  const unit = periodOf(times);
  const step = times.length > 1 ? (times.at(-1)! - times[0]) / (times.length - 1) : 60_000;
  const name = (k: string) => {
    if (!temporal) return k;
    return unit ? periodLabel(ms(k), unit, utc) : bucketLabel(ms(k), step);
  };
  const index = new Map(kept.map((k, i) => [k, i]));
  const at = (v: unknown) => index.get(bandKey(v));
  return {
    type: "band",
    cap,
    pos: (v) => {
      const i = at(v);
      return i === undefined ? null : i + 0.5;
    },
    text: (v) => {
      const i = at(v);
      return i === undefined ? keyText(v) : name(kept[i]);
    },
    labels: kept.map(name),
    dates: temporal,
    count: all.length,
  };
}

const positive = (v: unknown) => {
  const n = toNumber(v);
  return n !== null && n > 0 ? n : null;
};

function scaleOf(type: AxisType, rows: readonly Row[], uses: Use[], order: BandOrder): Scale {
  const columns = uses.map((u) => u.column);
  if (type === "band") return bandScale(rows, columns, order, Math.max(MAX_CATS, ...uses.map((u) => u.cap ?? 0)));
  if (type === "time") return { type, cap: 0, pos: toTime, text: (v) => (isDateOnly(v) ? dateOnly : dateTime)(new Date(toTime(v) ?? 0)), labels: [], count: 0 };
  const decimals = columns.reduce((a, c) => Math.max(a, decimalsIn(rows, c)), 0);
  const pos = type === "log" ? positive : toNumber;
  return { type, cap: 0, pos, text: (v) => num(toNumber(v) ?? 0, decimals), labels: [], count: 0 };
}

/** Totals of the first bar mark per category of its band axis, to order the categories by. */
function totalsOf(rows: readonly Row[], marks: readonly MarkSpec[], side: "x" | "y"): Map<string, number> | null {
  const cells = marks.find((m): m is MarkOf<"cell"> => m.type === "cell");
  const bar = marks.find((m): m is MarkOf<"bar"> => m.type === "bar" && (m.orientation === "horizontal") === (side === "y"));
  // Cells order their rows by value; their columns stay as they come.
  if (!bar && (!cells || side === "x")) return null;
  const ofBar = (b: MarkOf<"bar">) => (side === "x" ? [b.x, b.y] : [b.y, b.x]);
  const [cat, value] = bar ? ofBar(bar) : [cells!.y, cells!.value];
  const out = new Map<string, number>();
  for (const row of rows) {
    const k = bandKey(row[cat]);
    out.set(k, (out.get(k) ?? 0) + (toNumber(row[value]) ?? 0));
  }
  return out;
}

interface Ctx {
  rows: readonly Row[];
  /** The rows of every panel; the same as `rows` without a facet. */
  all: readonly Row[];
  /** The column of the panels; null without a facet. */
  facet: string | null;
  x: Scale;
  y: Scale;
  /** Name for the colour of a mark without a series column; null when the plot has one such mark. */
  solo: (m: MarkSpec) => string | null;
  notes: string[];
}

/** The series name of each row of a mark, with the small ones folded into "Otros", biggest first. */
function seriesOf(c: Ctx, m: Exclude<MarkSpec, { type: "rule" | "text" | "candle" | "hex" | "cell" }>, weight: (row: Row) => number, order: "value" | "data" = "value") {
  if (!m.series) {
    const name = c.solo(m);
    return { keys: [name], nameOf: () => name };
  }
  const column = m.series;
  const folded = fold(new Map(c.rows.map((row, i) => [i, new Map([[keyText(row[column]), Math.abs(weight(row))]])])));
  const seen = [...new Set(c.rows.map((row) => keyText(row[column])))];
  const at = (k: string) => (k === OTHERS && !seen.includes(k) ? seen.length : seen.indexOf(k));
  const kept = new Set(order === "data" ? folded.kept.toSorted((a, b) => at(a) - at(b)) : folded.kept);
  return { keys: [...kept] as (string | null)[], nameOf: (row: Row): string | null => (kept.has(keyText(row[column])) ? keyText(row[column]) : OTHERS) };
}

const lineOf = (label: string | null, fallback: string, value: string) => ({ label: label ?? fallback, value });

const MAX_PARTS = 60;

/** Every series name in the order of the rows; past MAX_PARTS they are "Otros". */
function namedParts(c: Ctx, column: string) {
  const all = [...new Set(c.rows.map((row) => keyText(row[column])))];
  const kept = new Set(all.slice(0, MAX_PARTS));
  const keys: (string | null)[] = all.length > MAX_PARTS && !kept.has(OTHERS) ? [...kept, OTHERS] : [...kept];
  return { keys, nameOf: (row: Row): string | null => (kept.has(keyText(row[column])) ? keyText(row[column]) : OTHERS) };
}

/** The value of each series in each category of a bar mark, and where each bar starts when the mark has a `base`. */
function barSums(c: Ctx, m: MarkOf<"bar">, nameOf: (row: Row) => string | null) {
  const [catCol, valueCol, base] = m.orientation === "horizontal" ? [m.y, m.x, c.y] : [m.x, m.y, c.x];
  const sums = new Map<number, Map<string | null, number>>();
  const starts = new Map<string, number>();
  const names = new Map<number, string>();
  for (const row of c.rows) {
    const at = base.pos(row[catCol]);
    const v = toNumber(row[valueCol]);
    const start = m.base === null ? 0 : toNumber(row[m.base]);
    if (at === null || v === null || start === null) continue;
    const i = Math.floor(at);
    const byKey = sums.get(i) ?? new Map<string | null, number>();
    sums.set(i, byKey);
    names.set(i, base.text(row[catCol]));
    // A bar with a start is one row: the last one read.
    byKey.set(nameOf(row), m.base === null ? (byKey.get(nameOf(row)) ?? 0) + v : v);
    starts.set(`${i}|${nameOf(row)}`, start);
  }
  return { sums, starts, names };
}

/** Where each negative part starts so the first series is the far end: a scale from worst to best reads across zero. */
function negativeStarts(keys: (string | null)[], byKey: Map<string | null, number>): Map<string | null, number> {
  const out = new Map<string | null, number>();
  let at = 0;
  for (const k of keys.toReversed()) {
    const v = byKey.get(k) ?? 0;
    if (v >= 0) continue;
    out.set(k, at);
    at += v;
  }
  return out;
}

/** The ends along the band of bar `j` of `side` set side by side in category `i`, `width` of its room wide. */
function bandSpan(i: number, j: number, side: number, width: number): [number, number] {
  const b0 = i + GAP + (side === 1 ? 0 : (j / side) * BAND);
  const b1 = side === 1 ? i + GAP + BAND : b0 + (BAND / side) * 0.92;
  const [mid, half] = [(b0 + b1) / 2, ((b1 - b0) / 2) * width];
  return [mid - half, mid + half];
}

function barLayer(c: Ctx, m: MarkOf<"bar">): { shapes: Shape[]; phrase: string } {
  const flat = m.orientation === "horizontal";
  const [catCol, valueCol] = flat ? [m.y, m.x] : [m.x, m.y];
  const decimals = decimalsIn(c.rows, valueCol);
  // Parts named by their text need no colour each, so none is folded into "Otros".
  const named = m.label === "series" && m.series !== null;
  const { keys, nameOf } = named ? namedParts(c, m.series!) : seriesOf(c, m, (row) => toNumber(row[valueCol]) ?? 0, m.order);
  const stack = m.stack && m.base === null;
  const { sums, starts, names } = barSums(c, m, nameOf);
  const text = (k: string | null, v: number) => (m.label === "series" ? (k ?? "") : num(v, decimals));
  const label = (k: string | null, v: number) => (m.label === "none" ? {} : { label: { text: text(k, v), at: stack && keys.length > 1 ? ("middle" as const) : ("end" as const) } });
  const shapes: Shape[] = [];
  let biggest: { name: string; total: number } | null = null;
  for (const [i, byKey] of sums) {
    let pos = 0;
    let neg = 0;
    const below = m.order === "data" ? negativeStarts(keys, byKey) : new Map<string | null, number>();
    const side = stack || m.base !== null ? 1 : keys.length;
    keys.forEach((k, j) => {
      const v = byKey.get(k);
      if (v === undefined) return;
      const under = v >= 0 ? pos : (below.get(k) ?? neg);
      if (v >= 0) pos += v;
      else neg += v;
      const [a0, a1] = bandSpan(i, j, side, m.width);
      const tip = { title: names.get(i)!, lines: [lineOf(k, valueCol, num(v, decimals))] };
      if (m.base === null) {
        const from = stack ? under : 0;
        shapes.push({ kind: "rect", horizontal: flat, a0, a1, v0: from, v1: from + v, color: named ? null : k, tip, ...label(k, v) });
        return;
      }
      const start = starts.get(`${i}|${k}`) ?? 0;
      tip.lines[0].value = `${num(start, decimals)} – ${num(v, decimals)}`;
      shapes.push({ kind: "rect", horizontal: flat, a0, a1, v0: start, v1: v, color: named ? null : k, tip, ...label(k, v), free: true });
    });
    const total = pos + neg;
    if (!biggest || total > biggest.total) biggest = { name: names.get(i)!, total };
  }
  const series = m.series ? `, ${keys.length} series` : "";
  const top = m.series && !stack ? tallestBar(shapes, decimals) : biggest && `, mayor ${biggest.name} ${num(biggest.total, decimals)}`;
  return { shapes, phrase: `barras de ${valueCol} por ${catCol} (${sums.size} categorías${series}${top ?? ""})` };
}

/** ", mayor <category> (<series>) <value>" for the tallest of bars set side by side. */
function tallestBar(shapes: Shape[], decimals: number): string | null {
  const bar = greatest(shapes, (sh) => (sh.kind === "rect" ? sh.v1 : -Infinity));
  return bar?.kind === "rect" ? `, mayor ${bar.tip.title} (${bar.color}) ${num(bar.v1, decimals)}` : null;
}

function binsLayer(c: Ctx, m: MarkOf<"bins">): { shapes: Shape[]; phrase: string } {
  const { keys, nameOf } = seriesOf(c, m, () => 1);
  const items: { v: number; key: string | null }[] = [];
  for (const row of c.rows) {
    const v = toNumber(row[m.x]);
    if (v !== null) items.push({ v, key: nameOf(row) });
  }
  const binner = bin<{ v: number; key: string | null }, number>().value((d) => d.v);
  if (m.count !== "auto") binner.thresholds(Number(m.count));
  const ranges = binner(items).filter((b) => b.x0 !== undefined && b.x1 !== undefined && b.x1 > b.x0);
  const decimals = Math.max(1, decimalsIn(c.rows, m.x));
  const running = new Map<string | null, number>();
  const last = ranges.at(-1);
  const holds = (b: (typeof ranges)[number], v: number) => v >= b.x0! && (v < b.x1! || (b === last && v === b.x1));
  const shapes = ranges.flatMap((b): Shape[] => {
    const look = { ...(m.stack ? {} : { fill: 0.5 }), ...(m.highlight !== null && holds(b, m.highlight) ? { accent: true } : {}) };
    const title = m.cumulative ? `hasta ${num(b.x1!, decimals)}` : `${num(b.x0!, decimals)} a ${num(b.x1!, decimals)}`;
    let from = 0;
    return keys.flatMap((k): Shape[] => {
      const n = (m.cumulative ? (running.get(k) ?? 0) : 0) + b.filter((d) => d.key === k).length;
      running.set(k, n);
      const v0 = from;
      from += m.stack ? n : 0;
      return n ? [{ kind: "rect", horizontal: false, a0: b.x0!, a1: b.x1!, v0, v1: v0 + n, color: k, tip: { title, lines: [lineOf(k, "Filas", num(n))] }, ...look }] : [];
    });
  });
  return { shapes, phrase: `tramos de ${m.x} (${num(items.length)} filas en ${ranges.length} tramos)` };
}

interface Point {
  x: number;
  y: number;
  key: string | null;
  tip: TipData;
  row: Row;
}

function pointsOf(c: Ctx, m: MarkOf<"dot" | "line" | "area" | "tick">): Point[] {
  const { nameOf } = seriesOf(c, m, () => 1);
  const out: Point[] = [];
  for (const row of c.rows) {
    const x = c.x.pos(row[m.x]);
    const y = c.y.pos(row[m.y]);
    if (x === null || y === null) continue;
    const key = nameOf(row);
    const lines = [lineOf(null, m.y, c.y.text(row[m.y]))];
    if (m.series) lines.push({ label: m.series, value: key ?? "" });
    out.push({ x, y, key, tip: { title: c.x.text(row[m.x]), lines }, row });
  }
  return out;
}

function capped<T>(c: Ctx, items: T[], max: number, what: string): T[] {
  if (items.length > max) c.notes.push(`${num(max)} de ${num(items.length)} ${what}`);
  return items.slice(0, max);
}

function dotLayer(c: Ctx, m: MarkOf<"dot" | "tick">): { shapes: Shape[]; phrase: string } {
  const points = capped(c, pointsOf(c, m), MAX_POINTS, m.type === "dot" ? "puntos" : "marcas");
  const size = m.type === "dot" ? m.size : null;
  const shapes = points.map((p): Shape => {
    if (m.type === "tick") return { kind: "tick", x: p.x, y: p.y, color: p.key, tip: p.tip };
    const v = size ? (toNumber(p.row[size]) ?? 0) : 0;
    const tip = size && size !== m.y && size !== m.x ? { ...p.tip, lines: [...p.tip.lines, { label: size, value: num(v, decimalsIn(c.rows, size)) }] } : p.tip;
    return { kind: "dot", x: p.x, y: p.y, size: v, color: p.key, tip };
  });
  const [value, along] = c.y.type === "band" ? [m.x, m.y] : [m.y, m.x];
  return { shapes, phrase: `${num(points.length)} ${m.type === "dot" ? "puntos" : "marcas"} de ${value} según ${along}` };
}

function byKey(points: Point[]): Map<string | null, Point[]> {
  const out = new Map<string | null, Point[]>();
  for (const p of points) out.set(p.key, [...(out.get(p.key) ?? []), p]);
  for (const list of out.values()) list.sort((a, b) => a.x - b.x);
  return out;
}

function lineLayer(c: Ctx, m: MarkOf<"line">): { shapes: Shape[]; phrase: string } {
  const points = pointsOf(c, m);
  const groups = byKey(points);
  const shapes = [...groups].map(([key, list]): Shape => ({ kind: "path", points: list.map((p) => [p.x, p.y]), tips: list.map((p) => p.tip), color: key }));
  const series = m.series ? `, ${groups.size} series` : "";
  return { shapes, phrase: `línea de ${m.y} según ${m.x} (${num(points.length)} puntos${series})` };
}

/** The value of a series at `x`: its own there, the line between its neighbours, or its first or last one outside its range. */
function valueAt(list: readonly Point[], x: number): number {
  let lo = 0;
  let hi = list.length - 1;
  if (!list.length) return 0;
  if (x <= list[0].x) return list[0].y;
  if (x >= list[hi].x) return list[hi].y;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (list[mid].x <= x) lo = mid;
    else hi = mid;
  }
  const [p, q] = [list[lo], list[hi]];
  if (q.x === p.x || x === p.x) return p.y;
  return p.y + ((q.y - p.y) * (x - p.x)) / (q.x - p.x);
}

/** One point per position: rows of a series at the same position add up. */
function summed(list: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const p of list) {
    const last = out.at(-1);
    if (last?.x === p.x) last.y += p.y;
    else out.push({ ...p });
  }
  return out;
}

function areaLayer(c: Ctx, m: MarkOf<"area">): { shapes: Shape[]; phrase: string } {
  const points = pointsOf(c, m);
  const groups = [...byKey(points)].map(([key, list]) => ({ key, list: summed(list) }));
  // Stacked series share every position, so each one sits on the ones before it even where it has no row.
  const shared = [...new Set(groups.flatMap((g) => g.list.map((p) => p.x)))].sort((a, b) => a - b);
  const base = new Map<number, number>();
  const shapes = groups.map(({ key, list }): Shape => {
    if (!m.stack) return { kind: "area", points: list.map((p) => [p.x, 0, p.y]), tips: list.map((p) => p.tip), color: key };
    const own = new Map(list.map((p) => [p.x, p.tip]));
    const stacked = shared.map((x): [number, number, number] => {
      const from = base.get(x) ?? 0;
      const to = from + valueAt(list, x);
      base.set(x, to);
      return [x, from, to];
    });
    return { kind: "area", points: stacked, tips: shared.map((x) => own.get(x) ?? null), color: key };
  });
  const series = m.series ? `, ${groups.length} series` : "";
  return { shapes, phrase: `área de ${m.y} según ${m.x} (${num(points.length)} puntos${series})` };
}

/** The text of a cell; a number in the app's format with at most two decimals. */
function written(v: unknown): string {
  const text = cellText(v).trim();
  const n = text === "" ? null : toNumber(v);
  if (n === null) return text;
  return num(n, Math.min(2, (String(n).split(".")[1] ?? "").length));
}

function textLayer(c: Ctx, m: MarkOf<"text">): { shapes: Shape[]; phrase: string } {
  const all: Shape[] = [];
  for (const row of c.rows) {
    const x = c.x.pos(row[m.x]);
    const y = c.y.pos(row[m.y]);
    const text = written(row[m.text]);
    if (x !== null && y !== null && text) all.push({ kind: "text", x, y, text, dot: null });
  }
  const shapes = capped(c, all, MAX_TEXTS, "textos");
  return { shapes, phrase: `${num(shapes.length)} textos de ${m.text}` };
}

/** Quartiles of the rows of each category and series; a row further than 1.5 boxes from its box is a dot of its own. */
function boxLayer(c: Ctx, m: MarkOf<"box">): { shapes: Shape[]; phrase: string } {
  const flat = m.orientation === "horizontal";
  const [catCol, valueCol, base, across] = flat ? [m.y, m.x, c.y, c.x] : [m.x, m.y, c.x, c.y];
  const decimals = decimalsIn(c.rows, valueCol) + 1;
  const { keys, nameOf } = seriesOf(c, m, () => 1);
  const groups = new Map<string, { i: number; key: string | null; name: string; values: number[] }>();
  for (const row of c.rows) {
    const at = base.pos(row[catCol]);
    const v = toNumber(row[valueCol]);
    if (at === null || v === null || (across.type === "log" && v <= 0)) continue;
    const key = nameOf(row);
    const id = `${Math.floor(at)}|${key}`;
    const g = groups.get(id) ?? { i: Math.floor(at), key, name: base.text(row[catCol]), values: [] };
    groups.set(id, g);
    g.values.push(v);
  }
  const boxes: Shape[] = [];
  const far: Shape[] = [];
  for (const g of groups.values()) {
    const values = g.values.toSorted((a, b) => a - b);
    const [q1, mid, q3] = [0.25, 0.5, 0.75].map((q) => quantileSorted(values, q)!);
    const reach = (q3 - q1) * 1.5;
    const inside = values.filter((v) => v >= q1 - reach && v <= q3 + reach);
    const a0 = g.i + GAP + (keys.indexOf(g.key) / keys.length) * BAND;
    const a1 = a0 + (BAND / keys.length) * 0.92;
    const text = (v: number) => num(v, decimals);
    const title = g.name;
    const lines = [lineOf(g.key, valueCol, `mediana ${text(mid)}`), { label: "Mitad central", value: `${text(q1)} a ${text(q3)}` }, { label: "Filas", value: num(values.length) }];
    boxes.push({ kind: "box", horizontal: flat, a0, a1, lo: inside[0], q1, mid, q3, hi: inside.at(-1)!, color: g.key, tip: { title, lines } });
    for (const v of values.filter((x) => x < q1 - reach || x > q3 + reach)) {
      const [x, y] = flat ? [v, (a0 + a1) / 2] : [(a0 + a1) / 2, v];
      far.push({ kind: "dot", x, y, size: 0, color: g.key, tip: { title, lines: [lineOf(g.key, valueCol, text(v))] } });
    }
  }
  const series = m.series ? `, ${keys.length} series` : "";
  const cats = new Set([...groups.values()].map((g) => g.i)).size;
  return { shapes: [...boxes, ...capped(c, far, MAX_POINTS, "puntos")], phrase: `cajas de ${valueCol} por ${catCol} (${cats} categorías${series})` };
}

/** Share of the gap between two periods a candle is wide. */
const CANDLE = 0.64;

const DAY = 86_400_000;

function candleLayer(c: Ctx, m: MarkOf<"candle">): { shapes: Shape[]; phrase: string } {
  const read = (row: Row) => [c.x.pos(row[m.x]), ...[m.open, m.close, m.high, m.low].map((col) => toNumber(row[col]))];
  const log = c.y.type === "log";
  const rows = c.rows.flatMap((row) => {
    const values = read(row);
    return values.includes(null) || (log && values.slice(1).some((v) => v! <= 0)) ? [] : [{ row, values: values as number[] }];
  });
  const places = [...new Set(c.all.flatMap((row) => c.x.pos(row[m.x]) ?? []))].sort((a, b) => a - b);
  const period = min(pairs(places), ([a, b]) => b - a) ?? (c.x.type === "time" ? DAY : 1);
  const half = (period * CANDLE) / 2;
  const shapes = rows.map(({ row, values: [x, open, close, high, low] }): Shape => {
    const lines = ([["Apertura", m.open], ["Cierre", m.close], ["Máximo", m.high], ["Mínimo", m.low]] as const).map(([label, col]) => ({ label, value: c.y.text(row[col]) }));
    const tone = close >= open ? "up" : "down";
    return { kind: "box", horizontal: false, a0: x - half, a1: x + half, lo: low, q1: Math.min(open, close), mid: close, q3: Math.max(open, close), hi: high, color: null, tone, tip: { title: c.x.text(row[m.x]), lines } };
  });
  const ups = shapes.filter((sh) => sh.kind === "box" && sh.tone === "up").length;
  return { shapes, phrase: `velas de ${m.close} según ${m.x} (${num(shapes.length)} períodos, ${num(ups)} cierran al alza)` };
}

const GRID = { w: 320, h: 200, pad: 24 };

interface GridPoint {
  gx: number;
  gy: number;
  row: Row;
}

/**
 * The rows of a mark on a grid of 320 by 200 that covers both columns in every panel, and the way back to axis
 * units. A log axis is laid out by powers of ten, so the cells keep their form on it.
 */
function gridOf(c: Ctx, m: { x: string; y: string }) {
  const side = (scale: Scale, column: string, size: number) => {
    const unit = (row: Row) => {
      const v = scale.pos(row[column]);
      if (scale.type !== "log" || v === null) return v;
      return v > 0 ? Math.log10(v) : null;
    };
    const [lo = 0, hi = 0] = extent(c.all, (row) => unit(row) ?? undefined);
    const k = (hi - lo || 1) / (size - GRID.pad * 2);
    return { to: (row: Row) => { const v = unit(row); return v === null ? null : GRID.pad + (v - lo) / k; }, back: (g: number) => { const v = lo + (g - GRID.pad) * k; return scale.type === "log" ? 10 ** v : v; } };
  };
  const [x, y] = [side(c.x, m.x, GRID.w), side(c.y, m.y, GRID.h)];
  const points = c.rows.flatMap((row): GridPoint[] => {
    const [gx, gy] = [x.to(row), y.to(row)];
    return gx === null || gy === null ? [] : [{ gx, gy, row }];
  });
  return { points, back: ([gx, gy]: number[]): [number, number] => [x.back(gx), y.back(gy)] };
}

/** The values of `column` in `rows` as one text, or as the lowest and the highest. */
function rangeText(scale: Scale, column: string, rows: readonly Row[]): string {
  const [lo, hi] = [min, max].map((pick) => {
    const at = pick(rows, (row) => scale.pos(row[column]) ?? undefined);
    return scale.text(rows.find((row) => scale.pos(row[column]) === at)?.[column]);
  });
  return lo === hi ? lo : `${lo} – ${hi}`;
}

const HEX = Array.from({ length: 6 }, (_, i) => [Math.sin((i * Math.PI) / 3), -Math.cos((i * Math.PI) / 3)]);

/** How many rows fall in each cell of a grid of hexagons; a fuller cell is more opaque. */
function hexLayer(c: Ctx, m: MarkOf<"hex">): { shapes: Shape[]; phrase: string } {
  const g = gridOf(c, m);
  const columns = m.count === "auto" ? Math.max(8, Math.min(30, Math.round(Math.sqrt(c.all.length) / 1.5))) : Number(m.count);
  const radius = GRID.w / (columns * Math.sqrt(3));
  const cells = m.shape === "rect" ? squares(g.points, GRID.w / columns) : hexbin<GridPoint>().x((p) => p.gx).y((p) => p.gy).radius(radius)(g.points).map((cell) => ({ points: [...cell], ring: HEX.map(([dx, dy]) => [cell.x + dx * radius, cell.y + dy * radius]) }));
  const most = max(cells, (cell) => cell.points.length) ?? 1;
  const shapes = cells.map((cell): Shape => {
    const rows = cell.points.map((p) => p.row);
    const n = rows.length;
    const lines = [{ label: m.x, value: rangeText(c.x, m.x, rows) }, { label: m.y, value: rangeText(c.y, m.y, rows) }];
    const [gx, gy] = cell.ring[0];
    return { kind: "poly", id: `${gx.toFixed(2)}|${gy.toFixed(2)}`, rings: [cell.ring.map(g.back)], fill: 0.14 + 0.8 * (n / most), line: false, color: null, tip: { title: `${num(n)} ${n === 1 ? "fila" : "filas"}`, lines }, ...(m.shape === "rect" ? { cell: { tone: null } } : {}) };
  });
  const form = m.shape === "rect" ? "cuadros" : "hexágonos";
  return { shapes, phrase: `${num(g.points.length)} filas de ${m.y} según ${m.x} en ${num(cells.length)} ${form}; el más lleno tiene ${num(most)}` };
}

/** The points of a grid in squares `side` wide, each with its corners. */
function squares(points: GridPoint[], side: number): { points: GridPoint[]; ring: number[][] }[] {
  const groups = rollup(points, (list) => list, (p) => `${Math.floor(p.gx / side)}|${Math.floor(p.gy / side)}`);
  return [...groups.values()].map((list) => {
    const [i, j] = [Math.floor(list[0].gx / side), Math.floor(list[0].gy / side)];
    return { points: list, ring: [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]].map(([a, b]) => [a * side, b * side]) };
  });
}

const LEVELS = 6;

/** Where the rows concentrate: nested outlines of equal density, one set per series. */
function densityLayer(c: Ctx, m: MarkOf<"density">): { shapes: Shape[]; phrase: string } {
  const { nameOf } = seriesOf(c, m, () => 1);
  const g = gridOf(c, m);
  const groups = new Map<string | null, GridPoint[]>();
  for (const p of g.points) groups.set(nameOf(p.row), [...(groups.get(nameOf(p.row)) ?? []), p]);
  const estimate = contourDensity<GridPoint>().x((p) => p.gx).y((p) => p.gy).size([GRID.w, GRID.h]).bandwidth(14).thresholds(LEVELS);
  const shapes = [...groups].flatMap(([key, points]) =>
    (points.length < 3 ? [] : estimate(points)).flatMap((level, i): Shape[] => {
      const rings = level.coordinates.flat().map((ring) => ring.map(g.back));
      return rings.length ? [{ kind: "poly", id: `${key}|${i}`, rings, fill: 0.09, line: true, color: key, tip: null }] : [];
    }),
  );
  return { shapes, phrase: `densidad de ${num(g.points.length)} filas de ${m.y} según ${m.x}` };
}

/** How values become colour: more opaque the further from the low end, or from zero in two colours when they have both signs. */
function tones(values: number[], palette: "auto" | "sequential" | "diverging" | "diverging_reversed") {
  const [lo = 0, hi = 1] = extent(values);
  const reversed = palette === "diverging_reversed";
  const diverging = palette === "diverging" || reversed || (palette === "auto" && lo < 0 && hi > 0);
  const far = Math.max(Math.abs(lo), Math.abs(hi)) || 1;
  const share = (v: number) => (diverging ? Math.abs(v) / far : (v - lo) / (hi - lo || 1));
  const side = (v: number) => (v < 0 !== reversed ? ("down" as const) : ("up" as const));
  return {
    lo,
    hi,
    look: (v: number) => ({ fill: 0.06 + 0.88 * Math.max(0, Math.min(1, share(v))), cell: { tone: diverging ? side(v) : null } }),
    ends: { lo: diverging ? -far : lo, hi: diverging ? far : hi, diverging, reversed },
  };
}

/** One rectangle per row, between two values on each axis: bars of any width, spans, the parts of a whole in two measures. */
function rectLayer(c: Ctx, m: MarkOf<"rect">): { shapes: Shape[]; phrase: string; ramp: Ramp | null } {
  const { nameOf } = seriesOf(c, m, () => 1);
  const number = (rows: readonly Row[]) => (m.value === null ? [] : rows.flatMap((row) => toNumber(row[m.value!]) ?? []));
  const { look, ends } = tones(number(c.all), m.palette);
  const decimals = m.value === null ? 0 : decimalsIn(c.rows, m.value);
  const shapes = c.rows.flatMap((row, i): Shape[] => {
    const [x0, x1, y1] = [c.x.pos(row[m.x]), c.x.pos(row[m.x2]), c.y.pos(row[m.y])];
    const y0 = m.y2 === null ? 0 : c.y.pos(row[m.y2]);
    const v = m.value === null ? null : toNumber(row[m.value]);
    if (x0 === null || x1 === null || y0 === null || y1 === null || (m.value !== null && v === null)) return [];
    const key = nameOf(row);
    const lines = [lineOf(null, m.y, m.y2 === null ? c.y.text(row[m.y]) : `${c.y.text(row[m.y2])} – ${c.y.text(row[m.y])}`)];
    if (v !== null) lines.push({ label: m.value!, value: num(v, decimals) });
    if (m.series) lines.push({ label: m.series, value: key ?? "" });
    const tip = { title: `${c.x.text(row[m.x])} – ${c.x.text(row[m.x2])}`, lines };
    const paint = v === null ? { fill: 0.82, cell: { tone: null } } : look(v);
    return [{ kind: "poly", id: `${i}|${x0}|${x1}`, rings: [[[x0, y0], [x1, y0], [x1, y1], [x0, y1]]], line: false, color: v === null ? key : null, tip, ...paint, ...(m.y2 === null ? { zero: true } : {}) }];
  });
  const ramp = m.value !== null && shapes.length ? { label: m.value, ...ends, decimals } : null;
  return { shapes, phrase: `${num(shapes.length)} rectángulos de ${m.y} entre ${m.x} y ${m.x2}`, ramp };
}

const REDUCE: Record<MarkOf<"cell">["reduce"], (values: number[]) => number | undefined> = { sum, mean, max, min, count: (values) => values.length };

/** One rectangle per pair of categories, more opaque the further its value is from the low end, or from zero when the colours diverge. */
function cellLayer(c: Ctx, m: MarkOf<"cell">): { shapes: Shape[]; phrase: string; ramp: Ramp | null } {
  const reduce = (rows: readonly Row[]) => {
    const values = rows.flatMap((row) => toNumber(row[m.value]) ?? []);
    // Blank when no row has a number: the sum of nothing is 0.
    return values.length || m.reduce === "count" ? (REDUCE[m.reduce](values) ?? null) : null;
  };
  const placed = (rows: readonly Row[]) => rows.filter((row) => c.x.pos(row[m.x]) !== null && c.y.pos(row[m.y]) !== null);
  const at = (row: Row) => `${c.x.pos(row[m.x])}|${c.y.pos(row[m.y])}`;
  const group = (rows: readonly Row[], key: (row: Row) => string) => [...rollup(placed(rows), (g) => ({ v: reduce(g), row: g[0] }), key)];
  const cells = group(c.rows, at).flatMap(([id, { v, row }]) => (v === null ? [] : [{ id, v, row }]));
  // Panels share the ends of the colours: those of the cells of every panel.
  const inPanel = (row: Row) => `${keyText(row[c.facet!])}|${at(row)}`;
  const values = c.facet === null ? cells.map((d) => d.v) : group(c.all, inPanel).flatMap(([, { v }]) => (v === null ? [] : [v]));
  const { lo, hi, look, ends } = tones(values, m.palette);
  const extra = m.reduce === "mean" ? 1 : 0;
  const decimals = m.reduce === "count" ? 0 : decimalsIn(c.rows, m.value) + extra;
  const shapes = cells.map(({ id, v, row }): Shape => {
    const [i, j] = [Math.floor(c.x.pos(row[m.x])!), Math.floor(c.y.pos(row[m.y])!)];
    const tip = { title: `${c.x.text(row[m.x])} · ${c.y.text(row[m.y])}`, lines: [{ label: m.value, value: num(v, decimals) }] };
    return { kind: "poly", id, rings: [[[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1]]], line: false, color: null, tip, ...look(v) };
  });
  const texts = m.label ? capped(c, cells, MAX_TEXTS, "textos").map(({ v, row }): Shape => ({ kind: "text", x: c.x.pos(row[m.x])!, y: c.y.pos(row[m.y])!, text: num(v, decimals), dot: null, on: { fill: look(v).fill, tone: look(v).cell.tone } })) : [];
  const ramp = cells.length ? { label: m.value, ...ends, decimals } : null;
  return { shapes: [...shapes, ...texts], phrase: `${num(cells.length)} celdas de ${m.value} por ${m.x} y ${m.y}, de ${num(lo, decimals)} a ${num(hi, decimals)}`, ramp };
}

function arrowLayer(c: Ctx, m: MarkOf<"arrow">): { shapes: Shape[]; phrase: string } {
  const { nameOf } = seriesOf(c, m, () => 1);
  const all: Shape[] = [];
  for (const row of c.rows) {
    const [x, y, x2, y2] = [c.x.pos(row[m.x]), c.y.pos(row[m.y]), c.x.pos(row[m.x2]), c.y.pos(row[m.y2])];
    if (x === null || y === null || x2 === null || y2 === null) continue;
    const key = nameOf(row);
    const lines = [
      { label: "Desde", value: `${c.x.text(row[m.x])}, ${c.y.text(row[m.y])}` },
      { label: "Hasta", value: `${c.x.text(row[m.x2])}, ${c.y.text(row[m.y2])}` },
    ];
    all.push({ kind: "arrow", x, y, x2, y2, color: key, tip: { title: key ?? `${m.y} → ${m.y2}`, lines } });
  }
  const shapes = capped(c, all, MAX_POINTS, "flechas");
  return { shapes, phrase: `${num(shapes.length)} flechas de (${m.x}, ${m.y}) a (${m.x2}, ${m.y2})` };
}

/** Gives each text the size of the biggest dot at its position; the end of an arrow counts as a dot of no size. */
function aboveDots(layers: Shape[][]) {
  const dots = new Map<string, number>();
  const put = (x: number, y: number, size: number) => dots.set(`${x}|${y}`, Math.max(size, dots.get(`${x}|${y}`) ?? -Infinity));
  for (const sh of layers.flat()) {
    if (sh.kind === "dot") put(sh.x, sh.y, sh.size);
    if (sh.kind === "arrow") put(sh.x2, sh.y2, 0);
  }
  for (const sh of layers.flat()) if (sh.kind === "text") sh.dot = dots.get(`${sh.x}|${sh.y}`) ?? null;
}

function layerOf(c: Ctx, m: MarkSpec): { shapes: Shape[]; phrase: string; ramp?: Ramp | null } {
  switch (m.type) {
    case "bar":
      return barLayer(c, m);
    case "bins":
      return binsLayer(c, m);
    case "dot":
    case "tick":
      return dotLayer(c, m);
    case "line":
      return lineLayer(c, m);
    case "area":
      return areaLayer(c, m);
    case "text":
      return textLayer(c, m);
    case "box":
      return boxLayer(c, m);
    case "arrow":
      return arrowLayer(c, m);
    case "candle":
      return candleLayer(c, m);
    case "hex":
      return hexLayer(c, m);
    case "density":
      return densityLayer(c, m);
    case "cell":
      return cellLayer(c, m);
    case "rect":
      return rectLayer(c, m);
    case "rule": {
      const name = m.label ? ` («${m.label}»)` : "";
      return { shapes: [{ kind: "rule", x: m.x, y: m.y, label: m.label }], phrase: `regla en ${m.x === null ? "y" : "x"} = ${sig((m.x ?? m.y)!)}${name}` };
    }
  }
}

/** Values a shape reaches on each axis; `zero` when it measures from zero there, `tight` when the axis ends at its edges. */
interface Reach {
  values: number[];
  zero: boolean;
  tight: boolean;
}

function reachRect(s: Extract<Shape, { kind: "rect" }>, x: Reach, y: Reach) {
  const [along, across] = s.horizontal ? [y, x] : [x, y];
  along.values.push(s.a0, s.a1);
  along.tight = true;
  across.values.push(s.v0, s.v1);
  if (!s.free) across.zero = true;
}

function reachPoly(s: Extract<Shape, { kind: "poly" }>, x: Reach, y: Reach) {
  for (const [px, py] of s.rings.flat()) {
    x.values.push(px);
    y.values.push(py);
  }
  x.tight = true;
  if (s.zero) y.zero = true;
  else y.tight = true;
}

function reachShape(s: Shape, x: Reach, y: Reach) {
  switch (s.kind) {
    case "rect":
      return reachRect(s, x, y);
    case "path":
      for (const p of s.points) {
        x.values.push(p[0]);
        y.values.push(p[1]);
      }
      return;
    case "area":
      for (const p of s.points) {
        x.values.push(p[0]);
        y.values.push(p[1], p[2]);
      }
      x.tight = true;
      y.zero = true;
      return;
    case "rule":
      if (s.x !== null) x.values.push(s.x);
      if (s.y !== null) y.values.push(s.y);
      return;
    case "box": {
      const [along, across] = s.horizontal ? [y, x] : [x, y];
      along.values.push(s.a0, s.a1);
      along.tight = true;
      across.values.push(s.lo, s.hi);
      return;
    }
    case "arrow":
      x.values.push(s.x, s.x2);
      y.values.push(s.y, s.y2);
      return;
    case "poly":
      return reachPoly(s, x, y);
    default:
      x.values.push(s.x);
      y.values.push(s.y);
  }
}

function reachOf(layers: Shape[][]): { x: Reach; y: Reach } {
  const x: Reach = { values: [], zero: false, tight: false };
  const y: Reach = { values: [], zero: false, tight: false };
  for (const s of layers.flat()) reachShape(s, x, y);
  return { x, y };
}

/** Limits the spec declares for an axis, in the values of its column. */
interface Limits {
  min: number | null;
  max: number | null;
}

/** The power of ten under the smallest positive value on `side` of every plot in `plots`. */
function floorOf(plots: Shape[][][], side: "x" | "y"): number {
  const least = min(plots.flatMap((layers) => reachOf(layers)[side].values.filter((v) => v > 0)));
  return least === undefined ? 0 : Math.ceil(Math.log10(least)) - 1;
}

/** Moves the coordinates of `side` to log10; what is zero or less goes to `floor`. */
function toLog(layers: Shape[][], side: "x" | "y", floor: number) {
  const log = (v: number) => (v > 0 ? Math.log10(v) : floor);
  for (const sh of layers.flat()) logShape(sh, side, log);
}

/** The number fields of a shape that are positions on axis `side`; the points of paths and areas are apart. */
function fieldsOf(sh: Shape, side: "x" | "y"): readonly string[] {
  switch (sh.kind) {
    case "rect":
      return sh.horizontal === (side === "x") ? ["v0", "v1"] : ["a0", "a1"];
    case "box":
      return sh.horizontal === (side === "x") ? ["lo", "q1", "mid", "q3", "hi"] : ["a0", "a1"];
    case "arrow":
      return side === "x" ? ["x", "x2"] : ["y", "y2"];
    case "path":
    case "area":
    case "poly":
      return [];
    default:
      return [side];
  }
}

/** The points of a line or an area, or the vertices of an outline, on a log axis. */
function logPoints(points: number[][], side: "x" | "y", all: boolean, log: (v: number) => number) {
  for (const p of points) {
    if (side === "x") p[0] = log(p[0]);
    else p.splice(1, all ? p.length - 1 : 1, ...p.slice(1, all ? undefined : 2).map(log));
  }
}

function logShape(sh: Shape, side: "x" | "y", log: (v: number) => number) {
  if (sh.kind === "path" || sh.kind === "area") return logPoints(sh.points as number[][], side, true, log);
  if (sh.kind === "poly") return logPoints(sh.rings.flat(), side, false, log);
  const values = sh as unknown as Record<string, number | null>;
  for (const k of fieldsOf(sh, side)) {
    const v = values[k];
    if (v !== null) values[k] = log(v);
  }
}

/** The range of an axis of numbers with the declared limits in place of its own ends; a maximum under the minimum is left out. */
function limited(type: AxisType, [lo, hi]: [number, number], l: Limits): [number, number] {
  if (type !== "linear" && type !== "log") return [lo, hi];
  const unit = (v: number | null) => (v === null || type === "linear" ? v : positive(v) && Math.log10(v));
  const from = unit(l.min) ?? lo;
  const to = unit(l.max) ?? hi;
  return to > from ? [from, to] : [from, Math.max(hi, from + 1)];
}

function logDomain(lo: number, hi: number, zero: boolean): [number, number] {
  const pad = (hi - lo || 1) * 0.06;
  return [zero ? lo : lo - pad, hi + pad];
}

function domainOf(scale: Scale, reach: Reach): [number, number] {
  if (scale.type === "band") return [0, Math.max(1, scale.labels.length)];
  const [lo, hi] = extent(reach.values);
  if (lo === undefined) return [0, 1];
  if (scale.type === "time") return hi > lo ? [lo, hi] : [lo - 60_000, hi + 60_000];
  if (scale.type === "log") return logDomain(lo, hi, reach.zero);
  if (reach.zero) {
    const span = Math.max(hi, 0) - Math.min(lo, 0) || 1;
    return [lo < 0 ? lo - span * 0.08 : 0, hi > 0 ? hi + span * 0.08 : 0];
  }
  if (reach.tight && hi > lo) return [lo, hi];
  const pad = (hi - lo || Math.abs(hi) || 1) * 0.06;
  const [a, b] = scaleLinear().domain([lo - pad, hi + pad]).nice().domain();
  return [a, b];
}

/** The column a mark's colour is named after when it has no series column: the one with its values, on x when y holds categories. */
const valueColumn = (m: MarkSpec, yBand: boolean): string => {
  if (m.type === "rule" || m.type === "text") return MARK_LABEL[m.type];
  if (m.type === "bins") return m.x;
  if (m.type === "candle") return m.close;
  if (m.type === "cell") return m.value;
  return yBand ? m.x : m.y;
};

const NAMED = new Set(["x", "y", "x2", "y2", "series", "size", "text", "open", "close", "high", "low", "value", "base"]);

/** Every column a mark reads; null where it takes none. */
function columnsOf(m: Exclude<MarkSpec, { type: "rule" }>): (string | null)[] {
  const { type: _, ...fields } = m;
  return Object.entries(fields).flatMap(([k, v]) => (NAMED.has(k) && (typeof v === "string" || v === null) ? [v] : []));
}

const coloured = (m: MarkSpec) => !["rule", "text", "candle", "hex", "cell"].includes(m.type);

function colourNames(layers: Shape[][]): string[] {
  const names = new Set<string>();
  for (const sh of layers.flat()) if ("color" in sh && sh.color !== null) names.add(sh.color);
  return [...names];
}

type Curve = Extract<Shape, { kind: "path" | "area" }>;
const isCurve = (sh: Shape | undefined): sh is Curve => sh?.kind === "path" || sh?.kind === "area";

/**
 * While a time axis scrolls to a newer range it still shows the start of the older one: each line and area
 * keeps the points of the last reading that come before its own first one, back to one past the axis start `lo`.
 */
function keepTails(layers: Shape[][], before: Shape[][], lo: number) {
  layers.forEach((layer, i) => {
    for (const sh of layer) {
      const old = before[i]?.find((o) => o.kind === sh.kind && "color" in o && "color" in sh && o.color === sh.color);
      if (isCurve(sh) && isCurve(old)) keepTail(sh, old, lo);
    }
  });
}

function keepTail(sh: Curve, old: Curve, lo: number) {
  const pairs = (c: Curve) => (c.points as number[][]).map((p, n) => [p, c.tips[n]] as const);
  const own = pairs(sh);
  const first = min(own, ([p]) => p[0]);
  if (first === undefined) return;
  const older = pairs(old).filter(([p]) => p[0] < first).sort((a, b) => b[0][0] - a[0][0]);
  const past = older.findIndex(([p]) => p[0] < lo);
  const tail = past < 0 ? older : older.slice(0, past + 1);
  if (!tail.length) return;
  const all = [...tail, ...own].sort((a, b) => a[0][0] - b[0][0]);
  Object.assign(sh, { points: all.map(([p]) => p), tips: all.map(([, tip]) => tip) });
}

function move(m: PlotModel, kept: boolean, x: Scale, y: Scale, t: number) {
  const scales = [[m.x, x], [m.y, y]] as const;
  const same = kept && scales.every(([a, s]) => a.type === s.type);
  if (!same) m.motion = new Motion();
  const bands = scales.some(([, s]) => s.type === "band");
  const lines = scales.every(([a, s]) => s.type !== "band" || a.labels.join("\n") === s.labels.join("\n"));
  m.motion.set(m.layers, same ? t : -Infinity, { leaving: !bands, lines });
}

/** Points an axis at the range of a new reading, `since` seconds after the last one; null when it must not move. */
function aim(a: PlotAxis, scale: Scale, reach: Reach, kept: boolean, since: number | null, limits: Limits) {
  const snap = !kept || a.type !== scale.type || scale.type === "band" || since === null;
  a.type = scale.type;
  a.labels = scale.labels;
  a.dates = scale.dates ?? false;
  a.zero = reach.zero && scale.type === "linear";
  const [lo, hi] = limited(scale.type, domainOf(scale, reach), limits);
  const advanced = scale.type === "time" && lo > a.glide.tlo && hi > a.glide.thi;
  a.glide.to(lo, hi, snap, advanced ? Math.min(since ?? 0, FLOW_MAX_S) : 0);
}

function capNotes(x: Scale, y: Scale): string[] {
  const sides = [["horizontal", x], ["vertical", y]] as const;
  return sides.filter(([, scale]) => scale.count > scale.cap).map(([side, scale]) => `${scale.cap} de ${num(scale.count)} categorías en el eje ${side}`);
}

/** Converts the shapes of every plot in `plots` on their log axes, with one floor for all. */
function logAxes(plots: Shape[][][], x: Scale, y: Scale) {
  for (const [side, scale] of [["x", x], ["y", y]] as const) {
    if (scale.type !== "log") continue;
    const floor = floorOf(plots, side);
    for (const layers of plots) toLog(layers, side, floor);
  }
}

const scrolls = (m: PlotModel, x: Scale, y: Scale, t: number) => x.type === "time" && m.x.type === "time" && y.type !== "band" && Number.isFinite(t);

interface Shaped {
  m: PlotModel;
  x: Scale;
  y: Scale;
  kept: boolean;
  before: Shape[][];
}

interface Built extends Shaped {
  reach: { x: Reach; y: Reach };
}

/** The shapes of `rows` on scales taken from `all`, before any log axis; a model with `missing` or `problem` when they cannot be drawn. */
function shape(prev: PlotModel | null, rows: readonly Row[], all: Reading, s: PlotSpec): Shaped | PlotModel {
  const columns = [s.facet, ...s.marks.flatMap((m) => (m.type === "rule" ? [] : columnsOf(m)))];
  const missing = columns.find((c): c is string => !!c && !all.columns.includes(c)) ?? null;
  if (missing) return emptyPlot({ missing });
  const uses = s.marks.map(usesOf);
  const xUses = uses.flatMap((u) => u.x);
  const yUses = uses.flatMap((u) => u.y);
  const xType = declared(axisType(all.rows, xUses), s.xScale);
  const yType = declared(axisType(all.rows, yUses), s.yScale);
  if (!xType || !yType) return emptyPlot({ problem: `Las marcas mezclan fechas y números en el eje ${xType ? "vertical" : "horizontal"}.` });
  const order = (side: "x" | "y") => {
    if (s.sort === "value") return totalsOf(all.rows, s.marks, side);
    return s.sort === "name" ? "name" : null;
  };
  const x = scaleOf(xType, all.rows, xUses, order("x"));
  const y = scaleOf(yType, all.rows, yUses, order("y"));
  const several = s.marks.filter(coloured).length > 1;
  const c: Ctx = { rows, all: all.rows, facet: rows === all.rows ? null : s.facet, x, y, solo: (m) => (several ? valueColumn(m, y.type === "band") : null), notes: [] };
  c.notes.push(...capNotes(x, y));
  const built = s.marks.map((m) => layerOf(c, m));
  const kept = !!prev && !prev.missing && !prev.problem && !prev.panels.length;
  const m = kept ? prev : emptyPlot();
  const before = m.layers;
  m.layers = built.map((b) => b.shapes);
  aboveDots(m.layers);
  m.phrases = built.map((b) => b.phrase);
  m.ramp = built.find((b) => b.ramp)?.ramp ?? null;
  m.notes = c.notes;
  m.legend = colourNames(m.layers);
  m.maxSize = m.layers.flat().reduce((a, sh) => (sh.kind === "dot" ? Math.max(a, sh.size) : a), 0);
  return { m, x, y, kept, before };
}

/** Starts the moves of plots whose shapes are on their final coordinates. */
function finish(b: Shaped, t: number): Built {
  const reach = reachOf(b.m.layers);
  if (b.kept && scrolls(b.m, b.x, b.y, t)) keepTails(b.m.layers, b.before, b.m.x.glide.lo);
  move(b.m, b.kept, b.x, b.y, t);
  return { ...b, reach };
}

/** Points the axes of a built plot at `reach`: its own, or the one its panels share. */
function settle(b: Built, reach: { x: Reach; y: Reach }, s: PlotSpec, t: number): PlotModel {
  const since = Number.isFinite(t) ? t - b.m.readAt : null;
  aim(b.m.x, b.x, reach.x, b.kept, since, { min: s.xMin, max: s.xMax });
  aim(b.m.y, b.y, reach.y, b.kept, since, { min: s.yMin, max: s.yMax });
  b.m.readAt = t;
  return b.m;
}

const together = (a: Reach, b: Reach): Reach => ({ values: [...a.values, ...b.values], zero: a.zero || b.zero, tight: a.tight || b.tight });

/** Panels named by numbers or dates go in the order of their values; others by name when asked, else as their rows come. */
function panelOrder(keys: string[], byName: boolean): string[] {
  if (keys.every((k) => toNumber(k) !== null)) return keys.toSorted((a, b) => toNumber(a)! - toNumber(b)!);
  if (keys.every((k) => toTime(k) !== null)) return keys.toSorted((a, b) => toTime(a)! - toTime(b)!);
  const ordered = keys.every((k) => toNumber(k) !== null || toTime(k) !== null);
  return ordered || byName ? keys.toSorted(natural) : keys;
}

function facets(prev: PlotModel | null, r: Reading, s: PlotSpec, column: string, t: number): PlotModel {
  const groups = new Map<string, Row[]>();
  for (const row of r.rows) {
    const name = keyText(row[column]);
    groups.set(name, [...(groups.get(name) ?? []), row]);
  }
  const names = panelOrder([...groups.keys()], s.sort === "name").slice(0, MAX_PANELS);
  const old = new Map(prev?.panels.map((p) => [p.name, p.model]) ?? []);
  const shaped: Shaped[] = [];
  for (const name of names) {
    const b = shape(old.get(name) ?? null, groups.get(name)!, r, s);
    if (!("m" in b)) return b;
    shaped.push(b);
  }
  if (shaped.length) logAxes(shaped.map((b) => b.m.layers), shaped[0].x, shaped[0].y);
  const built = shaped.map((b, i) => ({ name: names[i], b: finish(b, t) }));
  const top = prev?.panels.length ? prev : emptyPlot();
  const empty: Reach = { values: [], zero: false, tight: false };
  const reach = built.reduce((a, { b }) => ({ x: together(a.x, b.reach.x), y: together(a.y, b.reach.y) }), { x: empty, y: empty });
  top.ramp = null;
  top.legend = [...new Set(built.flatMap(({ b }) => b.m.legend))];
  top.colors.keep(top.legend, s.colors === "ordinal");
  top.maxSize = Math.max(0, ...built.map(({ b }) => b.m.maxSize));
  top.notes = groups.size > MAX_PANELS ? [`${MAX_PANELS} de ${num(groups.size)} paneles`] : [];
  top.panels = built.map(({ name, b }) => {
    top.ramp ??= b.m.ramp;
    Object.assign(b.m, { colors: top.colors, legend: [], maxSize: top.maxSize, ramp: null });
    return { name, model: settle(b, reach, s, t) };
  });
  return top;
}

export function updatePlot(prev: PlotModel | null, r: Reading, s: PlotSpec, t: number): PlotModel {
  if (s.facet && r.columns.includes(s.facet)) return facets(prev, r, s, s.facet, t);
  const shaped = shape(prev, r.rows, r, s);
  if (!("m" in shaped)) return shaped;
  logAxes([shaped.m.layers], shaped.x, shaped.y);
  const b = finish(shaped, t);
  b.m.colors.keep(b.m.legend, s.colors === "ordinal");
  return settle(b, b.reach, s, t);
}
