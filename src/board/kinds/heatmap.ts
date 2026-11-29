import { scaleTime } from "d3-scale";
import { z } from "zod";
import { toNumber, toTime, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { rulesSchema, sequential, STATE_LABEL, stateColor, stateOfValue, withAlpha, type State } from "./color";
import { cornerNote, farTitle, fit, font, legend, measureCtx, message, noise, sampleReading, tooltip, type Tip } from "./draw";
import { bucketLabel, compact, num, withUnit } from "./format";
import { detail, Glide, Marks, progress } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  key: z.string().min(1),
  time: z.string().min(1),
  value: z.string().min(1),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  bucket: z.enum(["auto", "minute", "hour", "day"]).default("auto"),
  agg: z.enum(["avg", "sum", "max"]).default("avg"),
  sort: z.enum(["name", "value"]).default("name"),
  rules: rulesSchema,
});

export type HeatmapSpec = z.output<typeof spec>;

export interface Cell {
  row: string;
  /** Bucket start, epoch ms. */
  b: number;
  value: number;
  /** Rows of the reading that fell in the bucket. */
  n: number;
  state: State | null;
}

type CellV = { v: number };
type RowV = { y: number };

export interface HeatmapModel {
  cells: Marks<CellV>;
  info: Map<string, Cell>;
  rows: Marks<RowV>;
  /** Entities shown, in drawing order. */
  order: string[];
  /** Entities in the reading, shown or not. */
  entities: number;
  x: Glide;
  color: Glide;
  step: number;
  first: number;
  last: number;
  /** Seconds when a reading brought a newer column. */
  grewAt: number;
  decimals: number;
  missing: string | null;
}

export const MAX_ROWS = 60;
export const MAX_COLUMNS = 120;
const PULSE_S = 1.4;

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const STEPS = [10 * SECOND, 30 * SECOND, MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE, HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 7 * DAY];
const FIXED: Record<string, number> = { minute: MINUTE, hour: HOUR, day: DAY };

const cellKey = (row: string, b: number) => `${row}|${b}`;

function medianStep(times: number[]): number {
  const diffs: number[] = [];
  for (let i = 1; i < times.length; i++) if (times[i] > times[i - 1]) diffs.push(times[i] - times[i - 1]);
  if (!diffs.length) return MINUTE;
  diffs.sort((a, b) => a - b);
  return diffs[diffs.length >> 1];
}

/** The smallest usual step at least the data's own step that keeps the window within MAX_COLUMNS. */
export function stepFor(times: number[], bucket: HeatmapSpec["bucket"]): number {
  if (bucket !== "auto") return FIXED[bucket];
  if (!times.length) return MINUTE;
  const sorted = [...new Set(times)].sort((a, b) => a - b);
  const own = medianStep(sorted);
  const span = sorted.at(-1)! - sorted[0];
  return STEPS.find((s) => s >= own && span / s <= MAX_COLUMNS) ?? STEPS.at(-1)!;
}

interface Acc {
  sum: number;
  max: number;
  n: number;
}

interface Parsed {
  key: string;
  t: number;
  v: number;
}

function parse(r: Reading, s: HeatmapSpec): Parsed[] {
  const out: Parsed[] = [];
  for (const row of r.rows) {
    const t = toTime(row[s.time]);
    const v = toNumber(row[s.value]);
    if (t !== null && v !== null) out.push({ key: keyText(row[s.key]), t, v });
  }
  return out;
}

function aggregate(points: Parsed[], step: number, from: number): Map<string, Map<number, Acc>> {
  const out = new Map<string, Map<number, Acc>>();
  for (const p of points) {
    const b = Math.floor(p.t / step) * step;
    if (b < from) continue;
    let row = out.get(p.key);
    if (!row) {
      row = new Map();
      out.set(p.key, row);
    }
    const a = row.get(b);
    if (a) {
      a.sum += p.v;
      a.max = Math.max(a.max, p.v);
      a.n++;
    } else row.set(b, { sum: p.v, max: p.v, n: 1 });
  }
  return out;
}

function valueOf(a: Acc, agg: HeatmapSpec["agg"]): number {
  if (agg === "sum") return a.sum;
  if (agg === "max") return a.max;
  return a.sum / a.n;
}

/** Latest aggregated value of a row, for sorting by value. */
function latestOf(row: Map<number, Acc>, agg: HeatmapSpec["agg"]): number {
  let b = -Infinity;
  let v = -Infinity;
  for (const [k, a] of row) {
    if (k > b) {
      b = k;
      v = valueOf(a, agg);
    }
  }
  return v;
}

function chooseRows(grid: Map<string, Map<number, Acc>>, s: HeatmapSpec): string[] {
  const keys = [...grid.keys()];
  if (s.sort === "value") {
    const latest = new Map(keys.map((k) => [k, latestOf(grid.get(k)!, s.agg)]));
    keys.sort((a, b) => latest.get(b)! - latest.get(a)! || a.localeCompare(b, "es"));
  } else keys.sort((a, b) => a.localeCompare(b, "es", { numeric: true }));
  return keys.slice(0, MAX_ROWS);
}

function empty(missing: string | null): HeatmapModel {
  return {
    cells: new Marks<CellV>(),
    info: new Map(),
    rows: new Marks<RowV>(),
    order: [],
    entities: 0,
    x: new Glide(0, 1),
    color: new Glide(0, 1),
    step: MINUTE,
    first: 0,
    last: 0,
    grewAt: -Infinity,
    decimals: 0,
    missing,
  };
}

function cellsOf(grid: Map<string, Map<number, Acc>>, order: string[], s: HeatmapSpec): Map<string, Cell> {
  const info = new Map<string, Cell>();
  for (const row of order) {
    for (const [b, a] of grid.get(row)!) {
      const value = valueOf(a, s.agg);
      info.set(cellKey(row, b), { row, b, value, n: a.n, state: stateOfValue(value, s.rules) });
    }
  }
  return info;
}

/** Moves the time and colour domains toward the cells of this reading. */
function glide(m: HeatmapModel, info: Map<string, Cell>, last: number, snap: boolean, fresh: boolean) {
  let lo = Infinity;
  let vlo = Infinity;
  let vhi = -Infinity;
  for (const c of info.values()) {
    lo = Math.min(lo, c.b);
    vlo = Math.min(vlo, c.value);
    vhi = Math.max(vhi, c.value);
  }
  if (!info.size) return 0;
  m.x.to(lo, last + m.step, snap);
  m.color.to(vlo, vhi === vlo ? vlo + 1 : vhi, fresh);
  return lo;
}

function update(prev: HeatmapModel | null, r: Reading, s: HeatmapSpec, t: number): HeatmapModel {
  const missing = missingColumn(r, [s.key, s.time, s.value]);
  if (missing) return empty(missing);
  const fresh = !prev || !!prev.missing;
  const m = fresh ? empty(null) : prev;
  const points = parse(r, s);
  const step = stepFor(points.map((p) => p.t), s.bucket);
  const lastB = points.reduce((a, p) => Math.max(a, Math.floor(p.t / step) * step), -Infinity);
  const last = Number.isFinite(lastB) ? lastB : 0;
  const grid = aggregate(points, step, last - (MAX_COLUMNS - 1) * step);
  const order = chooseRows(grid, s);
  const info = cellsOf(grid, order, s);
  const restep = m.step !== step;
  if (restep) m.cells = new Marks<CellV>();
  m.step = step;
  m.cells.set([...info].map(([k, c]) => [k, { v: c.value }] as const), t);
  m.rows.set(order.map((k, i) => [k, { y: i }] as const), t);
  m.first = glide(m, info, last, fresh || restep, fresh);
  if (!fresh && info.size && last > m.last) m.grewAt = t;
  m.last = last;
  m.info = info;
  m.order = order;
  m.entities = grid.size;
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  return m;
}

interface Layout {
  x: number;
  y: number;
  w: number;
  h: number;
  rowH: number;
  labelW: number;
  size: number;
  /** Label every n-th row; 0 for none. */
  every: number;
  ticks: boolean;
  legend: boolean;
}

function layoutOf(ctx: CanvasRenderingContext2D | null, m: HeatmapModel, s: HeatmapSpec, f: Frame): Layout {
  const d = detail(f);
  const far = d === "far";
  const inset = d === "near" ? 24 : 8;
  const top = far && ctx ? farTitle(ctx, kind.title(s), f) : f.body.y + inset;
  const pad = far ? Math.max(10, f.h * 0.06) : 12;
  const bottom = far ? pad : 22;
  const h = Math.max(10, f.body.y + f.body.h - top - bottom);
  const n = Math.max(1, m.order.length);
  const rowH = h / n;
  const screenRow = rowH / f.px;
  const every = far ? 0 : Math.ceil(9 / Math.max(0.1, screenRow));
  const size = Math.max(8, Math.min(11, rowH * every * 0.72));
  let labelW = 0;
  if (every > 0) {
    let longest = 0;
    if (ctx) ctx.font = font(size, 550);
    for (const k of m.order) longest = Math.max(longest, ctx ? ctx.measureText(k).width : k.length * size * 0.55);
    labelW = Math.min(f.body.w * 0.3, longest + 10);
  }
  const x = f.body.x + pad + labelW;
  return { x, y: top, w: Math.max(10, f.body.w - pad * 2 - labelW), h, rowH, labelW, size, every, ticks: !far, legend: d === "near" };
}

const timeToX = (m: HeatmapModel, L: Layout, b: number) => L.x + ((b - m.x.lo) / (m.x.hi - m.x.lo || 1)) * L.w;

function fillOf(m: HeatmapModel, s: HeatmapSpec, v: number): string {
  if (s.rules.length) {
    const st = stateOfValue(v, s.rules);
    return st ? stateColor(st) : withAlpha(THEME.faint, 0.35);
  }
  return sequential((v - m.color.lo) / (m.color.hi - m.color.lo || 1));
}

function rowY(m: HeatmapModel, L: Layout, row: string): number | null {
  const r = m.rows.get(row);
  return r ? L.y + r.v.y * L.rowH : null;
}

function drawBands(ctx: CanvasRenderingContext2D, m: HeatmapModel, L: Layout, gap: number) {
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.045)`;
  for (const r of m.rows.all()) {
    ctx.globalAlpha = r.alpha;
    ctx.fillRect(L.x, L.y + r.v.y * L.rowH, L.w, Math.max(0.5, L.rowH - gap));
  }
  ctx.globalAlpha = 1;
}

function drawCells(ctx: CanvasRenderingContext2D, m: HeatmapModel, s: HeatmapSpec, L: Layout, gap: number) {
  const colW = (m.step / (m.x.hi - m.x.lo || 1)) * L.w;
  for (const c of m.cells.all()) {
    const cut = c.key.lastIndexOf("|");
    const row = c.key.slice(0, cut);
    const y = rowY(m, L, row);
    if (y === null) continue;
    const x = timeToX(m, L, Number(c.key.slice(cut + 1)));
    if (x + colW < L.x || x > L.x + L.w) continue;
    const grow = 0.55 + 0.45 * c.alpha;
    const w = Math.max(0.5, colW - gap) * grow;
    const h = Math.max(0.5, L.rowH - gap) * grow;
    ctx.globalAlpha = c.alpha * (m.rows.get(row)?.alpha ?? 1);
    ctx.fillStyle = fillOf(m, s, c.v.v);
    ctx.fillRect(x + (colW - gap - w) / 2, y + (L.rowH - gap - h) / 2, w, h);
  }
  ctx.globalAlpha = 1;
}

function drawLabels(ctx: CanvasRenderingContext2D, m: HeatmapModel, L: Layout) {
  if (!L.every) return;
  ctx.font = font(L.size, 550);
  ctx.textBaseline = "middle";
  ctx.fillStyle = THEME.muted;
  for (const r of m.rows.all()) {
    const i = Math.round(r.v.y);
    if (i % L.every !== 0) continue;
    ctx.globalAlpha = r.alpha;
    ctx.fillText(fit(ctx, r.key, L.labelW - 8), L.x - L.labelW, L.y + r.v.y * L.rowH + L.rowH / 2);
  }
  ctx.globalAlpha = 1;
}

function drawTicks(ctx: CanvasRenderingContext2D, m: HeatmapModel, L: Layout) {
  if (!L.ticks) return;
  const scale = scaleTime().domain([m.x.lo, m.x.hi]).range([L.x, L.x + L.w]);
  ctx.font = font(10, 500);
  ctx.fillStyle = THEME.faint;
  ctx.textBaseline = "top";
  ctx.textAlign = "center";
  let right = -Infinity;
  for (const tk of scale.ticks(Math.max(2, Math.floor(L.w / 90)))) {
    const text = bucketLabel(tk.getTime(), m.step);
    const half = ctx.measureText(text).width / 2;
    const x = Math.max(L.x + half, Math.min(L.x + L.w - half, scale(tk)));
    if (x - half < right + 8) continue;
    right = x + half;
    ctx.fillText(text, x, L.y + L.h + 6);
  }
  ctx.textAlign = "left";
}

function drawLegend(ctx: CanvasRenderingContext2D, m: HeatmapModel, s: HeatmapSpec, L: Layout, f: Frame) {
  if (!L.legend) return;
  const y = f.body.y + 6;
  if (s.rules.length) {
    const states = [...new Set(s.rules.map((r) => r.state))];
    legend(ctx, states.map((st) => ({ label: STATE_LABEL[st], color: stateColor(st) })), L.x, y, L.w);
    return;
  }
  const bw = Math.min(90, L.w * 0.3);
  ctx.font = font(10, 500);
  const hiText = withUnit(compact(m.color.thi, m.decimals), s.unit);
  const hiW = ctx.measureText(hiText).width;
  const x1 = L.x + L.w - hiW - 6;
  const x0 = x1 - bw;
  const g = ctx.createLinearGradient(x0, 0, x1, 0);
  for (let i = 0; i <= 4; i++) g.addColorStop(i / 4, sequential(i / 4));
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.roundRect(x0, y + 3, bw, 6, 3);
  ctx.fill();
  ctx.fillStyle = THEME.faint;
  ctx.textBaseline = "middle";
  ctx.fillText(hiText, x1 + 6, y + 6);
  ctx.textAlign = "right";
  ctx.fillText(compact(m.color.tlo, m.decimals), x0 - 6, y + 6);
  ctx.textAlign = "left";
}

function drawPulse(ctx: CanvasRenderingContext2D, m: HeatmapModel, L: Layout, f: Frame): boolean {
  const k = progress(f, m.grewAt, PULSE_S);
  if (k >= 1) return false;
  const colW = (m.step / (m.x.hi - m.x.lo || 1)) * L.w;
  const x = timeToX(m, L, m.last);
  const grow = 3 * k * f.px;
  ctx.save();
  ctx.globalAlpha = 0.85 * (1 - k);
  ctx.strokeStyle = THEME.accent;
  ctx.lineWidth = 1.5 * f.px;
  ctx.beginPath();
  ctx.roundRect(x - grow, L.y - grow, colW + grow * 2, L.h + grow * 2, 3);
  ctx.stroke();
  ctx.restore();
  return true;
}

function hovered(m: HeatmapModel, L: Layout, p: { x: number; y: number } | null): Cell | null {
  if (!p || p.x < L.x || p.x > L.x + L.w || p.y < L.y || p.y > L.y + L.h) return null;
  const at = m.x.lo + ((p.x - L.x) / L.w) * (m.x.hi - m.x.lo);
  const b = Math.floor(at / m.step) * m.step;
  const i = Math.floor((p.y - L.y) / L.rowH);
  const row = m.order[i];
  return row === undefined ? null : (m.info.get(cellKey(row, b)) ?? null);
}

const AGG_LABEL: Record<HeatmapSpec["agg"], string> = { avg: "Promedio", sum: "Suma", max: "Máximo" };

function tipOf(m: HeatmapModel, s: HeatmapSpec, c: Cell): Tip {
  const lines = [
    { label: AGG_LABEL[s.agg], value: withUnit(num(c.value, m.decimals), s.unit), color: fillOf(m, s, c.value) },
    { label: "Filas", value: num(c.n) },
  ];
  if (c.state) lines.push({ label: "Estado", value: STATE_LABEL[c.state], color: stateColor(c.state) });
  return { title: c.row, lines, foot: `${bucketLabel(c.b, m.step)} – ${bucketLabel(c.b + m.step, m.step)}` };
}

function drawHover(ctx: CanvasRenderingContext2D, m: HeatmapModel, s: HeatmapSpec, L: Layout, f: Frame) {
  const c = hovered(m, L, f.hover);
  const y = c ? rowY(m, L, c.row) : null;
  if (!c || y === null) return;
  const colW = (m.step / (m.x.hi - m.x.lo || 1)) * L.w;
  const x = timeToX(m, L, c.b);
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.35)`;
  ctx.lineWidth = f.px;
  ctx.strokeRect(L.x, y, L.w, L.rowH);
  ctx.strokeStyle = THEME.ink;
  ctx.lineWidth = 1.5 * f.px;
  ctx.strokeRect(x, y, colW, L.rowH);
  tooltip(ctx, tipOf(m, s, c), { x: x + colW, y: y + L.rowH / 2 }, f.body);
}

function draw(ctx: CanvasRenderingContext2D, m: HeatmapModel, s: HeatmapSpec, f: Frame): boolean {
  if (m.missing) {
    message(ctx, `Falta la columna «${m.missing}»`, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.info.size && !m.cells.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  let busy = m.x.step(f);
  busy = m.color.step(f) || busy;
  busy = m.cells.step(f.t, f.reduced) || busy;
  busy = m.rows.step(f.t, f.reduced) || busy;
  const L = layoutOf(ctx, m, s, f);
  const gap = L.rowH / f.px > 4 ? f.px : 0;
  ctx.save();
  ctx.beginPath();
  ctx.rect(L.x, L.y - 4, L.w, L.h + 8);
  ctx.clip();
  drawBands(ctx, m, L, gap);
  drawCells(ctx, m, s, L, gap);
  busy = drawPulse(ctx, m, L, f) || busy;
  ctx.restore();
  drawLabels(ctx, m, L);
  drawTicks(ctx, m, L);
  drawLegend(ctx, m, s, L, f);
  if (m.entities > m.order.length && detail(f) !== "far") cornerNote(ctx, `${m.order.length} de ${m.entities} filas`, f);
  if (detail(f) !== "far") drawHover(ctx, m, s, L, f);
  return busy;
}

const SENSORS = Array.from({ length: 12 }, (_, i) => `Sensor ${String(i + 1).padStart(2, "0")}`);

function sample(step = 0) {
  const end = Date.UTC(2026, 0, 1, 12, 0, 0) + step * MINUTE;
  const rows: Record<string, unknown>[] = [];
  for (let k = 29; k >= 0; k--) {
    const i = step + (29 - k);
    const ts = new Date(end - k * MINUTE).toISOString();
    SENSORS.forEach((sensor, s) => {
      const hot = s === 4 ? Math.max(0, (i % 40) - 18) * 1.4 : 0;
      rows.push({ sensor, ts, valor: (40 + 12 * Math.sin(i / 6 + s * 0.7) + 4 * noise(i * 12 + s) + hot).toFixed(1) });
    });
  }
  return sampleReading(rows);
}

export const kind: LiveKind<HeatmapSpec, HeatmapModel> = {
  id: "heatmap",
  label: "Mapa de calor",
  category: "Tiempo",
  description: "Una fila de celdas por entidad que se llena a medida que llegan lecturas",
  sample: (step = 0) => ({
    reading: sample(step),
    spec: { key: "sensor", time: "ts", value: "valor", label: "Temperatura por sensor", unit: "°C", decimals: 1, bucket: "auto", agg: "avg", sort: "name", rules: [] },
  }),
  icon: "M2 2.5h3.5v3.5H2zM6.25 2.5h3.5v3.5h-3.5zM10.5 2.5H14v3.5h-3.5zM2 6.75h3.5v3.5H2zM6.25 6.75h3.5v3.5h-3.5zM2 11h3.5v3.5H2zM10.5 11H14v3.5h-3.5z",
  roles: [
    { id: "key", label: "Fila", type: "text", required: true },
    { id: "time", label: "Tiempo", type: "time", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
  ],
  options: [
    { id: "bucket", label: "Columna", type: "choice", choices: [{ value: "auto", label: "Automática" }, { value: "minute", label: "Minuto" }, { value: "hour", label: "Hora" }, { value: "day", label: "Día" }] },
    { id: "agg", label: "Valor de la celda", type: "choice", choices: [{ value: "avg", label: "Promedio" }, { value: "sum", label: "Suma" }, { value: "max", label: "Máximo" }] },
    { id: "sort", label: "Orden de filas", type: "choice", choices: [{ value: "name", label: "Por nombre" }, { value: "value", label: "Por último valor" }] },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 300 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit(m, s, f, p) {
    if (m.missing || detail(f) === "far") return null;
    const c = hovered(m, layoutOf(measureCtx(), m, s, f), p);
    return c ? cellKey(c.row, c.b) : null;
  },
  summary(m, s) {
    const name = `Mapa de calor «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.info.size) return `${name}: sin datos.`;
    const cols = Math.round((m.last - m.first) / m.step) + 1;
    const lastCells = [...m.info.values()].filter((c) => c.b === m.last).sort((a, b) => b.value - a.value);
    const top = lastCells.slice(0, 3).map((c) => `${c.row} ${withUnit(num(c.value, m.decimals), s.unit)}`);
    const shown = m.entities > m.order.length ? ` (de ${m.entities})` : "";
    const range = `de ${bucketLabel(m.first, m.step)} a ${bucketLabel(m.last, m.step)}`;
    const states = s.rules.length ? stateCounts(lastCells) : "";
    return `${name}: ${m.order.length} filas${shown} × ${cols} columnas, ${range}; última columna, más altos: ${top.join(", ")}${states}.`;
  },
};

function stateCounts(cells: Cell[]): string {
  const crit = cells.filter((c) => c.state === "critico").length;
  const warn = cells.filter((c) => c.state === "aviso").length;
  if (!crit && !warn) return "";
  return `; ${crit} en crítico, ${warn} en aviso`;
}
