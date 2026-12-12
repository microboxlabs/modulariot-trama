import { range } from "d3-array";
import { scaleBand, scaleLinear, type ScaleLinear } from "d3-scale";
import { stack, stackOffsetDiverging, stackOffsetExpand } from "d3-shape";
import { timeDay, timeMonday, timeMonth, timeYear, utcDay, utcMonday, utcMonth, utcYear } from "d3-time";
import { z } from "zod";
import { cellText, toNumber, toTime, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, OTHERS, withAlpha } from "./color";
import { cornerNote, farTitle, fit, font, legend, message, missingMessage, noise, sampleReading, tooltip, type Tip, type TipLine } from "./draw";
import { bucketLabel, compact, full, num, pct, periodLabel, tickText, withUnit, type Period } from "./format";
import { detail, Glide, Marks } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import { fold, MAX_SERIES } from "./stream";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  category: z.string().min(1),
  value: z.string().min(1),
  series: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  period: z.enum(["none", "day", "week", "month", "year"]).default("none"),
  mode: z.enum(["stacked", "grouped", "expand"]).default("stacked"),
  orientation: z.enum(["vertical", "horizontal"]).default("vertical"),
  sort: z.enum(["data", "value"]).default("data"),
  axis: z.enum(["start", "end"]).default("start"),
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
  missing: string | null;
}

const MAX_CATS = 60;
const MAX_BAND = 72;
const DAY = 86_400_000;
const SINGLE = "";
const field = (key: string) => `s:${key}`;

const INTERVALS = {
  local: { day: timeDay, week: timeMonday, month: timeMonth, year: timeYear },
  utc: { day: utcDay, week: utcMonday, month: utcMonth, year: utcYear },
};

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
    missing,
  };
}

/** The calendar unit that names times a typical `step` apart, or null to name them by clock time. */
function unitOf(times: number[]): Period | null {
  const sorted = [...new Set(times)].sort((a, b) => a - b);
  const steps = sorted.slice(1).map((t, i) => t - sorted[i]).sort((a, b) => a - b);
  const step = steps.length ? steps[steps.length >> 1] : DAY;
  if (step >= 300 * DAY) return "year";
  if (step >= 27 * DAY) return "month";
  return step >= DAY ? "day" : null;
}

/** Sums of value per category and series; categories in time order when they are dates, else as they come or biggest first. */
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
    const v = toNumber(row[s.value]);
    const t = times[i];
    if (v === null || (temporal && t === null)) return;
    const key = temporal ? floor(t!) : keyText(cells[i]);
    const series = s.series ? keyText(row[s.series]) : SINGLE;
    let at = byKey.get(key);
    if (!at) {
      at = new Map();
      byKey.set(key, at);
    }
    at.set(series, (at.get(series) ?? 0) + v);
  });
  const unit = s.period === "none" ? unitOf(known) : s.period;
  const step = known.length > 1 ? (Math.max(...known) - Math.min(...known)) / (byKey.size - 1 || 1) : 60_000;
  const cats = [...byKey].map(([key, values]): Cat => {
    const total = [...values.values()].reduce((a, v) => a + v, 0);
    if (typeof key === "string") return { key, label: key, title: key, values, total };
    const label = unit ? periodLabel(key, unit, utc) : bucketLabel(key, step);
    return { key: String(key), label, title: unit ? periodLabel(key, unit, utc, true) : full(new Date(key)).trim(), values, total };
  });
  if (temporal) cats.sort((a, b) => Number(a.key) - Number(b.key));
  else if (s.sort === "value") cats.sort((a, b) => b.total - a.total || a.key.localeCompare(b.key, "es"));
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
  for (const k of kept) m.colors.slot(k);
  m.bars.set(cats.map((c, i) => [c.key, { i, ...Object.fromEntries(kept.map((k) => [field(k), c.values.get(k)!])) }] as const), t);
  m.keys = kept;
  m.cats = cats;
  m.temporal = temporal;
  m.catCount = all.length;
  m.seriesCount = folded.count;
  m.total = all.reduce((a, c) => a + c.total, 0);
  m.biggest = all.reduce<Cat | null>((a, c) => (a && a.total >= c.total ? a : c), null);
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  const [lo, hi] = extent(cats, s.mode);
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
  scale: ScaleLinear<number, number>;
}

function boxOf(m: BarsModel, s: BarsSpec, f: Frame, top: number): Box {
  const end = f.body.y + f.body.h;
  if (detail(f) === "far") {
    const side = Math.max(10, f.h * 0.06);
    return { x: f.body.x + side, y: top + 4, w: Math.max(10, f.body.w - side * 2), h: Math.max(10, end - side - top - 4) };
  }
  const vertical = s.orientation === "vertical";
  const far = s.axis === "end";
  // The value axis takes 44 beside vertical bars and 24 above or below horizontal ones.
  const y = top + (s.series ? 24 : 10) + (far && !vertical ? 16 : 0);
  const chars = m.cats.reduce((a, c) => Math.max(a, c.label.length), 0);
  const names = Math.min(f.body.w * 0.32, chars * 7 + 8) + 12;
  const left = vertical ? (far ? 16 : 44) : names;
  const right = vertical && far ? 44 : 16;
  const bottom = far && !vertical ? 10 : 24;
  return { x: f.body.x + left, y, w: Math.max(10, f.body.w - left - right), h: Math.max(10, end - bottom - y) };
}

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
  const scale = scaleLinear().domain([m.v.lo, m.v.hi]).range(vertical ? [box.y + box.h, box.y] : [box.x, box.x + box.w]);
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
  return { box, vertical, segs, at: (i) => band(0)! + i * band.step(), step: band.step(), thick, scale };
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
  const { box, scale } = g;
  ctx.font = font(10.5);
  ctx.lineWidth = f.px;
  const far = s.axis === "end";
  ctx.textAlign = g.vertical ? (far ? "left" : "right") : "center";
  ctx.textBaseline = g.vertical ? "middle" : far ? "bottom" : "top";
  const ticks = scale.ticks(4);
  for (const v of ticks) {
    const at = Math.round(scale(v) / f.px) * f.px;
    ctx.strokeStyle = `rgba(${THEME.strokeRgb},${v === 0 ? 0.3 : 0.06})`;
    ctx.beginPath();
    if (g.vertical) {
      ctx.moveTo(box.x, at);
      ctx.lineTo(box.x + box.w, at);
    } else {
      ctx.moveTo(at, box.y);
      ctx.lineTo(at, box.y + box.h);
    }
    ctx.stroke();
    ctx.fillStyle = THEME.faint;
    const text = s.mode === "expand" ? `${num(v * 100)} %` : tickText(v, ticks);
    if (g.vertical) ctx.fillText(text, far ? box.x + box.w + 6 : box.x - 6, at);
    else ctx.fillText(text, at, far ? box.y - 6 : box.y + box.h + 6);
  }
  ctx.textAlign = "left";
}

/** Category names along the axis; every n-th when they would run into each other. */
function drawLabels(ctx: CanvasRenderingContext2D, m: BarsModel, g: Geometry) {
  const { box } = g;
  ctx.font = font(10.5);
  ctx.fillStyle = THEME.faint;
  const widest = g.vertical ? m.cats.reduce((a, c) => Math.max(a, ctx.measureText(c.label).width), 0) : 12;
  const every = Math.max(1, Math.ceil((widest + (g.vertical ? 10 : 0)) / g.step));
  ctx.textAlign = g.vertical ? "center" : "right";
  ctx.textBaseline = g.vertical ? "top" : "middle";
  m.cats.forEach((c, i) => {
    if ((m.cats.length - 1 - i) % every) return;
    const mid = g.at(i) + (g.step * 0.78) / 2;
    if (g.vertical) ctx.fillText(c.label, mid, box.y + box.h + 6);
    else ctx.fillText(fit(ctx, c.label, box.x - 20), box.x - 8, mid);
  });
  ctx.textAlign = "left";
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
    const text = compact(c.total, m.decimals);
    if (g.vertical ? ctx.measureText(text).width > g.step - 2 : g.step < 11) return;
    const top = [...c.values.values()].reduce((a, v) => (v > 0 ? a + v : a), 0);
    const mid = g.at(i) + (g.step * 0.78) / 2;
    if (g.vertical) ctx.fillText(text, mid, g.scale(top) - 3);
    else ctx.fillText(text, g.scale(top) + 5, mid);
  });
  ctx.textAlign = "left";
}

function tipOf(m: BarsModel, s: BarsSpec, h: Hover): Tip | null {
  const cat = m.cats.find((c) => c.key === h.cat);
  if (!cat) return null;
  const value = (v: number) => withUnit(num(v, m.decimals), s.unit);
  if (m.keys.length === 1 && m.keys[0] === SINGLE) return { title: cat.title, lines: [{ label: kind.title(s), value: value(cat.total), color: colorOf(m, SINGLE) }] };
  const share = (v: number) => (cat.total ? ` · ${pct(v / cat.total)}` : "");
  const lines: TipLine[] = m.keys.toReversed().map((k) => ({ label: k, value: value(cat.values.get(k) ?? 0) + share(cat.values.get(k) ?? 0), color: colorOf(m, k) }));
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
  drawLabels(ctx, m, g);
  if (s.series) legend(ctx, m.keys.toReversed().map((k) => ({ label: k, color: colorOf(m, k) })), f.body.x + 12, top + 4, f.body.w - 24);
  const text = note(m);
  if (text && detail(f) === "near") cornerNote(ctx, text, { body: { ...f.body, y: top, h: 20 } });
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
  if (level === "near" && s.mode === "stacked") drawTotals(ctx, m, g);
  ctx.restore();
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
    return { reading: sampleReading(rows), spec: { category: "mes", value: "ventas", series: "canal", label: "Ventas por mes", unit: "", decimals: null, period: "month", mode: "stacked", orientation: "vertical", sort: "data", axis: "start" } };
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
        { value: "year", label: "Año" },
      ],
    },
    { id: "orientation", label: "Dirección", type: "choice", choices: [{ value: "vertical", label: "Verticales" }, { value: "horizontal", label: "Horizontales" }] },
    { id: "sort", label: "Orden de las categorías", type: "choice", choices: [{ value: "data", label: "Como llegan" }, { value: "value", label: "Mayor primero" }] },
    { id: "axis", label: "Eje de valores", type: "choice", choices: [{ value: "start", label: "Abajo o a la izquierda" }, { value: "end", label: "Arriba o a la derecha" }] },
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
    const value = (v: number) => withUnit(num(v, m.decimals), s.unit);
    const biggest = m.biggest!;
    const last = m.cats.at(-1)!;
    const series = s.series ? `, ${m.seriesCount} series` : "";
    const latest = m.temporal ? `; último ${last.title} ${value(last.total)}` : "";
    return `${name}: ${m.catCount} barras${series}; total ${value(m.total)}; mayor ${biggest.title} ${value(biggest.total)}${latest}.`;
  },
};
