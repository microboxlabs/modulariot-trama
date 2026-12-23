import { bisector, extent, group } from "d3-array";
import { scaleLinear, scaleTime, type ScaleTime } from "d3-scale";
import { line } from "d3-shape";
import { z } from "zod";
import { cellText, datesOnly, decimalsOf, formatNumber, formatTime, toNumber, toTime, type Reading } from "../../live/data";
import { clamp, easeOutCubic } from "../motion";
import { THEME } from "../../theme";
import { AXES, axesOptions, axesShape, axisTitles, declaredY, numberAxis, numberDomain, numberScale, plotBox as boxIn, scaleOptions, scalesShape, tickAt, titleRoom, valueRoom, type NumberScale, type TitleRoom } from "./axes";
import { KeyColors } from "./color";
import { fit, font, legend, message, sampleRows, sparkline, tooltip, type TipLine, missingMessage } from "./draw";
import { FLOW_MAX_S, Glide } from "./marks";
import { dateOnly, withUnit } from "./format";
import type { Frame, LiveKind } from "./types";

const hourMinute = new Intl.DateTimeFormat("es", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const withSeconds = new Intl.DateTimeFormat("es", { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const dayMonth = new Intl.DateTimeFormat("es", { day: "numeric", month: "short" });
const monthOnly = new Intl.DateTimeFormat("es", { month: "short" });
const LONG_SPAN_MS = 200 * 86_400_000;

/** Axis label: the date at midnight, seconds only when the tick has them. Over long spans, month starts
 *  read as the month, January and the first tick also give the year. */
export function tickLabel(d: Date, spanMs = 0, first = false): string {
  if (d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0) {
    if (spanMs < LONG_SPAN_MS || d.getDate() !== 1) return dayMonth.format(d);
    if (d.getMonth() === 0) return String(d.getFullYear());
    return first ? `${monthOnly.format(d)} ${d.getFullYear()}` : monthOnly.format(d);
  }
  return d.getSeconds() ? withSeconds.format(d) : hourMinute.format(d);
}

const spec = z.strictObject({
  time: z.string().min(1),
  value: z.string().min(1),
  series: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  ...axesShape,
  yScale: scalesShape.yScale,
  yMin: scalesShape.yMin,
  yMax: scalesShape.yMax,
});

export type TimeSeriesSpec = z.output<typeof spec>;

interface Point {
  t: number;
  v: number | null;
  /** Seconds when the point arrived; -Infinity for points of the first reading. */
  born: number;
  /** Value the point grows from while it enters. */
  from: number;
}

interface Series {
  key: string;
  points: Point[];
  /** Time step above which the line breaks. */
  gap: number;
}

export interface TimeSeriesModel {
  /** In the order each series first appears in the reading. */
  series: Series[];
  colors: KeyColors;
  x: Glide;
  y: Glide;
  decimals: number;
  /** The time column holds dates without a time of day. */
  dates: boolean;
  missing: string | null;
  rows: number;
  /** Seconds when the latest reading came. */
  readAt: number;
  /** Seconds when the latest points started to enter. */
  enteredAt: number;
}

const ENTER_S = 0.5;

const timeText = (t: number, m: TimeSeriesModel) => (m.dates ? dateOnly(new Date(t)) : formatTime(t));
const PAD = { left: 40, top: 6 };
const byTime = bisector((p: Point) => p.t).left;

function median(xs: number[]): number {
  if (!xs.length) return Infinity;
  const s = xs.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

function groups(r: Reading, s: TimeSeriesSpec): Map<string, { t: number; v: number | null }[]> {
  const out = new Map<string, Map<number, number | null>>();
  for (const row of r.rows) {
    const t = toTime(row[s.time]);
    if (t === null) continue;
    const key = s.series ? cellText(row[s.series]) || "—" : "";
    const g = out.get(key) ?? new Map<number, number | null>();
    out.set(key, g);
    const v = toNumber(row[s.value]);
    // A log axis has no place for zero or less: the point is a gap in the line.
    g.set(t, s.yScale === "log" && v !== null && v <= 0 ? null : v);
  }
  return new Map([...out].map(([k, g]) => [k, [...g].map(([t, v]) => ({ t, v })).sort((a, b) => a.t - b.t)]));
}

/** The height of a series at `t` on the line between its two neighbouring points; null outside its range or next to a gap. */
function heightAt(points: Point[], t: number): number | null {
  const i = byTime(points, t);
  const p = points[i - 1];
  const q = points[i];
  if (!p || !q || p.v === null || q.v === null) return null;
  return p.v + ((q.v - p.v) * (t - p.t)) / (q.t - p.t);
}

/** A point the last reading did not have: after its last point it grows from `carry`, inside its range from the old line. */
function arrival(p: { t: number; v: number | null }, before: Series | undefined, now: number, carry: number): Point {
  if (!before) return { ...p, born: -Infinity, from: carry };
  if (p.t > (before.points.at(-1)?.t ?? Infinity)) return { ...p, born: now, from: carry };
  const from = heightAt(before.points, p.t);
  return { ...p, born: from === null ? -Infinity : now, from: from ?? carry };
}

function pointsOf(raw: { t: number; v: number | null }[], before: Series | undefined, now: number): Point[] {
  const known = new Map(before?.points.map((p) => [p.t, p]) ?? []);
  let carry = raw.find((p) => p.v !== null)?.v ?? 0;
  return raw.map((p) => {
    const seen = known.get(p.t);
    const point: Point = seen ? { ...seen, v: p.v } : arrival(p, before, now, carry);
    if (p.v !== null) carry = p.v;
    return point;
  });
}

/** The points of the last reading before `first`, back to one past the axis start `lo`, kept while the axis scrolls past them. */
function tailOf(before: Series | undefined, first: number, lo: number): Point[] {
  const older = before?.points.filter((p) => p.t < first) ?? [];
  return older.slice(Math.max(0, older.findLastIndex((p) => p.t < lo)));
}

function seriesOf(r: Reading, s: TimeSeriesSpec, live: TimeSeriesModel | null, now: number): { series: Series[]; own: Point[] } {
  const old = new Map(live?.series.map((x) => [x.key, x]) ?? []);
  const series: Series[] = [];
  const own: Point[] = [];
  for (const [key, raw] of groups(r, s)) {
    const before = old.get(key);
    const fresh = pointsOf(raw, before, now);
    own.push(...fresh);
    const tail = live && Number.isFinite(now) ? tailOf(before, fresh[0].t, live.x.lo) : [];
    const points = [...tail, ...fresh];
    const steps = points.slice(1).map((p, i) => p.t - points[i].t);
    series.push({ key, points, gap: 3 * median(steps) });
  }
  return { series, own };
}

/** Brand ink for a single series; otherwise the colour the series keeps across readings. */
const colorOf = (m: TimeSeriesModel, key: string) => (m.series.length <= 1 ? THEME.brandInk : m.colors.color(key));

function update(prev: TimeSeriesModel | null, r: Reading, s: TimeSeriesSpec, now: number): TimeSeriesModel {
  const missing = [s.time, s.value, s.series].find((c) => c && !r.columns.includes(c));
  if (missing) {
    return { series: [], colors: new KeyColors(), x: new Glide(0, 1), y: new Glide(0, 1), decimals: 0, dates: false, missing, rows: r.rows.length, readAt: now, enteredAt: -Infinity };
  }
  const live = prev && !prev.missing ? prev : null;
  let decimals = 0;
  for (const row of r.rows.slice(-50)) decimals = Math.max(decimals, decimalsOf(row[s.value]));
  const { series, own } = seriesOf(r, s, live, now);
  let [tlo, thi] = extent(own, (p) => p.t) as [number | undefined, number | undefined];
  if (tlo === undefined || thi === undefined) tlo = thi = Date.now();
  if (tlo === thi) { tlo -= 30_000; thi += 30_000; }
  let [vlo, vhi] = extent(own, (p) => p.v ?? undefined) as [number | undefined, number | undefined];
  if (vlo === undefined || vhi === undefined) { vlo = 0; vhi = 1; }
  if (vlo === vhi) { vlo -= 1; vhi += 1; }
  const nice = scaleLinear().domain([vlo, vhi]).nice(4).domain() as [number, number];
  const [ylo, yhi] = numberDomain(declaredY(s), nice, own.flatMap((p) => p.v ?? []));
  const x = live?.x ?? new Glide(tlo, thi);
  const y = live?.y ?? new Glide(ylo, yhi);
  const since = live && Number.isFinite(now) ? now - live.readAt : null;
  const snap = !live?.series.length || since === null;
  const advanced = tlo > x.tlo && thi > x.thi;
  x.to(tlo, thi, snap, advanced ? Math.min(since ?? 0, FLOW_MAX_S) : 0);
  y.to(ylo, yhi, snap);
  const entered = Number.isFinite(now) && own.some((p) => p.born === now);
  const colors = live?.colors ?? new KeyColors();
  colors.keep(series.map((sr) => sr.key));
  return { series, colors, x, y, decimals, dates: datesOnly(r.rows, s.time), missing: null, rows: r.rows.length, readAt: now, enteredAt: entered ? now : (live?.enteredAt ?? -Infinity) };
}

const shown = (p: Point, f: Frame) => {
  if (p.v === null) return null;
  const k = f.reduced ? 1 : clamp((f.t - p.born) / ENTER_S, 0, 1);
  return k >= 1 ? p.v : p.from + (p.v - p.from) * easeOutCubic(k);
};

/** The lowest and highest point among those of one pixel column, in time order. */
function extremes(bucket: Point[]): Point[] {
  let min: Point | null = null;
  let max: Point | null = null;
  for (const p of bucket) {
    if (p.v === null) continue;
    if (!min || p.v < min.v!) min = p;
    if (!max || p.v > max.v!) max = p;
  }
  if (!min || !max) return bucket.slice(0, 1);
  if (min === max) return [min];
  return min.t < max.t ? [min, max] : [max, min];
}

/** Points to draw in [lo, hi] plus one on each side, reduced to a min and a max per pixel column when dense. */
function visible(points: Point[], lo: number, hi: number, columns: number): Point[] {
  const a = Math.max(0, byTime(points, lo) - 1);
  const b = Math.min(points.length, byTime(points, hi) + 1);
  const slice = points.slice(a, b);
  if (slice.length <= columns * 2) return slice;
  const span = (hi - lo) / columns || 1;
  return Array.from(group(slice, (p) => Math.floor((p.t - lo) / span)).values()).flatMap(extremes);
}

/** "key" plus `sep`, or nothing for the unnamed series. */
const keyed = (key: string, sep: string) => (key ? key + sep : "");

const valueText = (v: number, m: TimeSeriesModel, s: TimeSeriesSpec) => withUnit(formatNumber(v, m.decimals), s.unit);

function lastValue(m: TimeSeriesModel): { v: number; t: number; key: string } | null {
  for (const x of m.series) {
    for (let i = x.points.length - 1; i >= 0; i--) {
      const p = x.points[i];
      if (p.v !== null) return { v: p.v, t: p.t, key: x.key };
    }
  }
  return null;
}

function plotBox(f: Frame, legend: boolean, s: TimeSeriesSpec, m: TimeSeriesModel) {
  const b = f.body;
  const top = b.y + Math.max(PAD.top + (legend ? 16 : 0), titleRoom(s));
  return boxIn({ x: b.x, y: top, w: b.w, h: b.y + b.h - top }, s, s.yScale === "log" ? PAD.left : valueRoom(m.y.lo, m.y.hi, PAD.left));
}

function drawFar(ctx: CanvasRenderingContext2D, m: TimeSeriesModel, s: TimeSeriesSpec, f: Frame) {
  const pad = Math.max(10, f.h * 0.08);
  const last = lastValue(m);
  const labelSize = clamp(f.h * 0.11, 10, 40);
  ctx.font = font(labelSize, 600);
  ctx.fillStyle = THEME.muted;
  ctx.textBaseline = "top";
  ctx.fillText(fit(ctx, kind.title(s), f.w - pad * 2 - labelSize), pad, pad);
  // With several series one big number would not say whose it is.
  const single = m.series.length <= 1;
  if (single) {
    const size = clamp(Math.min(f.h * 0.3, f.w * 0.15), 12, 160);
    ctx.font = font(size, 650);
    ctx.fillStyle = THEME.ink;
    ctx.fillText(fit(ctx, last ? valueText(last.v, m, s) : "—", f.w - pad * 2), pad, pad + labelSize * 1.3);
  }
  const top = single ? f.h * 0.62 : pad + labelSize * 1.8;
  const box = { x: pad, y: top, w: f.w - pad * 2, h: f.h - pad - top };
  m.series.forEach((x) => {
    const pts = visible(x.points, m.x.tlo, m.x.thi, 60);
    sparkline(ctx, pts.map((p) => shown(p, f)), box, colorOf(m, x.key), Math.max(1.5, 2 * f.px));
  });
}

function hovered(m: TimeSeriesModel, s: TimeSeriesSpec, f: Frame) {
  if (!f.hover || f.lod !== "near") return null;
  const box = plotBox(f, m.series.length > 1, s, m);
  const { x: hx, y: hy } = f.hover;
  if (hx < box.x || hx > box.x + box.w || hy < box.y || hy > box.y + box.h) return null;
  const x = scaleTime().domain([m.x.lo, m.x.hi]).range([box.x, box.x + box.w]);
  const at = x.invert(hx).getTime();
  let best: Point | null = null;
  for (const sr of m.series) {
    const i = byTime(sr.points, at);
    for (const p of [sr.points[i - 1], sr.points[i]]) {
      if (p && (!best || Math.abs(p.t - at) < Math.abs(best.t - at))) best = p;
    }
  }
  if (!best) return null;
  const t = best.t;
  const values = m.series.map((sr) => ({ key: sr.key, color: colorOf(m, sr.key), p: sr.points.find((p) => p.t === t) ?? null }));
  return { t, values, box, x };
}

type Scales = { box: { x: number; y: number; w: number; h: number }; x: ScaleTime<number, number>; y: NumberScale };

function scalesOf(m: TimeSeriesModel, s: TimeSeriesSpec, f: Frame): Scales {
  const box = plotBox(f, m.series.length > 1, s, m);
  return {
    box,
    x: scaleTime().domain([m.x.lo, m.x.hi]).range([box.x, box.x + box.w]),
    y: numberScale(s.yScale, m.y.lo, m.y.hi, [box.y + box.h, box.y]),
  };
}

function drawAxes(ctx: CanvasRenderingContext2D, m: TimeSeriesModel, s: TimeSeriesSpec, { box, x, y }: Scales, px: number) {
  numberAxis(ctx, y, { side: s.yAxis, box, px });
  const midnight = (d: Date) => d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0 && d.getMilliseconds() === 0;
  const span = m.x.hi - m.x.lo;
  const ticks = x.ticks(Math.max(2, Math.floor(box.w / 90))).filter((d) => !m.dates || midnight(d));
  for (const [i, tk] of ticks.entries()) {
    const text = tickLabel(tk, span, i === 0);
    const half = ctx.measureText(text).width / 2;
    ctx.fillText(text, ...tickAt(ctx, box, s.xAxis, clamp(x(tk), box.x + half, box.x + box.w + 12 - half)));
  }
  ctx.textAlign = "left";
}

function drawLegend(ctx: CanvasRenderingContext2D, m: TimeSeriesModel, box: Scales["box"], f: Frame, used: TitleRoom) {
  const x = Math.max(box.x, f.body.x + 12 + used.left);
  const end = Math.min(box.x + box.w, f.body.x + f.body.w - used.right);
  legend(ctx, m.series.map((sr) => ({ label: sr.key, color: colorOf(m, sr.key) })), x, f.body.y + PAD.top - 1.5, end - x);
}

/** Points with a null between two that are further apart than `gap`, so the line breaks there. */
function withBreaks(pts: Point[], gap: number): (Point | null)[] {
  const out: (Point | null)[] = [];
  pts.forEach((p, j) => {
    if (j > 0 && p.t - pts[j - 1].t > gap) out.push(null);
    out.push(p);
  });
  return out;
}

function drawSeries(ctx: CanvasRenderingContext2D, m: TimeSeriesModel, sr: Series, color: string, { x, y }: Scales, f: Frame, columns: number) {
  const pts = visible(sr.points, m.x.lo, m.x.hi, columns);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineWidth = 1.75 * Math.min(1.5, Math.max(0.75, f.px));
  ctx.lineJoin = "round";
  const endDot = (p: Point, r: number) => {
    ctx.beginPath();
    ctx.arc(x(p.t), y(shown(p, f)!), r, 0, Math.PI * 2);
    ctx.fill();
  };
  if (pts.length === 1 && pts[0].v !== null) {
    endDot(pts[0], 3);
    return;
  }
  const gap = Math.max(sr.gap, (2.5 * (m.x.hi - m.x.lo)) / columns);
  ctx.beginPath();
  line<Point | null>()
    .defined((p) => p !== null && p.v !== null)
    .x((p) => x(p!.t))
    .y((p) => y(shown(p!, f)!))
    .context(ctx)(withBreaks(pts, gap));
  ctx.stroke();
  const end = pts.findLast((p) => p.v !== null);
  if (end) endDot(end, 2.75);
}

function drawHover(ctx: CanvasRenderingContext2D, m: TimeSeriesModel, s: TimeSeriesSpec, { box, y }: Scales, f: Frame) {
  const h = hovered(m, s, f);
  if (!h) return;
  const cx = h.x(h.t);
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.3)`;
  ctx.lineWidth = f.px;
  ctx.beginPath();
  ctx.moveTo(cx, box.y);
  ctx.lineTo(cx, box.y + box.h);
  ctx.stroke();
  const lines: TipLine[] = [];
  for (const v of h.values) {
    const value = v.p?.v ?? null;
    if (value === null) continue;
    ctx.fillStyle = v.color;
    ctx.beginPath();
    ctx.arc(cx, y(value), 3.5, 0, Math.PI * 2);
    ctx.fill();
    lines.push({ label: v.key || undefined, value: valueText(value, m, s), color: m.series.length > 1 ? v.color : undefined });
  }
  tooltip(ctx, { title: timeText(h.t, m), lines }, { x: cx, y: f.hover!.y }, box);
}

function drawNear(ctx: CanvasRenderingContext2D, m: TimeSeriesModel, s: TimeSeriesSpec, f: Frame) {
  const sc = scalesOf(m, s, f);
  drawAxes(ctx, m, s, sc, f.px);
  const used = axisTitles(ctx, sc.box, f.body, { xAxis: s.xAxis, yAxis: s.yAxis, x: s.xTitle, y: s.yTitle, yNumbers: true });
  if (m.series.length > 1) drawLegend(ctx, m, sc.box, f, used);
  ctx.save();
  ctx.beginPath();
  ctx.rect(sc.box.x, sc.box.y - 4, sc.box.w + 4, sc.box.h + 8);
  ctx.clip();
  const columns = Math.max(16, Math.floor(sc.box.w / f.px));
  m.series.forEach((sr) => drawSeries(ctx, m, sr, colorOf(m, sr.key), sc, f, columns));
  ctx.restore();
  drawHover(ctx, m, s, sc, f);
}

function draw(ctx: CanvasRenderingContext2D, m: TimeSeriesModel, s: TimeSeriesSpec, f: Frame): boolean {
  if (m.missing) {
    missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.series.length) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h, f.lod === "far" ? clamp(f.h * 0.12, 12, 40) : 12);
    return false;
  }
  const movingX = m.x.step(f);
  const moving = m.y.step(f) || movingX;
  const entering = !f.reduced && f.t - m.enteredAt < ENTER_S;
  if (f.lod === "far") drawFar(ctx, m, s, f);
  else drawNear(ctx, m, s, f);
  return moving || entering;
}

export const kind: LiveKind<TimeSeriesSpec, TimeSeriesModel> = {
  id: "timeseries",
  label: "Serie de tiempo",
  category: "Tiempo",
  description: "Líneas en el tiempo, una por serie",
  sample: () => ({
    reading: sampleRows(40, (i) => 21 + 2.5 * Math.sin(i / 5) + 0.8 * Math.sin(i * 1.7)),
    spec: { time: "ts", value: "valor", series: null, label: "Temperatura", unit: "°C", ...AXES, yScale: "linear" as const, yMin: null, yMax: null },
  }),
  icon: "M2 12.5 5.5 8l3 2.5L14 3.5M2 14.5h12",
  roles: [
    { id: "time", label: "Tiempo", type: "time", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "series", label: "Series", type: "text", required: false },
  ],
  options: [...axesOptions, ...scaleOptions("yScale", "yMin", "yMax")],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 420, h: 240 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit(m, s, f, p) {
    const h = hovered(m, s, { ...f, hover: p });
    return h ? String(h.t) : null;
  },
  summary(m, s) {
    const name = `Serie de tiempo «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    const points = m.series.reduce((n, sr) => n + sr.points.filter((p) => p.t >= m.x.tlo).length, 0);
    if (!points) return `${name}: sin datos.`;
    const shownAt = m.series.flatMap((sr) => sr.points.filter((p) => p.t >= m.x.tlo).map((p) => p.t));
    const [lo, hi] = m.dates ? [Math.min(...shownAt), Math.max(...shownAt)] : [m.x.tlo, m.x.thi];
    const range = `de ${timeText(lo, m)} a ${timeText(hi, m)}`;
    const lasts = m.series.slice(0, 3).flatMap((sr) => {
      const p = [...sr.points].reverse().find((q) => q.v !== null);
      return p ? [keyed(sr.key, " ") + valueText(p.v!, m, s)] : [];
    });
    const more = m.series.length > 3 ? ` y ${m.series.length - 3} series más` : "";
    const count = m.series.length > 1 ? `${m.series.length} series, ` : "";
    return `${name}: ${count}${points} puntos ${range}; último ${lasts.join(", ")}${more}.`;
  },
};
