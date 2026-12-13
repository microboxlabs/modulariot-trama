import { bin, max, mean, median, min } from "d3-array";
import { scaleLinear, type ScaleLinear } from "d3-scale";
import { stack } from "d3-shape";
import { z } from "zod";
import { toNumber, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { AXES, axesOptions, axesShape, axisTitles, declaredY, linearAxis, logAxis, numberDomain, numberScale, plotBox, scaleOptions, scalesShape, titleRoom, type NumberScale } from "./axes";
import { KeyColors, OTHERS, withAlpha } from "./color";
import { blank, cornerNote, farTitle, font, legend, noise, sampleReading, tooltip, type Tip, type TipLine } from "./draw";
import { num, pct, tickText, withUnit } from "./format";
import { detail, Glide, Marks } from "./marks";
import { choice } from "./options";
import { keyText, measureOf, missingColumn } from "./rows";
import { fold, MAX_SERIES } from "./stream";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  value: z.string().min(1),
  series: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  bins: z.enum(["auto", "10", "20", "40"]).default("auto"),
  marker: z.enum(["none", "mean", "median"]).default("median"),
  cumulative: z.boolean().default(false),
  percent: z.boolean().default(false),
  ...axesShape,
  xMin: scalesShape.xMin,
  xMax: scalesShape.xMax,
  yScale: scalesShape.yScale,
  yMin: scalesShape.yMin,
  yMax: scalesShape.yMax,
});

export type HistogramSpec = z.output<typeof spec>;

/** The edges of a bin and its count per series. */
type BinV = Record<string, number>;

export interface HistogramModel {
  /** Series from the bottom of the stack up; one empty name when the spec has no series. */
  keys: string[];
  bars: Marks<BinV>;
  x: Glide;
  y: Glide;
  colors: KeyColors;
  seriesCount: number;
  count: number;
  stats: { min: number; max: number; mean: number; median: number } | null;
  /** The bin with the most values. */
  peak: { x0: number; x1: number; count: number } | null;
  decimals: number;
  unit: string;
  missing: string | null;
}

const SINGLE = "";
const field = (key: string) => `s:${key}`;
const zeros = (v: BinV): BinV => Object.fromEntries(Object.keys(v).map((k) => [k, k.startsWith("s:") ? 0 : v[k]]));

function empty(missing: string | null): HistogramModel {
  return {
    keys: [],
    bars: new Marks<BinV>({ enter: zeros, exit: zeros }),
    x: new Glide(0, 1),
    y: new Glide(0, 1),
    colors: new KeyColors(),
    seriesCount: 0,
    count: 0,
    stats: null,
    peak: null,
    decimals: 0,
    unit: "",
    missing,
  };
}

/** The highest bar: every row when the bins accumulate, else the fullest bin. */
const topOf = (m: HistogramModel, s: HistogramSpec, rows: number) => (s.cumulative ? Math.max(1, rows) : (m.peak?.count ?? 1));

function update(prev: HistogramModel | null, r: Reading, s: HistogramSpec, t: number): HistogramModel {
  const missing = missingColumn(r, [s.value, s.series]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const measure = measureOf(r.rows, s.value, s);
  const rows: { v: number; series: string }[] = [];
  for (const row of r.rows) {
    const v = toNumber(row[s.value]);
    if (v !== null) rows.push({ v: v * measure.k, series: s.series ? keyText(row[s.series]) : SINGLE });
  }
  const folded = fold(new Map(rows.map((d, i) => [i, new Map([[d.series, 1]])])));
  const keys = [...new Set(folded.kept)];
  const names = new Set(keys);
  m.colors.keep(keys);
  const binner = bin<{ v: number; series: string }, number>().value((d) => d.v);
  if (s.bins !== "auto") binner.thresholds(Number(s.bins));
  // Rows outside the declared limits are left out of the bins; the summary still counts them.
  const [from, to] = [s.xMin ?? -Infinity, s.xMax ?? Infinity];
  const inside = rows.filter((d) => d.v >= from && d.v <= to);
  const ends = [s.xMin ?? min(inside, (d) => d.v), s.xMax ?? max(inside, (d) => d.v)];
  if ((s.xMin !== null || s.xMax !== null) && ends[1]! > ends[0]!) binner.domain(ends as [number, number]);
  const bins = binner(inside).filter((b) => b.x0 !== undefined && b.x1 !== undefined && b.x1 > b.x0);
  const single = inside.length && !bins.length ? [{ x0: inside[0].v - 0.5, x1: inside[0].v + 0.5, items: inside }] : bins.map((b) => ({ x0: b.x0!, x1: b.x1!, items: [...b] }));
  const zero = () => Object.fromEntries(keys.map((k) => [field(k), 0]));
  let counts = zero();
  m.bars.set(
    single.map((b, i) => {
      if (!s.cumulative) counts = zero();
      for (const d of b.items) counts[field(names.has(d.series) ? d.series : OTHERS)]++;
      return [String(i), { x0: b.x0, x1: b.x1, ...counts }] as const;
    }),
    t,
  );
  const values = rows.map((d) => d.v);
  m.keys = keys;
  m.seriesCount = folded.count;
  m.count = rows.length;
  m.stats = rows.length ? { min: min(values)!, max: max(values)!, mean: mean(values)!, median: median(values)! } : null;
  m.peak = single.reduce<HistogramModel["peak"]>((a, b) => (a && a.count >= b.items.length ? a : { x0: b.x0, x1: b.x1, count: b.items.length }), null);
  m.decimals = measure.decimals;
  m.unit = measure.unit;
  const snap = !prev || !!prev.missing || !Number.isFinite(t);
  m.x.to(single[0]?.x0 ?? 0, single.at(-1)?.x1 ?? 1, snap);
  const peak = topOf(m, s, inside.length);
  m.y.to(...numberDomain(declaredY(s), [0, peak * 1.08], [0, 1, peak]), snap);
  return m;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Seg extends Box {
  bin: string;
  series: string;
  alpha: number;
}

interface Geometry {
  box: Box;
  segs: Seg[];
  sx: ScaleLinear<number, number>;
  sy: NumberScale;
}

function geometry(m: HistogramModel, s: HistogramSpec, f: Frame, top: number): Geometry {
  const end = f.body.y + f.body.h;
  const far = detail(f) === "far";
  const side = Math.max(10, f.h * 0.06);
  const legendRoom = s.series ? 24 : 12;
  const y = top + (far ? 4 : Math.max(legendRoom, titleRoom(s)));
  const box = far
    ? { x: f.body.x + side, y, w: Math.max(10, f.body.w - side * 2), h: Math.max(10, end - side - y) }
    : plotBox({ x: f.body.x, y, w: f.body.w, h: end - y }, s, 44);
  const sx = scaleLinear().domain([m.x.lo, m.x.hi]).range([box.x, box.x + box.w]);
  const sy = numberScale(s.yScale, m.y.lo, m.y.hi, [box.y + box.h, box.y]);
  const marks = m.bars.all();
  const fields = m.keys.map(field);
  const layers = stack<BinV, string>()
    .keys(fields)
    .value((d, k) => d[k] ?? 0)(marks.map((b) => b.v));
  const segs: Seg[] = [];
  layers.forEach((layer, k) => {
    marks.forEach((b, j) => {
      const x0 = sx(b.v.x0);
      const x1 = sx(b.v.x1);
      const y1 = sy(layer[j][1]);
      segs.push({ x: x0 + 0.5, y: y1, w: Math.max(0, x1 - x0 - 1), h: sy(layer[j][0]) - y1, bin: b.key, series: m.keys[k], alpha: b.alpha });
    });
  });
  return { box, segs, sx, sy };
}

const colorOf = (m: HistogramModel, key: string) => (key === SINGLE ? THEME.brandInk : m.colors.color(key));

function hoverOf(m: HistogramModel, g: Geometry, p: { x: number; y: number } | null): string | null {
  const { box } = g;
  if (!p || p.x < box.x || p.x > box.x + box.w || p.y < box.y || p.y > box.y + box.h) return null;
  const v = g.sx.invert(p.x);
  return m.bars.all().find((b) => b.phase !== "exit" && v >= b.v.x0 && v < b.v.x1)?.key ?? null;
}

function drawAxes(ctx: CanvasRenderingContext2D, s: HistogramSpec, g: Geometry, f: Frame) {
  if (g.sy.log) logAxis(ctx, { scale: g.sy.units, side: s.yAxis, box: g.box, px: f.px });
  else linearAxis(ctx, { scale: g.sy.units, side: s.yAxis, box: g.box, px: f.px, ticks: g.sy.units.ticks(4).filter(Number.isInteger), zero: true });
  const unit = s.percent ? " %" : "";
  linearAxis(ctx, { scale: g.sx, side: s.xAxis, box: g.box, px: f.px, grid: false, text: (v, ticks) => tickText(v, ticks) + unit });
}

function drawMarker(ctx: CanvasRenderingContext2D, m: HistogramModel, s: HistogramSpec, g: Geometry, f: Frame) {
  if (s.marker === "none" || !m.stats) return;
  const x = g.sx(m.stats[s.marker]);
  ctx.strokeStyle = THEME.accent;
  ctx.lineWidth = 1.5 * f.px;
  ctx.beginPath();
  ctx.moveTo(x, g.box.y);
  ctx.lineTo(x, g.box.y + g.box.h);
  ctx.stroke();
  if (detail(f) === "far") return;
  ctx.font = font(10, 600);
  ctx.fillStyle = THEME.accentText;
  ctx.textBaseline = "top";
  const text = `${s.marker === "mean" ? "Media" : "Mediana"} ${withUnit(num(m.stats[s.marker], Math.max(1, m.decimals)), m.unit)}`;
  const left = x + 5 + ctx.measureText(text).width > g.box.x + g.box.w;
  ctx.textAlign = left ? "right" : "left";
  ctx.fillText(text, x + (left ? -5 : 5), g.box.y + 1);
  ctx.textAlign = "left";
}

function drawSegs(ctx: CanvasRenderingContext2D, m: HistogramModel, g: Geometry, hover: string | null) {
  for (const r of g.segs) {
    if (r.w <= 0 || r.h <= 0) continue;
    ctx.globalAlpha = r.alpha * (hover && hover !== r.bin ? 0.45 : 1);
    ctx.fillStyle = withAlpha(colorOf(m, r.series), r.series === SINGLE ? 0.78 : 0.9);
    ctx.fillRect(r.x, r.y, r.w, r.h);
  }
  ctx.globalAlpha = 1;
}

function tipOf(m: HistogramModel, key: string): Tip | null {
  const b = m.bars.get(key);
  if (!b) return null;
  const d = Math.max(1, m.decimals);
  const total = m.keys.reduce((a, k) => a + b.to[field(k)], 0);
  const lines: TipLine[] = m.keys.length > 1 ? m.keys.toReversed().map((k) => ({ label: k, value: num(b.to[field(k)]), color: colorOf(m, k) })) : [];
  lines.push({ label: "Filas", value: `${num(total)} · ${pct(m.count ? total / m.count : 0)}` });
  return { title: withUnit(`${num(b.to.x0, d)} a ${num(b.to.x1, d)}`, m.unit), lines };
}

/** The legend and the note of what was folded. */
function drawAround(ctx: CanvasRenderingContext2D, m: HistogramModel, s: HistogramSpec, g: Geometry, f: Frame, top: number) {
  const used = axisTitles(ctx, g.box, f.body, { xAxis: s.xAxis, yAxis: s.yAxis, x: s.xTitle, y: s.yTitle, xNumbers: true, yNumbers: true });
  if (s.series) legend(ctx, m.keys.toReversed().map((k) => ({ label: k, color: colorOf(m, k) })), f.body.x + 12 + used.left, top + 4, f.body.w - 24 - used.left - used.right);
  if (m.seriesCount > MAX_SERIES + 1 && detail(f) === "near") cornerNote(ctx, `${m.seriesCount - MAX_SERIES} series en «${OTHERS}»`, { body: { ...f.body, y: top, h: 20, w: f.body.w - used.right } });
}

function draw(ctx: CanvasRenderingContext2D, m: HistogramModel, s: HistogramSpec, f: Frame): boolean {
  const moving = m.bars.step(f.t, f.reduced);
  if (blank(ctx, m.missing, m.bars.size, f)) return false;
  const level = detail(f);
  const glidingX = m.x.step(f);
  const glidingY = m.y.step(f);
  const top = level === "far" ? farTitle(ctx, kind.title(s), f) : f.body.y;
  const g = geometry(m, s, f, top);
  const hover = level === "far" ? null : hoverOf(m, g, f.hover);
  if (level !== "far") drawAxes(ctx, s, g, f);
  ctx.save();
  ctx.beginPath();
  ctx.rect(g.box.x, g.box.y - 2, g.box.w, g.box.h + 4);
  ctx.clip();
  drawSegs(ctx, m, g, hover);
  drawMarker(ctx, m, s, g, f);
  ctx.restore();
  if (level !== "far") drawAround(ctx, m, s, g, f, top);
  const tip = hover && f.hover ? tipOf(m, hover) : null;
  if (tip && f.hover) tooltip(ctx, tip, f.hover, f.body);
  return moving || glidingX || glidingY;
}

export const kind: LiveKind<HistogramSpec, HistogramModel> = {
  id: "histogram",
  label: "Histograma",
  category: "Estado",
  description: "Cómo se reparten los valores de una columna: cuántas filas caen en cada tramo",
  sample: (step = 0) => ({
    reading: sampleReading(
      Array.from({ length: 400 }, (_, i) => {
        const bell = noise(i * 3 + step) + noise(i * 5 + 1 + step) + noise(i * 7 + 2);
        return { entrega: i, minutos: (38 + 9 * bell + (i % 9 === 0 ? 25 * Math.abs(noise(i)) : 0)).toFixed(1) };
      }),
    ),
    spec: { value: "minutos", series: null, label: "Tiempo de entrega", unit: "min", decimals: null, bins: "auto", marker: "median", cumulative: false, percent: false, ...AXES, xMin: null, xMax: null, yScale: "linear" as const, yMin: null, yMax: null },
  }),
  icon: "M2 13.5h12M3 13.5v-3h2v3M5.5 13.5v-6h2v6M8 13.5v-9.5h2v9.5M10.5 13.5v-5h2v5",
  roles: [
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "series", label: "Series (color)", type: "text", required: false },
  ],
  options: [
    choice("bins", "Tramos", [["auto", "Automáticos"], ["10", "Cerca de 10"], ["20", "Cerca de 20"], ["40", "Cerca de 40"]]),
    choice("marker", "Línea de referencia", [["median", "Mediana"], ["mean", "Media"], ["none", "Ninguna"]]),
    { id: "cumulative", label: "Acumular los tramos", type: "boolean" },
    { id: "percent", label: "Mostrar como porcentaje (valores de 0 a 1)", type: "boolean" },
    ...axesOptions,
    ...scaleOptions("xMin", "xMax", "yScale", "yMin", "yMax"),
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 480, h: 300 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit(m, s, f, p) {
    if (m.missing || !m.bars.size) return null;
    return hoverOf(m, geometry(m, s, f, f.body.y), p);
  },
  summary(m, s) {
    const name = `Histograma «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.stats || !m.peak) return `${name}: sin datos.`;
    const d = Math.max(1, m.decimals);
    const value = (v: number) => withUnit(num(v, d), m.unit);
    return `${name}: ${num(m.count)} valores de ${value(m.stats.min)} a ${value(m.stats.max)}; mediana ${value(m.stats.median)}, media ${value(m.stats.mean)}; el tramo más frecuente va de ${num(m.peak.x0, d)} a ${num(m.peak.x1, d)} con ${num(m.peak.count)} (${pct(m.peak.count / m.count)}).`;
  },
};
