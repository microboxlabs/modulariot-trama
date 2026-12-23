import { range } from "d3-array";
import { scaleBand } from "d3-scale";
import { stack, stackOffsetDiverging, stackOffsetExpand } from "d3-shape";
import { z } from "zod";
import { cellText, toNumber, toTime, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { AXES, axesOptions, axesShape, axisTitles, bandAxis, declaredX, declaredY, LINEAR, numberAxis, numberDomain, numberScale, namesRoom, plotBox, slantBox, SCALES, scalesOptions, scalesShape, titleRoom, valueRoom, type Declared, type NumberScale } from "./axes";
import { KeyColors, OTHERS, withAlpha } from "./color";
import { cornerNote, farTitle, font, legend, message, missingMessage, noise, sampleReading, tooltip, type Tip, type TipLine } from "./draw";
import { bucketLabel, compact, full, INTERVALS, num, pct, periodLabel, periodOf, tickText, withGaps, withUnit, type Period } from "./format";
import { detail, Glide, Marks } from "./marks";
import { keyText, measureOf, missingColumn } from "./rows";
import { fold, MAX_SERIES } from "./stream";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  category: z.string().min(1),
  value: z.string().min(1),
  series: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  period: z.enum(["none", "day", "week", "month", "quarter", "year"]).default("none"),
  mode: z.enum(["stacked", "grouped", "expand"]).default("stacked"),
  orientation: z.enum(["vertical", "horizontal"]).default("vertical"),
  sort: z.enum(["data", "value"]).default("data"),
  percent: z.boolean().default(false),
  ...axesShape,
  ...scalesShape,
});

export type BarsSpec = z.output<typeof spec>;

/** Position on the category axis (`i`) and one value per series. */
type BarV = Record<string, number>;

interface Cat {
  key: string;
  label: string;
  /** Full name, for the tooltip and the summary. */
  title: string;
  values: Map<string, number>;
  total: number;
  /** False for a period inserted between two others. */
  hasRows: boolean;
}

export interface BarsModel {
  /** Series from the bottom of the stack up; one empty name when the spec has no series. */
  keys: string[];
  bars: Marks<BarV>;
  cats: Cat[];
  v: Glide;
  colors: KeyColors;
  /** The categories are dates or times, in time order. */
  temporal: boolean;
  /** Categories in the reading before the cap. */
  catCount: number;
  /** Series in the reading before folding into "Otros". */
  seriesCount: number;
  total: number;
  /** The category with the largest total, among all of the reading. */
  biggest: Cat | null;
  decimals: number;
  unit: string;
  missing: string | null;
}

const MAX_CATS = 60;
const MAX_BAND = 72;
const DAY = 86_400_000;
const SINGLE = "";
const field = (key: string) => `s:${key}`;

const zeros = (v: BarV): BarV => Object.fromEntries(Object.keys(v).map((k) => [k, k === "i" ? v.i : 0]));

function empty(missing: string | null): BarsModel {
  return {
    keys: [],
    bars: new Marks<BarV>({ enter: zeros, exit: zeros }),
    cats: [],
    v: new Glide(0, 1),
    colors: new KeyColors(),
    temporal: false,
    catCount: 0,
    seriesCount: 0,
    total: 0,
    biggest: null,
    decimals: 0,
    unit: "",
    missing,
  };
}

/** Sums of value per category and series; categories in time order when they are dates, else as they come or biggest first. */
const MAX_PERIODS = 400;

function collect(r: Reading, s: BarsSpec): { cats: Cat[]; temporal: boolean } {
  const cells = r.rows.map((row) => row[s.category]);
  const times = cells.map(toTime);
  const temporal = s.period !== "none" || (times.some((t) => t !== null) && times.every((t, i) => t !== null || cellText(cells[i]) === ""));
  const known = times.filter((t): t is number => t !== null);
  // Dates a query truncated in UTC (date_trunc) arrive at UTC midnight: read in local time they fall on the day before.
  const utc = known.every((t) => t % DAY === 0);
  const floor = s.period === "none" ? (t: number) => t : (t: number) => INTERVALS[utc ? "utc" : "local"][s.period as Period].floor(new Date(t)).getTime();
  const byKey = new Map<string | number, Map<string, number>>();
  r.rows.forEach((row, i) => {
    const raw = toNumber(row[s.value]);
    const t = times[i];
    if (raw === null || (temporal && t === null)) return;
    const v = s.percent ? raw * 100 : raw;
    const key = temporal ? floor(t!) : keyText(cells[i]);
    const series = s.series ? keyText(row[s.series]) : SINGLE;
    let at = byKey.get(key);
    if (!at) {
      at = new Map();
      byKey.set(key, at);
    }
    at.set(series, (at.get(series) ?? 0) + v);
  });
  const unit = s.period === "none" ? periodOf(known) : s.period;
  const step = known.length > 1 ? (Math.max(...known) - Math.min(...known)) / (byKey.size - 1 || 1) : 60_000;
  const cat = (key: string | number, values: Map<string, number>): Cat => {
    const total = [...values.values()].reduce((a, v) => a + v, 0);
    const hasRows = values.size > 0;
    if (typeof key === "string") return { key, label: key, title: key, values, total, hasRows };
    const label = unit ? periodLabel(key, unit, utc) : bucketLabel(key, step);
    return { key: String(key), label, title: unit ? periodLabel(key, unit, utc, true) : full(new Date(key)).trim(), values, total, hasRows };
  };
  if (temporal) {
    const keys = [...byKey.keys()] as number[];
    const all = unit ? withGaps(keys, unit, utc, MAX_PERIODS) : keys.toSorted((a, b) => a - b);
    return { cats: all.map((t) => cat(t, byKey.get(t) ?? new Map())), temporal };
  }
  const cats = [...byKey].map(([key, values]) => cat(key, values));
  if (s.sort === "value") cats.sort((a, b) => b.total - a.total || a.key.localeCompare(b.key, "es"));
  return { cats, temporal };
}

/** The value axis: 0 to 1 for shares, else from the lowest to the highest bar end with room for the totals. */
function extent(cats: Cat[], mode: BarsSpec["mode"]): [number, number] {
  if (mode === "expand") return [0, 1];
  let lo = 0;
  let hi = 0;
  for (const c of cats) {
    let pos = 0;
    let neg = 0;
    for (const v of c.values.values()) {
      if (mode === "grouped") {
        lo = Math.min(lo, v);
        hi = Math.max(hi, v);
      } else if (v > 0) pos += v;
      else neg += v;
    }
    hi = Math.max(hi, pos);
    lo = Math.min(lo, neg);
  }
  if (hi === lo) hi = lo + 1;
  return [lo, hi + (hi - lo) * 0.08];
}

/** What the spec declares for the axis of the values: the vertical one of vertical bars. Shares of a total take none. */
function valueAxis(s: BarsSpec): Declared {
  if (s.mode === "expand") return LINEAR;
  return s.orientation === "vertical" ? declaredY(s) : declaredX(s);
}

function update(prev: BarsModel | null, r: Reading, s: BarsSpec, t: number): BarsModel {
  const missing = missingColumn(r, [s.category, s.value, s.series]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const { cats: all, temporal } = collect(r, s);
  const folded = fold(new Map(all.map((c) => [c.key, c.values])));
  // A series of the data may itself be named "Otros".
  const kept = [...new Set(folded.kept)];
  const names = new Set(kept);
  const cats = (temporal ? all.slice(-MAX_CATS) : all.slice(0, MAX_CATS)).map((c) => {
    const values = new Map<string, number>(kept.map((k) => [k, 0]));
    for (const [k, v] of c.values) {
      const name = names.has(k) ? k : OTHERS;
      values.set(name, values.get(name)! + v);
    }
    return { ...c, values };
  });
  m.colors.keep(kept);
  m.bars.set(cats.map((c, i) => [c.key, { i, ...Object.fromEntries(kept.map((k) => [field(k), c.values.get(k)!])) }] as const), t);
  m.keys = kept;
  m.cats = cats;
  m.temporal = temporal;
  m.catCount = all.length;
  m.seriesCount = folded.count;
  m.total = all.reduce((a, c) => a + c.total, 0);
  m.biggest = all.reduce<Cat | null>((a, c) => (a && a.total >= c.total ? a : c), null);
  const measure = measureOf(r.rows, s.value, s);
  m.decimals = measure.decimals;
  m.unit = measure.unit;
  const drawn = [0, ...cats.flatMap((c) => [...c.values.values()]), ...extent(cats, s.mode)];
  const [lo, hi] = numberDomain(valueAxis(s), extent(cats, s.mode), drawn);
  m.v.to(lo, hi, !prev || !!prev.missing || !Number.isFinite(t));
  return m;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Seg extends Box {
  cat: string;
  series: string;
  alpha: number;
}

interface Geometry {
  box: Box;
  vertical: boolean;
  segs: Seg[];
  /** Start of slot `i` on the category axis, the slot's length and the bar's thickness. */
  at: (i: number) => number;
  step: number;
  thick: number;
  scale: NumberScale;
  /** Width of the band the category names of horizontal bars go in. */
  names: number;
}

const names = (m: BarsModel, f: Frame) => namesRoom(m.cats.map((c) => c.label), f.body.w);

function boxOf(m: BarsModel, s: BarsSpec, f: Frame, top: number): Box {
  const end = f.body.y + f.body.h;
  if (detail(f) === "far") {
    const side = Math.max(10, f.h * 0.06);
    return { x: f.body.x + side, y: top + 4, w: Math.max(10, f.body.w - side * 2), h: Math.max(10, end - side - top - 4) };
  }
  const y = top + Math.max(s.series ? 24 : 10, titleRoom(s));
  const box = plotBox({ x: f.body.x, y, w: f.body.w, h: end - y }, s, s.orientation === "vertical" ? valueRoom(m.v.lo, m.v.hi, 44) : names(m, f));
  if (s.orientation === "horizontal") return s.mode === "stacked" ? { ...box, w: Math.max(10, box.w - totalsRoom(m)) } : box;
  return m.temporal ? box : slantBox(box, s.xAxis, m.cats.map((c) => c.label));
}

/** Room right of horizontal bars for the total written after the longest one. */
function totalsRoom(m: BarsModel): number {
  const chars = m.cats.reduce((a, c) => (c.hasRows ? Math.max(a, totalText(m, c.total).length) : a), 0);
  return chars ? chars * 6.2 + 4 : 0;
}

const totalText = (m: BarsModel, total: number) => num(total, Math.abs(total) >= 100 ? 0 : m.decimals);

function geometry(m: BarsModel, s: BarsSpec, f: Frame, top: number): Geometry {
  const box = boxOf(m, s, f, top);
  const vertical = s.orientation === "vertical";
  const band = scaleBand<number>()
    .domain(range(Math.max(1, m.cats.length)))
    .range(vertical ? [box.x, box.x + box.w] : [box.y, box.y + box.h])
    .paddingInner(0.22)
    .paddingOuter(0.1);
  const thick = Math.min(band.bandwidth(), MAX_BAND);
  const first = band(0)! + (band.bandwidth() - thick) / 2;
  const scale = numberScale(valueAxis(s).scale, m.v.lo, m.v.hi, vertical ? [box.y + box.h, box.y] : [box.x, box.x + box.w]);
  const marks = m.bars.all();
  const fields = m.keys.map(field);
  const sub = scaleBand<string>().domain(fields).range([0, thick]).paddingInner(0.08);
  const stacked = stack<BarV, string>()
    .keys(fields)
    .value((d, k) => (s.mode === "expand" ? Math.max(0, d[k] ?? 0) : (d[k] ?? 0)))
    .offset(s.mode === "expand" ? stackOffsetExpand : stackOffsetDiverging);
  const layers = s.mode === "grouped" ? fields.map((k) => marks.map((b) => [0, b.v[k] ?? 0])) : stacked(marks.map((b) => b.v));
  const segs: Seg[] = [];
  layers.forEach((layer, k) => {
    const off = s.mode === "grouped" ? sub(fields[k])! : 0;
    const width = s.mode === "grouped" ? sub.bandwidth() : thick;
    marks.forEach((b, j) => {
      const along = first + b.v.i * band.step() + off;
      const a = scale(layer[j][0]);
      const z = scale(layer[j][1]);
      const across = { from: Math.min(a, z), size: Math.abs(a - z) };
      const rect = vertical ? { x: along, y: across.from, w: width, h: across.size } : { x: across.from, y: along, w: across.size, h: width };
      segs.push({ ...rect, cat: b.key, series: m.keys[k], alpha: b.alpha });
    });
  });
  return { box, vertical, segs, at: (i) => band(0)! + i * band.step(), step: band.step(), thick, scale, names: names(m, f) };
}

const colorOf = (m: BarsModel, key: string) => (key === SINGLE ? THEME.brandInk : m.colors.color(key));

interface Hover {
  cat: string;
  series: string | null;
}

function hoverOf(m: BarsModel, g: Geometry, p: { x: number; y: number } | null): Hover | null {
  const { box } = g;
  if (!p || p.x < box.x || p.x > box.x + box.w || p.y < box.y || p.y > box.y + box.h) return null;
  const seg = g.segs.find((r) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h);
  if (seg) return { cat: seg.cat, series: seg.series };
  const cat = m.cats[Math.floor(((g.vertical ? p.x : p.y) - g.at(0) + (g.step * 0.22) / 2) / g.step)];
  return cat ? { cat: cat.key, series: null } : null;
}

function drawGrid(ctx: CanvasRenderingContext2D, s: BarsSpec, g: Geometry, f: Frame) {
  const unit = s.percent ? " %" : "";
  numberAxis(ctx, g.scale, {
    side: g.vertical ? s.yAxis : s.xAxis,
    box: g.box,
    px: f.px,
    ticks: g.vertical ? undefined : g.scale.units.ticks(Math.max(2, Math.floor(g.box.w / 80))),
    zero: true,
    text: (v, ticks) => (s.mode === "expand" ? `${num(v * 100)} %` : tickText(v, ticks) + unit),
  });
}

function drawLabels(ctx: CanvasRenderingContext2D, m: BarsModel, s: BarsSpec, g: Geometry) {
  bandAxis(ctx, { labels: m.cats.map((c) => c.label), at: (i) => g.at(i) + (g.step * 0.78) / 2, step: g.step, side: g.vertical ? s.xAxis : s.yAxis, box: g.box, room: g.names, dates: m.temporal });
}

function drawSegs(ctx: CanvasRenderingContext2D, m: BarsModel, g: Geometry, f: Frame, h: Hover | null) {
  ctx.strokeStyle = THEME.card;
  ctx.lineWidth = Math.max(0.75, f.px);
  for (const r of g.segs) {
    if (r.w <= 0 || r.h <= 0) continue;
    const dim = h && (h.cat !== r.cat || (h.series !== null && h.series !== r.series));
    ctx.globalAlpha = r.alpha * (dim ? 0.4 : 1);
    ctx.fillStyle = withAlpha(colorOf(m, r.series), r.series === SINGLE ? 0.78 : 0.9);
    ctx.fillRect(r.x, r.y, r.w, r.h);
    if (m.keys.length > 1) ctx.strokeRect(r.x, r.y, r.w, r.h);
  }
  ctx.globalAlpha = 1;
}

/** The total of each stacked bar past its end, when it fits. */
function drawTotals(ctx: CanvasRenderingContext2D, m: BarsModel, g: Geometry) {
  ctx.font = font(10, 600);
  ctx.fillStyle = THEME.muted;
  ctx.textAlign = g.vertical ? "center" : "left";
  ctx.textBaseline = g.vertical ? "bottom" : "middle";
  m.cats.forEach((c, i) => {
    if (!c.hasRows) return;
    const whole = totalText(m, c.total);
    const text = !g.vertical || ctx.measureText(whole).width <= g.step - 2 ? whole : compact(c.total, m.decimals);
    if (g.vertical ? ctx.measureText(text).width > g.step - 2 : g.step < 11) return;
    const top = [...c.values.values()].reduce((a, v) => (v > 0 ? a + v : a), 0);
    const mid = g.at(i) + (g.step * 0.78) / 2;
    if (g.vertical) ctx.fillText(text, mid, g.scale(top) - 3);
    else ctx.fillText(text, g.scale(top) + 5, mid);
  });
  ctx.textAlign = "left";
}

/** The value of each vertical grouped bar past its end, when every value fits the width of its bar. */
function drawGroupValues(ctx: CanvasRenderingContext2D, m: BarsModel, g: Geometry) {
  ctx.font = font(10, 600);
  const cats = new Map(m.cats.map((c) => [c.key, c]));
  const labels = g.segs.flatMap((r) => {
    const v = cats.get(r.cat)?.values.get(r.series);
    return v === undefined || r.w <= 0 ? [] : [{ r, v, text: num(v, m.decimals) }];
  });
  if (!labels.length || labels.some((l) => ctx.measureText(l.text).width > l.r.w + 2)) return;
  ctx.fillStyle = THEME.muted;
  ctx.textAlign = "center";
  for (const { r, v, text } of labels) {
    ctx.textBaseline = v < 0 ? "top" : "bottom";
    ctx.fillText(text, r.x + r.w / 2, v < 0 ? r.y + r.h + 3 : r.y - 3);
  }
  ctx.textAlign = "left";
}

/** Series in the order they are drawn: top first in a vertical stack, otherwise left to right and top to bottom. */
const keysAsDrawn = (m: BarsModel, s: BarsSpec) => (s.orientation === "vertical" && s.mode !== "grouped" ? m.keys.toReversed() : m.keys);

function tipOf(m: BarsModel, s: BarsSpec, h: Hover): Tip | null {
  const cat = m.cats.find((c) => c.key === h.cat);
  if (!cat) return null;
  const value = (v: number) => withUnit(num(v, m.decimals), m.unit);
  if (m.keys.length === 1 && m.keys[0] === SINGLE) return { title: cat.title, lines: [{ label: kind.title(s), value: value(cat.total), color: colorOf(m, SINGLE) }] };
  const share = (v: number) => (cat.total ? ` · ${pct(v / cat.total)}` : "");
  const lines: TipLine[] = keysAsDrawn(m, s).map((k) => ({ label: k, value: value(cat.values.get(k) ?? 0) + share(cat.values.get(k) ?? 0), color: colorOf(m, k) }));
  lines.push({ label: "Total", value: value(cat.total) });
  return { title: h.series ?? cat.title, lines, foot: h.series ? cat.title : undefined };
}

function note(m: BarsModel): string | null {
  const parts: string[] = [];
  if (m.catCount > MAX_CATS) parts.push(`${m.temporal ? "últimas" : "primeras"} ${MAX_CATS} de ${num(m.catCount)} barras`);
  if (m.seriesCount > MAX_SERIES + 1) parts.push(`${m.seriesCount - MAX_SERIES} series en «${OTHERS}»`);
  return parts.length ? parts.join(" · ") : null;
}

/** What goes outside the plot: category names, the legend and the note of what was left out. */
function drawAround(ctx: CanvasRenderingContext2D, m: BarsModel, s: BarsSpec, g: Geometry, f: Frame, top: number) {
  drawLabels(ctx, m, s, g);
  const used = axisTitles(ctx, g.box, f.body, { xAxis: s.xAxis, yAxis: s.yAxis, x: s.xTitle, y: s.yTitle, xNumbers: !g.vertical, yNumbers: g.vertical });
  if (s.series) legend(ctx, keysAsDrawn(m, s).map((k) => ({ label: k, color: colorOf(m, k) })), f.body.x + 12 + used.left, top + 4, f.body.w - 24 - used.left - used.right);
  const text = note(m);
  if (text && detail(f) === "near") cornerNote(ctx, text, { body: { ...f.body, y: top, h: 20, w: f.body.w - used.right } });
}

function draw(ctx: CanvasRenderingContext2D, m: BarsModel, s: BarsSpec, f: Frame): boolean {
  if (m.missing) {
    missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const moving = m.bars.step(f.t, f.reduced);
  if (!m.bars.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const level = detail(f);
  const gliding = m.v.step(f);
  const top = level === "far" ? farTitle(ctx, kind.title(s), f) : f.body.y;
  const g = geometry(m, s, f, top);
  const h = level === "far" ? null : hoverOf(m, g, f.hover);
  if (level !== "far") drawGrid(ctx, s, g, f);
  ctx.save();
  ctx.beginPath();
  ctx.rect(g.box.x, g.box.y - 2, g.box.w, g.box.h + 4);
  ctx.clip();
  drawSegs(ctx, m, g, f, h);
  ctx.restore();
  if (level === "near" && s.mode === "stacked") drawTotals(ctx, m, g);
  if (level === "near" && s.mode === "grouped" && g.vertical) drawGroupValues(ctx, m, g);
  if (level !== "far") drawAround(ctx, m, s, g, f, top);
  const tip = h && f.hover ? tipOf(m, s, h) : null;
  if (tip && f.hover) tooltip(ctx, tip, f.hover, f.body);
  return moving || gliding;
}

const CHANNELS = ["Tienda", "Web", "Distribuidores"];

export const kind: LiveKind<BarsSpec, BarsModel> = {
  id: "bars",
  label: "Barras",
  category: "Composición",
  description: "Totales por categoría o por período (día, semana, mes); apiladas, agrupadas o en proporción",
  sample: (step = 0) => {
    const rows: Record<string, unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      CHANNELS.forEach((canal, k) => {
        const v = [90, 60, 35][k] * (1 + 0.35 * Math.sin((i + step) / (2 + k) + k)) + 5 * noise(i * 3 + k + step);
        rows.push({ mes: `2026-${String(i + 1).padStart(2, "0")}-01`, canal, ventas: Math.round(Math.max(1, v)) });
      });
    }
    return { reading: sampleReading(rows), spec: { category: "mes", value: "ventas", series: "canal", label: "Ventas por mes", unit: "", decimals: null, period: "month", mode: "stacked", orientation: "vertical", sort: "data", percent: false, ...AXES, ...SCALES } };
  },
  icon: "M2.5 13.5v-6h3v6zM6.5 13.5v-10h3v10zM10.5 13.5v-4.5h3v4.5zM2.5 10.5h3M6.5 8h3M10.5 11.5h3",
  roles: [
    { id: "category", label: "Eje (categoría o fecha)", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "series", label: "Series (color)", type: "text", required: false },
  ],
  options: [
    {
      id: "mode",
      label: "Forma",
      type: "choice",
      choices: [
        { value: "stacked", label: "Apiladas" },
        { value: "grouped", label: "Agrupadas" },
        { value: "expand", label: "Proporción" },
      ],
    },
    {
      id: "period",
      label: "Agrupar fechas por",
      type: "choice",
      choices: [
        { value: "none", label: "Sin agrupar" },
        { value: "day", label: "Día" },
        { value: "week", label: "Semana" },
        { value: "month", label: "Mes" },
        { value: "quarter", label: "Trimestre" },
        { value: "year", label: "Año" },
      ],
    },
    { id: "orientation", label: "Dirección", type: "choice", choices: [{ value: "vertical", label: "Verticales" }, { value: "horizontal", label: "Horizontales" }] },
    { id: "sort", label: "Orden de las categorías", type: "choice", choices: [{ value: "data", label: "Como llegan" }, { value: "value", label: "Mayor primero" }] },
    { id: "percent", label: "Mostrar como porcentaje (valores de 0 a 1)", type: "boolean" },
    ...axesOptions,
    ...scalesOptions,
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 300 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit(m, s, f, p) {
    if (m.missing || !m.bars.size) return null;
    const h = hoverOf(m, geometry(m, s, f, f.body.y), p);
    return h ? `${h.cat}|${h.series ?? ""}` : null;
  },
  summary(m, s) {
    const name = `Barras «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.cats.length) return `${name}: sin datos.`;
    const value = (v: number) => withUnit(num(v, m.decimals), m.unit);
    const biggest = m.biggest!;
    const last = m.cats.at(-1)!;
    const series = s.series ? `, ${m.seriesCount} series` : "";
    const latest = m.temporal ? `; último ${last.title} ${value(last.total)}` : "";
    return `${name}: ${m.catCount} barras${series}; total ${value(m.total)}; mayor ${biggest.title} ${value(biggest.total)}${latest}.`;
  },
};
