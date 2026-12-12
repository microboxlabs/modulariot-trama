import { bin, max, mean, median, min } from "d3-array";
import { scaleLinear, type ScaleLinear } from "d3-scale";
import { stack } from "d3-shape";
import { z } from "zod";
import { toNumber, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, OTHERS, withAlpha } from "./color";
import { cornerNote, farTitle, font, legend, message, missingMessage, noise, sampleReading, tooltip, type Tip, type TipLine } from "./draw";
import { num, pct, tickText, withUnit } from "./format";
import { detail, Glide, Marks } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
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
    missing,
  };
}

function update(prev: HistogramModel | null, r: Reading, s: HistogramSpec, t: number): HistogramModel {
  const missing = missingColumn(r, [s.value, s.series]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const rows: { v: number; series: string }[] = [];
  for (const row of r.rows) {
    const v = toNumber(row[s.value]);
    if (v !== null) rows.push({ v, series: s.series ? keyText(row[s.series]) : SINGLE });
  }
  const folded = fold(new Map(rows.map((d, i) => [i, new Map([[d.series, 1]])])));
  const keys = [...new Set(folded.kept)];
  const names = new Set(keys);
  for (const k of keys) m.colors.slot(k);
  const binner = bin<{ v: number; series: string }, number>().value((d) => d.v);
  if (s.bins !== "auto") binner.thresholds(Number(s.bins));
  const bins = binner(rows).filter((b) => b.x0 !== undefined && b.x1 !== undefined && b.x1 > b.x0);
  const single = rows.length && !bins.length ? [{ x0: rows[0].v - 0.5, x1: rows[0].v + 0.5, items: rows }] : bins.map((b) => ({ x0: b.x0!, x1: b.x1!, items: [...b] }));
  m.bars.set(
    single.map((b, i) => {
      const counts = Object.fromEntries(keys.map((k) => [field(k), 0]));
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
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  const snap = !prev || !!prev.missing || !Number.isFinite(t);
  m.x.to(single[0]?.x0 ?? 0, single.at(-1)?.x1 ?? 1, snap);
  m.y.to(0, (m.peak?.count ?? 1) * 1.08, snap);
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
  sy: ScaleLinear<number, number>;
}

function geometry(m: HistogramModel, s: HistogramSpec, f: Frame, top: number): Geometry {
  const end = f.body.y + f.body.h;
  const far = detail(f) === "far";
  const side = Math.max(10, f.h * 0.06);
  const head = s.series ? 24 : 12;
  const y = top + (far ? 4 : head);
  const box = far
    ? { x: f.body.x + side, y, w: Math.max(10, f.body.w - side * 2), h: Math.max(10, end - side - y) }
    : { x: f.body.x + 44, y, w: Math.max(10, f.body.w - 60), h: Math.max(10, end - 24 - y) };
  const sx = scaleLinear().domain([m.x.lo, m.x.hi]).range([box.x, box.x + box.w]);
  const sy = scaleLinear().domain([m.y.lo, m.y.hi]).range([box.y + box.h, box.y]);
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

function drawAxes(ctx: CanvasRenderingContext2D, g: Geometry, f: Frame) {
  const { box } = g;
  ctx.font = font(10.5);
  ctx.lineWidth = f.px;
  ctx.fillStyle = THEME.faint;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const yTicks = g.sy.ticks(4).filter(Number.isInteger);
  for (const v of yTicks) {
    const at = Math.round(g.sy(v) / f.px) * f.px;
    ctx.strokeStyle = `rgba(${THEME.strokeRgb},${v === 0 ? 0.3 : 0.06})`;
    ctx.beginPath();
    ctx.moveTo(box.x, at);
    ctx.lineTo(box.x + box.w, at);
    ctx.stroke();
    ctx.fillText(tickText(v, yTicks), box.x - 6, at);
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const xTicks = g.sx.ticks(Math.max(2, Math.floor(box.w / 80)));
  for (const v of xTicks) ctx.fillText(tickText(v, xTicks), g.sx(v), box.y + box.h + 6);
  ctx.textAlign = "left";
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
  const text = `${s.marker === "mean" ? "Media" : "Mediana"} ${withUnit(num(m.stats[s.marker], Math.max(1, m.decimals)), s.unit)}`;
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

function tipOf(m: HistogramModel, s: HistogramSpec, key: string): Tip | null {
  const b = m.bars.get(key);
  if (!b) return null;
  const d = Math.max(1, m.decimals);
  const total = m.keys.reduce((a, k) => a + b.to[field(k)], 0);
  const lines: TipLine[] = m.keys.length > 1 ? m.keys.toReversed().map((k) => ({ label: k, value: num(b.to[field(k)]), color: colorOf(m, k) })) : [];
  lines.push({ label: "Filas", value: `${num(total)} · ${pct(m.count ? total / m.count : 0)}` });
  return { title: withUnit(`${num(b.to.x0, d)} a ${num(b.to.x1, d)}`, s.unit), lines };
}

/** The legend and the note of what was folded. */
function drawAround(ctx: CanvasRenderingContext2D, m: HistogramModel, s: HistogramSpec, f: Frame, top: number) {
  if (s.series) legend(ctx, m.keys.toReversed().map((k) => ({ label: k, color: colorOf(m, k) })), f.body.x + 12, top + 4, f.body.w - 24);
  if (m.seriesCount > MAX_SERIES + 1 && detail(f) === "near") cornerNote(ctx, `${m.seriesCount - MAX_SERIES} series en «${OTHERS}»`, { body: { ...f.body, y: top, h: 20 } });
}

function draw(ctx: CanvasRenderingContext2D, m: HistogramModel, s: HistogramSpec, f: Frame): boolean {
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
  const glidingX = m.x.step(f);
  const glidingY = m.y.step(f);
  const top = level === "far" ? farTitle(ctx, kind.title(s), f) : f.body.y;
  const g = geometry(m, s, f, top);
  const hover = level === "far" ? null : hoverOf(m, g, f.hover);
  if (level !== "far") drawAxes(ctx, g, f);
  ctx.save();
  ctx.beginPath();
  ctx.rect(g.box.x, g.box.y - 2, g.box.w, g.box.h + 4);
  ctx.clip();
  drawSegs(ctx, m, g, hover);
  drawMarker(ctx, m, s, g, f);
  ctx.restore();
  if (level !== "far") drawAround(ctx, m, s, f, top);
  const tip = hover && f.hover ? tipOf(m, s, hover) : null;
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
    spec: { value: "minutos", series: null, label: "Tiempo de entrega", unit: "min", decimals: null, bins: "auto", marker: "median" },
  }),
  icon: "M2 13.5h12M3 13.5v-3h2v3M5.5 13.5v-6h2v6M8 13.5v-9.5h2v9.5M10.5 13.5v-5h2v5",
  roles: [
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "series", label: "Series (color)", type: "text", required: false },
  ],
  options: [
    {
      id: "bins",
      label: "Tramos",
      type: "choice",
      choices: [
        { value: "auto", label: "Automáticos" },
        { value: "10", label: "Cerca de 10" },
        { value: "20", label: "Cerca de 20" },
        { value: "40", label: "Cerca de 40" },
      ],
    },
    {
      id: "marker",
      label: "Línea de referencia",
      type: "choice",
      choices: [
        { value: "median", label: "Mediana" },
        { value: "mean", label: "Media" },
        { value: "none", label: "Ninguna" },
      ],
    },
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
    const value = (v: number) => withUnit(num(v, d), s.unit);
    return `${name}: ${num(m.count)} valores de ${value(m.stats.min)} a ${value(m.stats.max)}; mediana ${value(m.stats.median)}, media ${value(m.stats.mean)}; el tramo más frecuente va de ${num(m.peak.x0, d)} a ${num(m.peak.x1, d)} con ${num(m.peak.count)} (${pct(m.peak.count / m.count)}).`;
  },
};
