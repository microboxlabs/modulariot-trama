import { toNumber, toTime, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { diverging, sequential } from "./color";
import { farTitle, fit, font, haloText, message, noise, sampleReading, tooltip } from "./draw";
import { compact, full, num, withUnit } from "./format";
import { info, type HorizonSpec } from "./horizon.info";
import { timeAxis } from "./timeaxis";
import { detail, Glide, Marks } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

export const MAX_SERIES = 60;
export const MAX_POINTS = 600;

type Point = readonly [t: number, v: number];

interface Lane {
  key: string;
  points: Point[];
  last: Point | null;
}

type LaneV = { y: number };

export interface HorizonModel {
  lanes: Map<string, Lane>;
  /** Keys in row order. */
  order: string[];
  rows: Marks<LaneV>;
  x: Glide;
  /** Values the bands fold between: the lowest value (zero with negatives) to the largest. */
  scale: Glide;
  negative: boolean;
  /** Series in the reading before the cap. */
  seriesCount: number;
  /** Points left out by the per-series cap. */
  dropped: number;
  decimals: number;
  missing: string | null;
}

function empty(missing: string | null): HorizonModel {
  return {
    lanes: new Map(),
    order: [],
    rows: new Marks<LaneV>({ duration: 0.6 }),
    x: new Glide(0, 1),
    scale: new Glide(0, 1),
    negative: false,
    seriesCount: 0,
    dropped: 0,
    decimals: 0,
    missing,
  };
}

function collect(r: Reading, s: HorizonSpec): Map<string, Map<number, number>> {
  const out = new Map<string, Map<number, number>>();
  for (const row of r.rows) {
    const t = toTime(row[s.time]);
    const v = toNumber(row[s.value]);
    if (t === null || v === null) continue;
    const key = keyText(row[s.series]);
    let at = out.get(key);
    if (!at) {
      at = new Map();
      out.set(key, at);
    }
    at.set(t, v);
  }
  return out;
}

function lastOf(at: Map<number, number>): number {
  let best = -Infinity;
  let v = 0;
  for (const [t, x] of at) {
    if (t > best) {
      best = t;
      v = x;
    }
  }
  return v;
}

function orderKeys(byKey: Map<string, Map<number, number>>, s: HorizonSpec): string[] {
  const keys = [...byKey.keys()];
  if (s.sort === "value") {
    const last = new Map(keys.map((k) => [k, lastOf(byKey.get(k)!)]));
    return keys.sort((a, b) => last.get(b)! - last.get(a)! || a.localeCompare(b, "es", { numeric: true }));
  }
  return keys.sort((a, b) => a.localeCompare(b, "es", { numeric: true }));
}

/** Points of the old lane that are still on screen to the left of the new ones, so the window slides without a gap. */
function kept(old: Lane | undefined, first: number, from: number): Point[] {
  if (!old) return [];
  return old.points.filter(([t]) => t >= from && t < first);
}

interface Extent {
  lo: number;
  hi: number;
  peak: number;
  lowest: number;
  dropped: number;
  negative: boolean;
}

/** The newest points of a series, oldest first, widening `e` to cover them. */
function lanePoints(raw: ReadonlyMap<number, number>, e: Extent): Point[] {
  const all = [...raw];
  all.sort((a, b) => a[0] - b[0]);
  e.dropped += Math.max(0, all.length - MAX_POINTS);
  const points: Point[] = all.slice(-MAX_POINTS);
  e.lo = Math.min(e.lo, points[0][0]);
  e.hi = Math.max(e.hi, points.at(-1)![0]);
  for (const [, v] of points) {
    e.peak = Math.max(e.peak, Math.abs(v));
    e.lowest = Math.min(e.lowest, v);
    if (v < 0) e.negative = true;
  }
  return points;
}

function update(prev: HorizonModel | null, r: Reading, s: HorizonSpec, t: number): HorizonModel {
  const missing = missingColumn(r, [s.time, s.value, s.series]);
  if (missing) return empty(missing);
  const fresh = !prev || !!prev.missing || !Number.isFinite(t);
  const m = prev && !prev.missing ? prev : empty(null);
  const byKey = collect(r, s);
  const order = orderKeys(byKey, s).slice(0, MAX_SERIES);
  const lanes = new Map<string, Lane>();
  const e: Extent = { lo: Infinity, hi: -Infinity, peak: 0, lowest: Infinity, dropped: 0, negative: false };
  for (const key of order) {
    const points = lanePoints(byKey.get(key)!, e);
    const before = fresh ? [] : kept(m.lanes.get(key), points[0][0], m.x.lo);
    lanes.set(key, { key, points: [...before, ...points], last: points.at(-1)! });
  }
  const { lo, hi, peak, lowest, dropped, negative } = e;
  m.lanes = lanes;
  m.order = order;
  m.rows.set(order.map((k, y) => [k, { y }] as const), t);
  if (order.length) m.x.to(lo === hi ? lo - 30_000 : lo, hi === lo ? hi + 30_000 : hi, fresh);
  const base = negative || lowest >= peak ? 0 : lowest;
  m.scale.to(base, peak > base ? peak : base + 1, fresh);
  m.negative = negative;
  m.seriesCount = byKey.size;
  m.dropped = dropped;
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  return m;
}

interface Layout {
  x: number;
  y: number;
  w: number;
  h: number;
  rowH: number;
  /** Rows that fit at a readable height. */
  fits: number;
  sx: (t: number) => number;
  st: (x: number) => number;
}

const MIN_ROW_PX = 3;

function layoutOf(m: HorizonModel, f: Frame, top: number): Layout {
  const level = detail(f);
  const side = level === "far" ? Math.max(10, f.h * 0.06) : 12;
  const bottom = level === "far" ? side : 22;
  const x = f.body.x + side;
  const w = Math.max(10, f.body.w - side * 2);
  const y = top + (level === "far" ? 0 : 6);
  const h = Math.max(10, f.body.y + f.body.h - bottom - y);
  const n = Math.max(1, m.order.length);
  const fits = Math.max(1, Math.min(n, Math.floor(h / (MIN_ROW_PX * f.px))));
  const span = m.x.hi - m.x.lo || 1;
  return { x, y, w, h, rowH: h / fits, fits, sx: (t) => x + ((t - m.x.lo) / span) * w, st: (px) => m.x.lo + ((px - x) / w) * span };
}

/** First index with t >= `t`. */
function lowerBound(points: readonly Point[], t: number): number {
  let lo = 0;
  let hi = points.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (points[mid][0] < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function bandColors(bands: number, sign: 1 | -1): string[] {
  return Array.from({ length: bands }, (_, b) => {
    const k = (b + 1) / bands;
    return sign === 1 ? sequential(0.08 + 0.85 * k) : diverging(0.25 + 0.75 * k);
  });
}

interface RowDraw {
  points: readonly Point[];
  y: number;
  h: number;
  step: number;
  base: number;
  colors: string[];
  sign: 1 | -1;
}

/** Visible points, thinned to about one per screen pixel. */
function visible(points: readonly Point[], L: Layout, f: Frame, from: number, to: number): Point[] {
  const a = Math.max(0, lowerBound(points, from) - 1);
  const b = Math.min(points.length, lowerBound(points, to) + 1);
  const stride = Math.max(1, Math.floor((b - a) / Math.max(1, L.w / f.px)));
  const out: Point[] = [];
  for (let i = a; i < b; i += stride) out.push(points[i]);
  if (b > a && out.at(-1) !== points[b - 1]) out.push(points[b - 1]);
  return out;
}

/** One sign of a row: each band is the area of the value shifted down by the bands below it, clipped to the row. */
function drawBands(ctx: CanvasRenderingContext2D, L: Layout, d: RowDraw) {
  const bottom = d.y + d.h;
  const first = d.points[0];
  const last = d.points.at(-1)!;
  d.colors.forEach((color, b) => {
    const base = d.base + b * d.step;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(L.sx(first[0]), bottom);
    for (const [t, v] of d.points) ctx.lineTo(L.sx(t), bottom - ((d.sign * v - base) / d.step) * d.h);
    ctx.lineTo(L.sx(last[0]), bottom);
    ctx.closePath();
    ctx.fill();
  });
}

function drawRow(ctx: CanvasRenderingContext2D, m: HorizonModel, s: HorizonSpec, L: Layout, f: Frame, lane: Lane, y: number) {
  const points = visible(lane.points, L, f, m.x.lo, m.x.hi);
  if (points.length < 2) return;
  const gap = L.rowH > 6 * f.px ? f.px : 0;
  const h = L.rowH - gap;
  ctx.save();
  ctx.beginPath();
  ctx.rect(L.x, y, L.w, h);
  ctx.clip();
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.03)`;
  ctx.fillRect(L.x, y, L.w, h);
  const step = (m.scale.hi - m.scale.lo || 1) / s.bands;
  drawBands(ctx, L, { points, y, h, step, base: m.scale.lo, colors: bandColors(s.bands, 1), sign: 1 });
  if (m.negative) drawBands(ctx, L, { points, y, h, step, base: 0, colors: bandColors(s.bands, -1), sign: -1 });
  ctx.restore();
}

function labelSize(L: Layout, f: Frame): number {
  const size = Math.max(8, Math.min(11, L.rowH * 0.8));
  return size / f.px >= 6.5 && L.rowH >= size * 0.9 ? size : 0;
}

function drawLabels(ctx: CanvasRenderingContext2D, m: HorizonModel, s: HorizonSpec, L: Layout, f: Frame, y: number, lane: Lane) {
  const size = labelSize(L, f);
  if (!size) return;
  ctx.font = font(size, 550);
  ctx.textBaseline = "middle";
  ctx.fillStyle = THEME.ink;
  const mid = y + L.rowH / 2;
  haloText(ctx, fit(ctx, lane.key, L.w * 0.4), L.x + 4, mid);
  if (detail(f) !== "near" || !lane.last) return;
  ctx.textAlign = "right";
  ctx.font = font(size, 600);
  haloText(ctx, withUnit(num(lane.last[1], m.decimals), s.unit), L.x + L.w - 4, mid);
  ctx.textAlign = "left";
}

interface Hover {
  key: string;
  point: Point;
}

function laneAt(m: HorizonModel, L: Layout, py: number): string | null {
  const i = Math.floor((py - L.y) / L.rowH);
  if (i < 0 || i >= L.fits) return null;
  for (const r of m.rows.all()) if (r.phase !== "exit" && Math.round(r.v.y) === i) return r.key;
  return null;
}

function hoverOf(m: HorizonModel, L: Layout, p: { x: number; y: number } | null): Hover | null {
  if (!p || p.x < L.x || p.x > L.x + L.w) return null;
  const key = laneAt(m, L, p.y);
  const lane = key ? m.lanes.get(key) : undefined;
  if (!lane?.points.length) return null;
  const t = L.st(p.x);
  const i = Math.min(lane.points.length - 1, lowerBound(lane.points, t));
  const before = lane.points[Math.max(0, i - 1)];
  const after = lane.points[i];
  const point = Math.abs(before[0] - t) < Math.abs(after[0] - t) ? before : after;
  return { key: lane.key, point };
}

function drawHover(ctx: CanvasRenderingContext2D, m: HorizonModel, s: HorizonSpec, L: Layout, f: Frame, h: Hover) {
  const x = L.sx(h.point[0]);
  ctx.strokeStyle = THEME.accent;
  ctx.lineWidth = f.px * 1.25;
  ctx.beginPath();
  ctx.moveTo(x, L.y);
  ctx.lineTo(x, L.y + L.h);
  ctx.stroke();
  const mark = m.rows.get(h.key);
  const y = mark ? L.y + mark.v.y * L.rowH + L.rowH / 2 : L.y;
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.06)`;
  if (mark) ctx.fillRect(L.x, L.y + mark.v.y * L.rowH, L.w, L.rowH);
  tooltip(ctx, { title: h.key, lines: [{ label: "Valor", value: withUnit(num(h.point[1], m.decimals), s.unit) }], foot: full(new Date(h.point[0])) }, { x, y }, f.body);
}

function noteOf(m: HorizonModel, s: HorizonSpec, L: Layout): string {
  const parts: string[] = [];
  const hidden = m.seriesCount - Math.min(L.fits, m.order.length);
  if (hidden > 0) parts.push(`y ${num(hidden)} series más`);
  if (m.dropped > 0) parts.push(`${num(MAX_POINTS)} puntos por serie`);
  if (m.scale.tlo) parts.push(`desde ${withUnit(compact(m.scale.tlo, m.decimals), s.unit)}`);
  parts.push(`banda de ${withUnit(compact((m.scale.thi - m.scale.tlo) / s.bands, m.decimals), s.unit)}`);
  return parts.join(" · ");
}

function drawRows(ctx: CanvasRenderingContext2D, m: HorizonModel, s: HorizonSpec, L: Layout, f: Frame) {
  const level = detail(f);
  for (const r of m.rows.all()) {
    const y = L.y + r.v.y * L.rowH;
    if (y >= L.y + L.fits * L.rowH - 0.5 || y + L.rowH < L.y) continue;
    const lane = m.lanes.get(r.key);
    if (!lane) continue;
    ctx.save();
    ctx.globalAlpha *= r.alpha;
    drawRow(ctx, m, s, L, f, lane, y);
    if (level !== "far") drawLabels(ctx, m, s, L, f, y, lane);
    ctx.restore();
  }
}

function draw(ctx: CanvasRenderingContext2D, m: HorizonModel, s: HorizonSpec, f: Frame): boolean {
  if (m.missing) {
    message(ctx, `Falta la columna «${m.missing}»`, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.lanes.size && !m.rows.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const level = detail(f);
  const moving = m.rows.step(f.t, f.reduced);
  const sliding = m.x.step(f, 4);
  const scaling = m.scale.step(f, 4);
  const top = level === "far" ? farTitle(ctx, `${kind.title(s)} · ${num(m.seriesCount)} series`, f) : f.body.y;
  const L = layoutOf(m, f, top);
  drawRows(ctx, m, s, L, f);
  if (level !== "far") {
    timeAxis(ctx, [m.x.lo, m.x.hi], { x: L.x, w: L.w, y: L.y + L.h + 6 }, level === "near" ? noteOf(m, s, L) : "");
    const h = hoverOf(m, L, f.hover);
    if (h) drawHover(ctx, m, s, L, f, h);
  }
  return moving || sliding || scaling;
}

const SENSORS = 14;

function sampleRowsAt(step: number) {
  const rows: Record<string, unknown>[] = [];
  for (let i = step; i < step + 60; i++) {
    for (let k = 0; k < SENSORS; k++) {
      const spike = k % 5 === 2 && (i + k * 7) % 40 > 30 ? 28 : 0;
      const v = 40 + 22 * Math.sin(i / (6 + k) + k * 1.3) + 6 * noise(i * 17 + k) + spike;
      rows.push({ ts: new Date(Date.UTC(2026, 0, 1, 12) + i * 60_000).toISOString(), sensor: `S-${String(k + 1).padStart(2, "0")}`, carga: v.toFixed(1) });
    }
  }
  return rows;
}

export const kind: LiveKind<HorizonSpec, HorizonModel> = {
  ...info,
  update,
  draw,
  sample: (step = 0) => ({
    reading: sampleReading(sampleRowsAt(step)),
    spec: { time: "ts", value: "carga", series: "sensor", label: "Carga por sensor", unit: "%", decimals: 0, bands: 3, sort: "name" },
  }),
  hit(m, _s, f, p) {
    if (m.missing || !m.lanes.size || detail(f) === "far") return null;
    const h = hoverOf(m, layoutOf(m, f, f.body.y), p);
    return h ? `${h.key}|${h.point[0]}` : null;
  },
  summary(m, s) {
    const name = `Horizonte «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.lanes.size) return `${name}: sin datos.`;
    const latest = [...m.lanes.values()].filter((l) => l.last).sort((a, b) => b.last![1] - a.last![1]);
    const top = latest.slice(0, 3).map((l) => `${l.key} ${withUnit(num(l.last![1], m.decimals), s.unit)}`);
    const capped = m.seriesCount > m.lanes.size ? ` (de ${num(m.seriesCount)})` : "";
    const range = `de ${full(new Date(m.x.tlo))} a ${full(new Date(m.x.thi))}`;
    return `${name}: ${num(m.lanes.size)} series${capped} ${range}; más altas ahora: ${top.join(", ")}.`;
  },
};

export type { HorizonSpec };
