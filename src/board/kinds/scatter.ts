import { scaleLinear, type ScaleLinear } from "d3-scale";
import { z } from "zod";
import { toNumber, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, OTHERS, withAlpha } from "./color";
import { cornerNote, farTitle, font, legend, message, missingMessage, noise, sampleReading, tooltip, type Tip, type TipLine } from "./draw";
import { num, tickText } from "./format";
import { detail, Glide, Marks } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import { fold, MAX_SERIES } from "./stream";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  x: z.string().min(1),
  y: z.string().min(1),
  key: z.string().min(1).nullable().default(null),
  series: z.string().min(1).nullable().default(null),
  value: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  trend: z.boolean().default(false),
});

export type ScatterSpec = z.output<typeof spec>;

type DotV = { x: number; y: number; size: number };

interface Point extends DotV {
  key: string;
  series: string | null;
}

export interface ScatterModel {
  dots: Marks<DotV>;
  points: Map<string, Point>;
  x: Glide;
  y: Glide;
  colors: KeyColors;
  /** Series from most to fewest points; empty without a series column. */
  keys: string[];
  seriesCount: number;
  /** Points in the reading before the cap. */
  count: number;
  maxSize: number;
  /** Least-squares line y = a + b·x and Pearson's r; null with fewer than two distinct x. */
  fit: { a: number; b: number; r: number } | null;
  decimals: { x: number; y: number; size: number };
  missing: string | null;
}

const MAX_POINTS = 2000;

function empty(missing: string | null): ScatterModel {
  return {
    dots: new Marks<DotV>(),
    points: new Map(),
    x: new Glide(0, 1),
    y: new Glide(0, 1),
    colors: new KeyColors(),
    keys: [],
    seriesCount: 0,
    count: 0,
    maxSize: 0,
    fit: null,
    decimals: { x: 0, y: 0, size: 0 },
    missing,
  };
}

/** One point per key (the last row of each), or one per row without a key column. */
function collect(r: Reading, s: ScatterSpec): Point[] {
  const out = new Map<string, Point>();
  r.rows.forEach((row, i) => {
    const x = toNumber(row[s.x]);
    const y = toNumber(row[s.y]);
    if (x === null || y === null) return;
    const key = s.key ? keyText(row[s.key]) : String(i);
    out.set(key, { key, x, y, size: (s.value ? toNumber(row[s.value]) : null) ?? 0, series: s.series ? keyText(row[s.series]) : null });
  });
  return [...out.values()];
}

function fitOf(points: Point[]): ScatterModel["fit"] {
  const n = points.length;
  const mx = points.reduce((a, p) => a + p.x, 0) / n;
  const my = points.reduce((a, p) => a + p.y, 0) / n;
  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const p of points) {
    sxx += (p.x - mx) ** 2;
    syy += (p.y - my) ** 2;
    sxy += (p.x - mx) * (p.y - my);
  }
  if (n < 2 || sxx === 0) return null;
  const b = sxy / sxx;
  return { a: my - b * mx, b, r: syy === 0 ? 0 : sxy / Math.sqrt(sxx * syy) };
}

/** A rounded domain around the values, with room so dots do not sit on the frame. */
function domainOf(values: number[]): [number, number] {
  if (!values.length) return [0, 1];
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pad = (hi - lo || Math.abs(hi) || 1) * 0.06;
  const [a, b] = scaleLinear().domain([lo - pad, hi + pad]).nice().domain();
  return [a, b];
}

function update(prev: ScatterModel | null, r: Reading, s: ScatterSpec, t: number): ScatterModel {
  const missing = missingColumn(r, [s.x, s.y, s.key, s.series, s.value]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const all = collect(r, s);
  const points = all.slice(0, MAX_POINTS);
  const { kept, count } = s.series ? fold(new Map(points.map((p) => [p.key, new Map([[p.series!, 1]])]))) : { kept: [], count: 0 };
  const names = new Set(kept);
  for (const p of points) if (p.series !== null && !names.has(p.series)) p.series = OTHERS;
  for (const k of kept) m.colors.slot(k);
  m.dots.set(points.map((p) => [p.key, { x: p.x, y: p.y, size: p.size }] as const), t);
  m.points = new Map(points.map((p) => [p.key, p]));
  m.keys = [...new Set(kept)];
  m.seriesCount = count;
  m.count = all.length;
  m.maxSize = points.reduce((a, p) => Math.max(a, p.size), 0);
  m.fit = fitOf(points);
  m.decimals = { x: decimalsIn(r.rows, s.x), y: decimalsIn(r.rows, s.y), size: s.value ? decimalsIn(r.rows, s.value) : 0 };
  const snap = !prev || !!prev.missing || !Number.isFinite(t);
  m.x.to(...domainOf(points.map((p) => p.x)), snap);
  m.y.to(...domainOf(points.map((p) => p.y)), snap);
  return m;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Geometry {
  box: Box;
  sx: ScaleLinear<number, number>;
  sy: ScaleLinear<number, number>;
  radius: (size: number) => number;
}

function geometry(m: ScatterModel, s: ScatterSpec, f: Frame, top: number): Geometry {
  const end = f.body.y + f.body.h;
  const far = detail(f) === "far";
  const side = Math.max(10, f.h * 0.06);
  const head = s.series ? 24 : 12;
  const y = top + (far ? 4 : head);
  const box = far
    ? { x: f.body.x + side, y, w: Math.max(10, f.body.w - side * 2), h: Math.max(10, end - side - y) }
    : { x: f.body.x + 48, y, w: Math.max(10, f.body.w - 64), h: Math.max(10, end - 38 - y) };
  const base = Math.max(2, Math.min(4.5, Math.sqrt((box.w * box.h * 0.08) / (Math.max(1, m.dots.size) * Math.PI))));
  return {
    box,
    sx: scaleLinear().domain([m.x.lo, m.x.hi]).range([box.x, box.x + box.w]),
    sy: scaleLinear().domain([m.y.lo, m.y.hi]).range([box.y + box.h, box.y]),
    radius: (size) => (s.value && m.maxSize > 0 ? 2.5 + 13.5 * Math.sqrt(Math.max(0, size) / m.maxSize) : base),
  };
}

const colorOf = (m: ScatterModel, p: Point | undefined) => (p?.series == null ? THEME.brandInk : m.colors.color(p.series));

function drawAxes(ctx: CanvasRenderingContext2D, s: ScatterSpec, g: Geometry, f: Frame) {
  const { box } = g;
  ctx.font = font(10.5);
  ctx.lineWidth = f.px;
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.06)`;
  ctx.fillStyle = THEME.faint;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  const yTicks = g.sy.ticks(4);
  for (const v of yTicks) {
    const at = Math.round(g.sy(v) / f.px) * f.px;
    ctx.beginPath();
    ctx.moveTo(box.x, at);
    ctx.lineTo(box.x + box.w, at);
    ctx.stroke();
    ctx.fillText(tickText(v, yTicks), box.x - 6, at);
  }
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const xTicks = g.sx.ticks(Math.max(2, Math.floor(box.w / 80)));
  for (const v of xTicks) {
    const at = Math.round(g.sx(v) / f.px) * f.px;
    ctx.beginPath();
    ctx.moveTo(at, box.y);
    ctx.lineTo(at, box.y + box.h);
    ctx.stroke();
    ctx.fillText(tickText(v, xTicks), at, box.y + box.h + 6);
  }
  ctx.font = font(10, 600);
  ctx.textAlign = "right";
  ctx.fillText(`${s.x} →`, box.x + box.w, box.y + box.h + 21);
  ctx.textAlign = "left";
  ctx.textBaseline = "bottom";
  ctx.fillText(`↑ ${s.y}`, f.body.x + 12, box.y - 3);
}

function drawTrend(ctx: CanvasRenderingContext2D, m: ScatterModel, g: Geometry, f: Frame) {
  if (!m.fit) return;
  const { a, b } = m.fit;
  ctx.strokeStyle = THEME.accent;
  ctx.lineWidth = 1.5 * f.px;
  ctx.beginPath();
  ctx.moveTo(g.sx(m.x.lo), g.sy(a + b * m.x.lo));
  ctx.lineTo(g.sx(m.x.hi), g.sy(a + b * m.x.hi));
  ctx.stroke();
}

function nearest(m: ScatterModel, g: Geometry, p: { x: number; y: number } | null): string | null {
  if (!p) return null;
  let best: string | null = null;
  let bestD = Infinity;
  for (const d of m.dots.all()) {
    if (d.phase === "exit") continue;
    const dist = Math.hypot(g.sx(d.v.x) - p.x, g.sy(d.v.y) - p.y) - g.radius(d.v.size);
    if (dist < 6 && dist < bestD) {
      best = d.key;
      bestD = dist;
    }
  }
  return best;
}

function drawDots(ctx: CanvasRenderingContext2D, m: ScatterModel, g: Geometry, f: Frame, hover: string | null) {
  for (const d of m.dots.all()) {
    const color = colorOf(m, m.points.get(d.key));
    const r = g.radius(d.v.size);
    ctx.globalAlpha = d.alpha * (hover && hover !== d.key ? 0.35 : 1);
    ctx.fillStyle = withAlpha(color, 0.62);
    ctx.beginPath();
    ctx.arc(g.sx(d.v.x), g.sy(d.v.y), r, 0, Math.PI * 2);
    ctx.fill();
    if (r > 3 || d.key === hover) {
      ctx.strokeStyle = d.key === hover ? THEME.ink : color;
      ctx.lineWidth = (d.key === hover ? 1.5 : 0.75) * f.px;
      ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

function tipOf(m: ScatterModel, s: ScatterSpec, key: string): Tip | null {
  const p = m.points.get(key);
  if (!p) return null;
  const lines: TipLine[] = [
    { label: s.x, value: num(p.x, m.decimals.x) },
    { label: s.y, value: num(p.y, m.decimals.y) },
  ];
  if (s.value) lines.push({ label: s.value, value: num(p.size, m.decimals.size) });
  if (p.series !== null) lines.push({ label: s.series!, value: p.series, color: colorOf(m, p) });
  return { title: s.key ? p.key : (p.series ?? kind.title(s)), lines };
}

function note(m: ScatterModel): string | null {
  const parts: string[] = [];
  if (m.count > MAX_POINTS) parts.push(`${num(MAX_POINTS)} de ${num(m.count)} puntos`);
  if (m.seriesCount > MAX_SERIES + 1) parts.push(`${m.seriesCount - MAX_SERIES} series en «${OTHERS}»`);
  return parts.length ? parts.join(" · ") : null;
}

/** The legend, after the vertical axis name, and the note of what was left out. */
function drawAround(ctx: CanvasRenderingContext2D, m: ScatterModel, s: ScatterSpec, f: Frame, top: number) {
  if (m.keys.length) legend(ctx, m.keys.map((k) => ({ label: k, color: m.colors.color(k) })), f.body.x + 12 + ctx.measureText(`↑ ${s.y}`).width + 16, top + 4, f.body.w - 24);
  const text = note(m);
  if (text && detail(f) === "near") cornerNote(ctx, text, { body: { ...f.body, y: top, h: 20 } });
}

function draw(ctx: CanvasRenderingContext2D, m: ScatterModel, s: ScatterSpec, f: Frame): boolean {
  if (m.missing) {
    missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const moving = m.dots.step(f.t, f.reduced);
  if (!m.dots.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const level = detail(f);
  const glidingX = m.x.step(f);
  const glidingY = m.y.step(f);
  const top = level === "far" ? farTitle(ctx, kind.title(s), f) : f.body.y;
  const g = geometry(m, s, f, top);
  const hover = level === "far" ? null : nearest(m, g, f.hover);
  if (level !== "far") drawAxes(ctx, s, g, f);
  ctx.save();
  ctx.beginPath();
  ctx.rect(g.box.x - 2, g.box.y - 2, g.box.w + 4, g.box.h + 4);
  ctx.clip();
  drawDots(ctx, m, g, f, hover);
  if (s.trend) drawTrend(ctx, m, g, f);
  ctx.restore();
  if (level !== "far") drawAround(ctx, m, s, f, top);
  const tip = hover && f.hover ? tipOf(m, s, hover) : null;
  if (tip && f.hover) tooltip(ctx, tip, f.hover, f.body);
  return moving || glidingX || glidingY;
}

const ZONES = ["Norte", "Centro", "Sur"];

export const kind: LiveKind<ScatterSpec, ScatterModel> = {
  id: "scatter",
  label: "Dispersión",
  category: "Flujos y relaciones",
  description: "Cómo se relacionan dos números: un punto por elemento, con color, tamaño y línea de tendencia",
  sample: (step = 0) => ({
    reading: sampleReading(
      Array.from({ length: 60 }, (_, i) => {
        const km = 40 + 260 * Math.abs(noise(i * 7 + 1)) + 6 * Math.sin(step * 0.4 + i);
        const litros = km * (0.28 + 0.05 * (i % 3)) + 12 * noise(i * 3 + step);
        return { camion: `C-${100 + i}`, zona: ZONES[i % 3], km: km.toFixed(0), litros: Math.max(2, litros).toFixed(1), carga: Math.round(4 + 20 * Math.abs(noise(i * 11))) };
      }),
    ),
    spec: { x: "km", y: "litros", key: "camion", series: "zona", value: "carga", label: "Consumo por distancia", trend: true },
  }),
  icon: "M2.5 2v11.5H14M5 10.5h.01M7 7.5h.01M9 9h.01M10.5 5h.01M12.5 6.5h.01M6.5 11.5h.01",
  roles: [
    { id: "x", label: "Eje horizontal", type: "number", required: true },
    { id: "y", label: "Eje vertical", type: "number", required: true },
    { id: "key", label: "Elemento (nombre del punto)", type: "text", required: false },
    { id: "series", label: "Series (color)", type: "text", required: false },
    { id: "value", label: "Tamaño", type: "number", required: false },
  ],
  options: [{ id: "trend", label: "Línea de tendencia", type: "boolean" }],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 480, h: 360 },
  title: (s) => s.label || `${s.y} según ${s.x}`,
  update,
  draw,
  hit(m, s, f, p) {
    if (m.missing || !m.dots.size) return null;
    return nearest(m, geometry(m, s, f, f.body.y), p);
  },
  summary(m, s) {
    const name = `Dispersión «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.points.size) return `${name}: sin datos.`;
    const range = (axis: "x" | "y") => {
      const values = [...m.points.values()].map((p) => p[axis]);
      return `${s[axis]} de ${num(Math.min(...values), m.decimals[axis])} a ${num(Math.max(...values), m.decimals[axis])}`;
    };
    const fit = m.fit ? `; correlación r = ${num(m.fit.r, 2)}, pendiente ${num(m.fit.b, 3)}` : "";
    return `${name}: ${num(m.count)} puntos; ${range("x")}; ${range("y")}${fit}.`;
  },
};
