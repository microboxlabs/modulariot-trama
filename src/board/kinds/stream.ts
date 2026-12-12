import { scaleTime } from "d3-scale";
import { area, curveMonotoneX, line, stack, stackOffsetExpand, stackOffsetNone, stackOffsetWiggle, stackOrderInsideOut, stackOrderNone, type Series } from "d3-shape";
import { z } from "zod";
import { toNumber, toTime, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, OTHERS, withAlpha } from "./color";
import { cornerNote, farTitle, fit, font, legend, message, noise, sampleReading, tooltip, type Tip, type TipLine, missingMessage } from "./draw";
import { bucketLabel, full, num, pct, withUnit } from "./format";
import { detail, Glide, Marks } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  time: z.string().min(1),
  value: z.string().min(1),
  series: z.string().min(1),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  offset: z.enum(["wiggle", "expand", "zero"]).default("wiggle"),
});

export type StreamSpec = z.output<typeof spec>;

type PointV = Record<string, number>;

export interface StreamModel {
  /** Series keys in stacking order, leaving ones included until the next reading. */
  keys: string[];
  points: Marks<PointV>;
  x: Glide;
  y: Glide;
  colors: KeyColors;
  /** Total of each series over the reading. */
  totals: Map<string, number>;
  /** Values of the latest time, by series. */
  last: { t: number; values: Map<string, number> } | null;
  /** Bucket width in ms when timestamps were grouped, else the median step. */
  step: number;
  /** Timestamps before grouping when there were more than MAX_POINTS. */
  grouped: number | null;
  decimals: number;
  missing: string | null;
  /** Series in the reading before folding into "Otros". */
  seriesCount: number;
  /** Entering points start from these values, keyed by their target object. */
  enterFrom: WeakMap<PointV, PointV>;
  /** The y domain takes its first target at once. */
  freshY: boolean;
}

export const MAX_SERIES = 5;
const MAX_POINTS = 240;
const field = (key: string) => `s:${key}`;

function empty(missing: string | null): StreamModel {
  const m: StreamModel = {
    keys: [],
    points: new Marks<PointV>({ enter: (to) => m.enterFrom.get(to) ?? to }),
    x: new Glide(0, 1),
    y: new Glide(0, 1),
    colors: new KeyColors(),
    totals: new Map(),
    last: null,
    step: 60_000,
    grouped: null,
    decimals: 0,
    missing,
    seriesCount: 0,
    enterFrom: new WeakMap(),
    freshY: true,
  };
  return m;
}

/** Sums of value per time and series. */
function collect(r: Reading, s: StreamSpec): Map<number, Map<string, number>> {
  const byTime = new Map<number, Map<string, number>>();
  for (const row of r.rows) {
    const t = toTime(row[s.time]);
    const v = toNumber(row[s.value]);
    if (t === null || v === null) continue;
    const key = keyText(row[s.series]);
    let at = byTime.get(t);
    if (!at) {
      at = new Map();
      byTime.set(t, at);
    }
    at.set(key, (at.get(key) ?? 0) + v);
  }
  return byTime;
}

/** The biggest series by total keep their name; the rest add up as "Otros". */
export function fold(byTime: Map<unknown, Map<string, number>>): { kept: string[]; totals: Map<string, number>; count: number } {
  const totals = new Map<string, number>();
  for (const at of byTime.values()) for (const [k, v] of at) totals.set(k, (totals.get(k) ?? 0) + v);
  const ranked = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "es"));
  if (ranked.length <= MAX_SERIES + 1) return { kept: ranked.map(([k]) => k), totals, count: ranked.length };
  const kept = ranked.slice(0, MAX_SERIES).map(([k]) => k);
  const out = new Map(kept.map((k) => [k, totals.get(k)!]));
  out.set(OTHERS, ranked.slice(MAX_SERIES).reduce((a, [, v]) => a + v, 0));
  return { kept: [...kept, OTHERS], totals: out, count: ranked.length };
}

function medianStep(times: number[]): number {
  const steps = times.slice(1).map((t, i) => t - times[i]).sort((a, b) => a - b);
  return steps.length ? steps[steps.length >> 1] : 60_000;
}

/** Points by time, at most MAX_POINTS: wider buckets add their values up. */
function points(byTime: Map<number, Map<string, number>>, kept: Set<string>): { rows: [number, PointV][]; step: number; grouped: number | null } {
  const times = [...byTime.keys()].sort((a, b) => a - b);
  const toPoint = (at: Map<string, number>, into: PointV) => {
    for (const [k, v] of at) {
      const name = field(kept.has(k) ? k : OTHERS);
      into[name] = (into[name] ?? 0) + v;
    }
    return into;
  };
  if (times.length <= MAX_POINTS) {
    return { rows: times.map((t) => [t, toPoint(byTime.get(t)!, {})]), step: medianStep(times), grouped: null };
  }
  const lo = times[0];
  const step = Math.ceil((times.at(-1)! - lo + 1) / MAX_POINTS);
  const buckets = new Map<number, PointV>();
  for (const t of times) {
    const b = lo + Math.floor((t - lo) / step) * step;
    buckets.set(b, toPoint(byTime.get(t)!, buckets.get(b) ?? {}));
  }
  return { rows: [...buckets], step, grouped: times.length };
}

/** Stacking order: inside-out for the stream, biggest at the bottom otherwise; "Otros" on top. */
function orderOf(kept: string[], totals: Map<string, number>, rows: [number, PointV][], s: StreamSpec): string[] {
  const named = kept.filter((k) => k !== OTHERS);
  const tail = kept.includes(OTHERS) ? [OTHERS] : [];
  if (s.offset !== "wiggle") return [...named.sort((a, b) => totals.get(b)! - totals.get(a)!), ...tail];
  const series = named.map((k) => rows.map(([, p]) => [0, p[field(k)] ?? 0]));
  return [...stackOrderInsideOut(series as never).map((i) => named[i]), ...tail];
}

/** Keeps series that left in their old place for one reading, so they shrink to nothing. */
function withLeaving(order: string[], before: string[]): string[] {
  const out = [...order];
  before.forEach((k, i) => {
    if (!out.includes(k)) out.splice(Math.min(i, out.length), 0, k);
  });
  return out;
}

function fill(p: PointV, keys: string[]): PointV {
  const out: PointV = {};
  for (const k of keys) out[field(k)] = p[field(k)] ?? 0;
  return out;
}

/** Sets where new points start: the latest known point before them, or zero. */
function enterPoints(m: StreamModel, rows: [number, PointV][], keys: string[]) {
  const known = m.points.all().filter((p) => p.phase !== "exit").map((p) => [Number(p.key), p.to] as const).sort((a, b) => a[0] - b[0]);
  const zero = fill({}, keys);
  for (const [t, to] of rows) {
    if (m.points.get(String(t))) continue;
    let from = zero;
    for (const [kt, kv] of known) if (kt < t) from = fill(kv, keys);
    m.enterFrom.set(to, from);
  }
  for (const p of m.points.all()) for (const k of keys) p.v[field(k)] ??= 0;
}

function update(prev: StreamModel | null, r: Reading, s: StreamSpec, t: number): StreamModel {
  const missing = missingColumn(r, [s.time, s.value, s.series]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const byTime = collect(r, s);
  const { kept, totals, count } = fold(byTime);
  const built = points(byTime, new Set(kept));
  const keys = withLeaving(orderOf(kept, totals, built.rows, s), m.keys.filter((k) => m.totals.has(k) && !kept.includes(k)));
  const rows = built.rows.map(([pt, p]) => [pt, fill(p, keys)] as [number, PointV]);
  for (const k of kept) m.colors.slot(k);
  enterPoints(m, rows, keys);
  m.points.set(rows.map(([pt, p]) => [String(pt), p] as const), t);
  m.keys = keys;
  m.totals = totals;
  m.seriesCount = count;
  m.step = built.step;
  m.grouped = built.grouped;
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  const lastRow = rows.at(-1);
  m.last = lastRow ? { t: lastRow[0], values: new Map(kept.map((k) => [k, lastRow[1][field(k)] ?? 0])) } : null;
  const first = rows[0]?.[0] ?? 0;
  const end = lastRow?.[0] ?? 1;
  const pad = first === end ? 30_000 : 0;
  const snap = !prev || !!prev.missing || !Number.isFinite(t);
  m.x.to(first - pad, end + pad, snap);
  if (!Number.isFinite(t)) m.freshY = true;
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
  times: number[];
  layers: Series<PointV & { t: number }, string>[];
  sx: (t: number) => number;
  sy: (v: number) => number;
}

function boxOf(f: Frame, top: number): Box {
  const level = detail(f);
  const side = level === "far" ? Math.max(10, f.h * 0.06) : 12;
  const y = top + (level === "mid" ? 20 : 6);
  const bottom = level === "far" ? side : 22;
  return { x: f.body.x + side, y, w: Math.max(10, f.body.w - side * 2), h: Math.max(10, f.body.y + f.body.h - bottom - y) };
}

const OFFSETS = { wiggle: stackOffsetWiggle, expand: stackOffsetExpand, zero: stackOffsetNone };

function stacked(m: StreamModel, s: StreamSpec) {
  const data = m.points
    .all()
    .map((p) => ({ ...p.v, t: Number(p.key) }))
    .sort((a, b) => a.t - b.t);
  const layers = stack<PointV & { t: number }, string>()
    .keys(m.keys.map(field))
    .value((d, k) => d[k] ?? 0)
    .order(stackOrderNone)
    .offset(OFFSETS[s.offset])(data);
  return { data, layers };
}

/** Stacks the current values and targets the y domain at their extent. */
function geometry(m: StreamModel, s: StreamSpec, f: Frame, top: number): Geometry {
  const box = boxOf(f, top);
  const { data, layers } = stacked(m, s);
  let lo = Infinity;
  let hi = -Infinity;
  for (const layer of layers) {
    for (const d of layer) {
      lo = Math.min(lo, d[0]);
      hi = Math.max(hi, d[1]);
    }
  }
  if (!Number.isFinite(lo)) {
    lo = 0;
    hi = 1;
  }
  if (hi === lo) hi = lo + 1;
  m.y.to(lo, hi, m.freshY);
  m.freshY = false;
  const xs = m.x.hi - m.x.lo || 1;
  const ys = m.y.hi - m.y.lo || 1;
  return {
    box,
    times: data.map((d) => d.t),
    layers,
    sx: (t) => box.x + ((t - m.x.lo) / xs) * box.w,
    sy: (v) => box.y + box.h - ((v - m.y.lo) / ys) * box.h,
  };
}

function colorOf(m: StreamModel, key: string): string {
  return m.colors.color(key);
}

const keyOf = (layer: Series<unknown, string>) => layer.key.slice(2);

function drawBands(ctx: CanvasRenderingContext2D, m: StreamModel, g: Geometry, f: Frame, hover: Hover | null) {
  const shape = area<[number, number] & { data: { t: number } }>()
    .x((d) => g.sx(d.data.t))
    .y0((d) => g.sy(d[0]))
    .y1((d) => g.sy(d[1]))
    .curve(curveMonotoneX)
    .context(ctx);
  const edge = line<[number, number] & { data: { t: number } }>()
    .x((d) => g.sx(d.data.t))
    .y((d) => g.sy(d[1]))
    .curve(curveMonotoneX)
    .context(ctx);
  for (const layer of g.layers) {
    const key = keyOf(layer);
    ctx.globalAlpha = hover && hover.key !== key ? 0.35 : 1;
    ctx.fillStyle = withAlpha(colorOf(m, key), 0.88);
    ctx.beginPath();
    shape(layer as never);
    ctx.fill();
    ctx.strokeStyle = THEME.card;
    ctx.lineWidth = Math.max(0.75, f.px);
    ctx.beginPath();
    edge(layer as never);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/** A column of stacked blocks when there is one time only. */
function drawSingle(ctx: CanvasRenderingContext2D, m: StreamModel, g: Geometry) {
  const x = g.sx(g.times[0]);
  const w = Math.min(28, g.box.w * 0.2);
  for (const layer of g.layers) {
    const d = layer[0];
    ctx.fillStyle = withAlpha(colorOf(m, keyOf(layer)), 0.88);
    ctx.fillRect(x - w / 2, g.sy(d[1]), w, Math.max(0, g.sy(d[0]) - g.sy(d[1])));
  }
}

/** Each series name inside its band, where the band is thickest in view. */
function drawBandLabels(ctx: CanvasRenderingContext2D, g: Geometry, f: Frame) {
  const size = 11;
  ctx.font = font(size, 600);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = THEME.card;
  const margin = g.box.w * 0.08;
  for (const layer of g.layers) {
    let best: { x: number; y: number; h: number } | null = null;
    for (const d of layer) {
      const x = g.sx(d.data.t);
      if (x < g.box.x + margin || x > g.box.x + g.box.w - margin) continue;
      const h = g.sy(d[0]) - g.sy(d[1]);
      if (!best || h > best.h) best = { x, y: (g.sy(d[0]) + g.sy(d[1])) / 2, h };
    }
    if (!best || best.h < size + 4 * f.px + 2) continue;
    const text = fit(ctx, keyOf(layer), g.box.w * 0.3);
    ctx.fillText(text, best.x, best.y);
  }
  ctx.textAlign = "left";
}

function drawAxis(ctx: CanvasRenderingContext2D, m: StreamModel, g: Geometry) {
  const x = scaleTime().domain([m.x.lo, m.x.hi]).range([g.box.x, g.box.x + g.box.w]);
  const ticks = x.ticks(Math.max(2, Math.floor(g.box.w / 90)));
  const span = ticks.length > 1 ? ticks[1].getTime() - ticks[0].getTime() : m.step;
  ctx.font = font(10.5);
  ctx.fillStyle = THEME.faint;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  for (const tk of ticks) {
    const text = bucketLabel(tk.getTime(), span);
    const half = ctx.measureText(text).width / 2;
    const tx = Math.min(Math.max(x(tk), g.box.x + half), g.box.x + g.box.w - half);
    ctx.fillText(text, tx, g.box.y + g.box.h + 6);
  }
  ctx.textAlign = "left";
}

interface Hover {
  t: number;
  index: number;
  key: string | null;
}

function hoverOf(g: Geometry, p: { x: number; y: number } | null): Hover | null {
  if (!p || !g.times.length) return null;
  const { box } = g;
  if (p.x < box.x - 4 || p.x > box.x + box.w + 4 || p.y < box.y - 4 || p.y > box.y + box.h + 4) return null;
  let index = 0;
  for (let i = 1; i < g.times.length; i++) {
    if (Math.abs(g.sx(g.times[i]) - p.x) < Math.abs(g.sx(g.times[index]) - p.x)) index = i;
  }
  let key: string | null = null;
  for (const layer of g.layers) {
    const d = layer[index];
    if (d && p.y <= g.sy(d[0]) && p.y >= g.sy(d[1])) key = keyOf(layer);
  }
  return { t: g.times[index], index, key };
}

function tipOf(m: StreamModel, s: StreamSpec, g: Geometry, h: Hover): Tip {
  const values = g.layers.map((layer) => ({ key: keyOf(layer), v: layer[h.index].data[layer.key] ?? 0 }));
  const total = values.reduce((a, x) => a + x.v, 0);
  const share = (v: number) => (s.offset === "expand" && total ? ` · ${pct(v / total)}` : "");
  const lines: TipLine[] = values.toReversed().map((x) => ({ label: x.key, value: withUnit(num(x.v, m.decimals), s.unit) + share(x.v), color: colorOf(m, x.key) }));
  lines.push({ label: "Total", value: withUnit(num(total, m.decimals), s.unit) });
  return { title: h.key ?? full(new Date(h.t)), lines, foot: h.key ? full(new Date(h.t)) : undefined };
}

function drawHover(ctx: CanvasRenderingContext2D, m: StreamModel, s: StreamSpec, g: Geometry, h: Hover, f: Frame) {
  const x = g.sx(h.t);
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.35)`;
  ctx.lineWidth = f.px;
  ctx.beginPath();
  ctx.moveTo(x, g.box.y);
  ctx.lineTo(x, g.box.y + g.box.h);
  ctx.stroke();
  tooltip(ctx, tipOf(m, s, g, h), { x, y: f.hover?.y ?? g.box.y + g.box.h / 2 }, f.body);
}

function drawLegend(ctx: CanvasRenderingContext2D, m: StreamModel, f: Frame, top: number) {
  const items = [...m.keys].reverse().filter((k) => m.totals.has(k)).map((k) => ({ label: k, color: colorOf(m, k) }));
  legend(ctx, items, f.body.x + 12, top + 2, f.body.w - 24);
}

function note(m: StreamModel): string | null {
  const parts: string[] = [];
  if (m.grouped !== null) parts.push(`${num(m.grouped)} instantes agrupados en ${num(m.points.size)}`);
  if (m.seriesCount > MAX_SERIES + 1) parts.push(`${m.seriesCount - MAX_SERIES} series en «${OTHERS}»`);
  return parts.length ? parts.join(" · ") : null;
}

function drawPlot(ctx: CanvasRenderingContext2D, m: StreamModel, f: Frame, g: Geometry, h: Hover | null) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(g.box.x, g.box.y - 2, g.box.w, g.box.h + 4);
  ctx.clip();
  if (g.times.length === 1) drawSingle(ctx, m, g);
  else drawBands(ctx, m, g, f, h);
  if (detail(f) === "near" && g.times.length > 1) drawBandLabels(ctx, g, f);
  ctx.restore();
}

function draw(ctx: CanvasRenderingContext2D, m: StreamModel, s: StreamSpec, f: Frame): boolean {
  if (m.missing) {
    missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.points.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const level = detail(f);
  const moving = m.points.step(f.t, f.reduced);
  const glidingX = m.x.step(f);
  const top = level === "far" ? farTitle(ctx, kind.title(s), f) : f.body.y;
  const g = geometry(m, s, f, top);
  const glidingY = m.y.step(f);
  const h = level === "far" ? null : hoverOf(g, f.hover);
  drawPlot(ctx, m, f, g, h);
  if (level === "mid") drawLegend(ctx, m, f, top);
  if (level !== "far") {
    drawAxis(ctx, m, g);
    const text = note(m);
    if (text && level === "near") cornerNote(ctx, text, { body: { ...f.body, h: f.body.h - 16 } });
  }
  if (h) drawHover(ctx, m, s, g, h, f);
  return moving || glidingX || glidingY;
}

const LINES = ["Línea 1", "Línea 2", "Compresores", "Hornos", "Iluminación"];

export const kind: LiveKind<StreamSpec, StreamModel> = {
  id: "stream",
  label: "Corriente",
  category: "Composición",
  description: "Cómo se reparte un total en el tiempo; fluye al avanzar la ventana",
  sample: (step = 0) => {
    const rows: Record<string, unknown>[] = [];
    for (let i = step; i < step + 40; i++) {
      LINES.forEach((linea, k) => {
        const base = [120, 90, 70, 50, 25][k];
        const v = base * (1 + 0.4 * Math.sin(i / (5 + k * 2) + k)) + 6 * noise(i * 5 + k);
        rows.push({ ts: new Date(Date.UTC(2026, 0, 1, 12) + i * 60_000).toISOString(), linea, kw: Math.max(1, v).toFixed(1) });
      });
    }
    return { reading: sampleReading(rows), spec: { time: "ts", value: "kw", series: "linea", label: "Consumo por línea", unit: "kW", decimals: 0, offset: "wiggle" } };
  },
  icon: "M1.5 9c3-3 5 2 8-1s3-4 5-3M1.5 12.5c3-2 5 1 8-1s3-3 5-2.5M1.5 6c3-3 5 1 8-1.5s3-3 5-2",
  roles: [
    { id: "time", label: "Tiempo", type: "time", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "series", label: "Series", type: "text", required: true },
  ],
  options: [
    {
      id: "offset",
      label: "Forma",
      type: "choice",
      choices: [
        { value: "wiggle", label: "Corriente" },
        { value: "expand", label: "Proporción" },
        { value: "zero", label: "Apiladas" },
      ],
    },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 280 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit(m, s, f, p) {
    if (m.missing || !m.points.size) return null;
    const h = hoverOf(geometry(m, s, f, f.body.y), p);
    return h ? `${h.t}|${h.key ?? ""}` : null;
  },
  summary(m, s) {
    const name = `Corriente «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.last) return `${name}: sin datos.`;
    const total = [...m.last.values.values()].reduce((a, v) => a + v, 0);
    const top = [...m.last.values]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 3)
      .map(([k, v]) => {
        const share = total ? ` (${pct(v / total)})` : "";
        return `${k} ${withUnit(num(v, m.decimals), s.unit)}${share}`;
      });
    const first = Number(m.points.all().reduce((a, p) => (Number(p.key) < Number(a) ? p.key : a), String(m.last.t)));
    const range = first === m.last.t ? `a las ${full(new Date(first))}` : `de ${full(new Date(first))} a ${full(new Date(m.last.t))}`;
    return `${name}: ${m.seriesCount} series ${range}; último total ${withUnit(num(total, m.decimals), s.unit)}: ${top.join(", ")}.`;
  },
};
