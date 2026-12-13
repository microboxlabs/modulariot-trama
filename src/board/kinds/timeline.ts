import { cellText, toNumber, toTime, type Reading, type Row } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, STATE_LABEL, stateColor, stateOfText, stateOfValue, withAlpha, type State } from "./color";
import { farTitle, fit, font, legend, measureCtx, message, noise, sampleReading, tooltip, type TipLine, missingMessage } from "./draw";
import { full, num, withUnit } from "./format";
import { timeAxis } from "./timeaxis";
import { detail, Glide, Marks, progress } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import { info, type TimelineSpec } from "./timeline.info";
import type { Frame, LiveKind } from "./types";

export const MAX_LANES = 150;
export const MAX_SPANS = 5000;
const ENTER_S = 0.6;
const WINDOW_MS: Record<TimelineSpec["window"], number | null> = { auto: null, "1h": 3_600_000, "6h": 21_600_000, "24h": 86_400_000 };
const SEVERITY: Record<State, number> = { critico: 0, aviso: 1, ok: 2, inactivo: 3 };

export interface Span {
  id: string;
  key: string;
  start: number;
  end: number;
  /** Runs until the reading time: no end column value and no later row of its unit. */
  open: boolean;
  text: string;
  state: State | null;
  value: number | null;
  bornAt: number;
}

interface Lane {
  key: string;
  spans: Span[];
  current: Span | null;
}

type LaneV = { y: number };

export interface TimelineModel {
  lanes: Map<string, Lane>;
  order: string[];
  rows: Marks<LaneV>;
  x: Glide;
  now: number;
  colors: KeyColors;
  /** Units in the reading before the cap. */
  laneCount: number;
  /** State spans in the kept lanes. */
  spanCount: number;
  /** Rows left out by the span cap (the oldest). */
  dropped: number;
  /** Seconds when the newest span appeared. */
  lastBorn: number;
  decimals: number;
  missing: string | null;
}

function empty(missing: string | null): TimelineModel {
  return { lanes: new Map(), order: [], rows: new Marks<LaneV>({ duration: 0.6 }), x: new Glide(0, 1), now: 0, colors: new KeyColors(), laneCount: 0, spanCount: 0, dropped: 0, lastBorn: -Infinity, decimals: 0, missing };
}

interface Raw {
  key: string;
  start: number;
  end: number | null;
  text: string;
  value: number | null;
}

function rawRows(rows: readonly Row[], s: TimelineSpec): Raw[] {
  const out: Raw[] = [];
  for (const row of rows) {
    const start = toTime(row[s.time]);
    if (start === null) continue;
    out.push({
      key: keyText(row[s.key]),
      start,
      end: s.end ? toTime(row[s.end]) : null,
      text: s.state ? cellText(row[s.state]).trim() : "",
      value: s.value ? toNumber(row[s.value]) : null,
    });
  }
  out.sort((a, b) => a.start - b.start);
  return out;
}

function stateOf(raw: Raw, s: TimelineSpec): State | null {
  return stateOfText(raw.text) ?? stateOfValue(raw.value, s.rules);
}

/** Drops rows that repeat the state of the row before them in the same unit, so one state is one span. */
function changes(list: Raw[], s: TimelineSpec): Raw[] {
  const out: Raw[] = [];
  for (const raw of list) {
    const prev = out.at(-1);
    const same = prev?.end === null && raw.end === null && prev.text === raw.text && stateOf(prev, s) === stateOf(raw, s);
    if (!same) out.push(raw);
  }
  return out;
}

function spansOf(all: Raw[], s: TimelineSpec, now: number, born: (id: string) => number): Span[] {
  const list = changes(all, s);
  return list.map((raw, i) => {
    const next = list[i + 1];
    const open = raw.end === null && !next;
    const end = raw.end ?? next?.start ?? Math.max(now, raw.start);
    const id = `${raw.key}|${raw.start}`;
    return { id, key: raw.key, start: raw.start, end, open, text: raw.text, state: stateOf(raw, s), value: raw.value, bornAt: born(id) };
  });
}

function severity(lane: Lane): number {
  const st = lane.current?.state;
  return st ? SEVERITY[st] : 3;
}

function orderLanes(lanes: Lane[], s: TimelineSpec): Lane[] {
  const byName = (a: Lane, b: Lane) => a.key.localeCompare(b.key, "es", { numeric: true });
  if (s.sort === "state") return lanes.sort((a, b) => severity(a) - severity(b) || byName(a, b));
  return lanes.sort(byName);
}

function knownIds(m: TimelineModel): Set<string> {
  const ids = new Set<string>();
  for (const lane of m.lanes.values()) for (const sp of lane.spans) ids.add(sp.id);
  return ids;
}

function groupByKey(raws: readonly Raw[]): Map<string, Raw[]> {
  const byKey = new Map<string, Raw[]>();
  for (const raw of raws) {
    const list = byKey.get(raw.key);
    if (list) list.push(raw);
    else byKey.set(raw.key, [raw]);
  }
  return byKey;
}

/** Names that are not states get a categorical slot in order of appearance. */
function slotNames(m: TimelineModel, lanes: readonly Lane[]) {
  m.colors.keep(lanes.flatMap((lane) => lane.spans.flatMap((sp) => (sp.text && !sp.state ? [sp.text] : []))));
}

function update(prev: TimelineModel | null, r: Reading, s: TimelineSpec, t: number): TimelineModel {
  const missing = missingColumn(r, [s.key, s.time, s.end, s.state, s.value]);
  if (missing) return empty(missing);
  const fresh = !prev || !!prev.missing || !Number.isFinite(t);
  const m = prev && !prev.missing ? prev : empty(null);
  const all = rawRows(r.rows, s);
  const raws = all.slice(-MAX_SPANS);
  const now = Math.max(toTime(r.at) ?? -Infinity, all.at(-1)?.start ?? 0);
  const known = fresh ? null : knownIds(m);
  const born = (id: string) => {
    if (!known || known.has(id)) return -Infinity;
    m.lastBorn = t;
    return t;
  };
  const byKey = groupByKey(raws);
  const lanes = [...byKey].map(([key, list]): Lane => {
    const spans = spansOf(list, s, now, born);
    return { key, spans, current: spans.at(-1) ?? null };
  });
  const kept = orderLanes(lanes, s).slice(0, MAX_LANES);
  slotNames(m, kept);
  m.lanes = new Map(kept.map((l) => [l.key, l]));
  m.order = kept.map((l) => l.key);
  m.rows.set(m.order.map((k, y) => [k, { y }] as const), t);
  m.now = now;
  const span = WINDOW_MS[s.window];
  const first = raws[0]?.start ?? now - 3_600_000;
  const lo = span === null ? first : now - span;
  m.x.to(lo, now > lo ? now : lo + 60_000, fresh);
  m.laneCount = byKey.size;
  m.spanCount = kept.reduce((n, l) => n + l.spans.length, 0);
  m.dropped = all.length - raws.length;
  m.decimals = s.value ? (s.decimals ?? decimalsIn(r.rows, s.value)) : 0;
  return m;
}

/** Normal spans recede so warnings and critical ones stand out. */
function weightOf(sp: Span): number {
  if (sp.state === "ok") return 0.42;
  return sp.state ? 0.92 : 0.7;
}

function colorOf(m: TimelineModel, sp: Span): string {
  if (sp.state) return stateColor(sp.state);
  if (sp.text) return m.colors.color(sp.text);
  return THEME.brandInk;
}

interface Layout {
  x: number;
  y: number;
  w: number;
  h: number;
  labelX: number;
  laneH: number;
  fits: number;
  size: number;
  sx: (t: number) => number;
  st: (x: number) => number;
}

const MIN_LANE_PX = 2.5;

function labelWidth(ctx: CanvasRenderingContext2D, m: TimelineModel, w: number, size: number): number {
  if (!size) return 0;
  ctx.font = font(size, 550);
  let longest = 0;
  for (const k of m.order) longest = Math.max(longest, ctx.measureText(k).width);
  return Math.min(w * 0.28, longest + 12);
}

function legendItems(m: TimelineModel): { label: string; color: string }[] {
  const states = new Set<State>();
  const texts = new Set<string>();
  for (const lane of m.lanes.values()) {
    for (const sp of lane.spans) {
      if (sp.state) states.add(sp.state);
      else if (sp.text) texts.add(sp.text);
    }
  }
  const items = (["critico", "aviso", "ok", "inactivo"] as const).filter((st) => states.has(st)).map((st) => ({ label: STATE_LABEL[st], color: stateColor(st) }));
  return [...items, ...[...texts].map((tx) => ({ label: tx, color: m.colors.color(tx) }))];
}

function layoutOf(ctx: CanvasRenderingContext2D, m: TimelineModel, f: Frame, top: number): Layout {
  const level = detail(f);
  const side = level === "far" ? Math.max(10, f.h * 0.06) : 12;
  const bottom = level === "far" ? side : 22;
  const legendH = level === "near" && legendItems(m).length ? 20 : 0;
  const y = top + (level === "far" ? 0 : 6) + legendH;
  const h = Math.max(10, f.body.y + f.body.h - bottom - y);
  const n = Math.max(1, m.order.length);
  const fits = Math.max(1, Math.min(n, Math.floor(h / (MIN_LANE_PX * f.px))));
  const laneH = h / fits;
  const raw = Math.max(8, Math.min(12, laneH * 0.8));
  const size = level !== "far" && raw / f.px >= 6.5 && laneH >= raw * 0.95 ? raw : 0;
  const labelX = f.body.x + side;
  const x = labelX + labelWidth(ctx, m, f.body.w - side * 2, size);
  const w = Math.max(10, f.body.x + f.body.w - side - x);
  const span = m.x.hi - m.x.lo || 1;
  return { x, y, w, h, labelX, laneH, fits, size, sx: (t) => x + ((t - m.x.lo) / span) * w, st: (px) => m.x.lo + ((px - x) / w) * span };
}

function spanBox(sp: Span, L: Layout, f: Frame, y: number) {
  const gap = L.laneH > 5 * f.px ? Math.max(f.px, L.laneH * 0.14) : 0;
  const x0 = L.sx(sp.start);
  let x1 = L.sx(sp.end);
  const grow = progress(f, sp.bornAt, ENTER_S);
  x1 = x0 + (x1 - x0) * grow;
  const tick = x1 - x0 < 1.5 * f.px;
  const w = tick ? Math.max(2 * f.px, 1.5) : x1 - x0;
  return { x: tick ? x0 - w / 2 : x0, y: y + gap / 2, w, h: L.laneH - gap, alpha: grow };
}

function drawLane(ctx: CanvasRenderingContext2D, m: TimelineModel, L: Layout, f: Frame, lane: Lane, y: number, hover: string | null) {
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.035)`;
  ctx.fillRect(L.x, y + L.laneH * 0.07, L.w, L.laneH * 0.86);
  for (const sp of lane.spans) {
    if (sp.end < m.x.lo || sp.start > m.x.hi) continue;
    const b = spanBox(sp, L, f, y);
    ctx.globalAlpha = b.alpha * (hover && hover !== sp.id ? 0.55 : 1);
    ctx.fillStyle = withAlpha(colorOf(m, sp), weightOf(sp));
    ctx.fillRect(b.x, b.y, b.w, b.h);
  }
  ctx.globalAlpha = 1;
}

function drawLaneLabel(ctx: CanvasRenderingContext2D, L: Layout, lane: Lane, y: number) {
  ctx.font = font(L.size, 550);
  ctx.textBaseline = "middle";
  ctx.fillStyle = lane.current?.state === "critico" ? THEME.ink : THEME.muted;
  ctx.fillText(fit(ctx, lane.key, L.x - L.labelX - 10), L.labelX, y + L.laneH / 2);
}

function drawLanes(ctx: CanvasRenderingContext2D, m: TimelineModel, L: Layout, f: Frame, hover: string | null) {
  ctx.save();
  ctx.beginPath();
  ctx.rect(L.labelX, L.y, L.x + L.w - L.labelX, L.fits * L.laneH);
  ctx.clip();
  for (const r of m.rows.all()) {
    const y = L.y + r.v.y * L.laneH;
    if (y >= L.y + L.fits * L.laneH - 0.5 || y + L.laneH < L.y) continue;
    const lane = m.lanes.get(r.key);
    if (!lane) continue;
    ctx.save();
    ctx.globalAlpha *= r.alpha;
    ctx.beginPath();
    ctx.rect(L.x, y, L.w, L.laneH);
    ctx.save();
    ctx.clip();
    drawLane(ctx, m, L, f, lane, y, hover);
    ctx.restore();
    if (L.size) drawLaneLabel(ctx, L, lane, y);
    ctx.restore();
  }
  ctx.restore();
}

/** "45 s", "12 min", "3 h 05 min", "2 d 4 h". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `${h} h ${String(min % 60).padStart(2, "0")} min`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

function laneAt(m: TimelineModel, L: Layout, py: number): Lane | null {
  const i = Math.floor((py - L.y) / L.laneH);
  if (i < 0 || i >= L.fits) return null;
  for (const r of m.rows.all()) if (r.phase !== "exit" && Math.round(r.v.y) === i) return m.lanes.get(r.key) ?? null;
  return null;
}

function hoverOf(m: TimelineModel, L: Layout, f: Frame, p: { x: number; y: number } | null): Span | null {
  if (!p || p.x < L.x || p.x > L.x + L.w) return null;
  const lane = laneAt(m, L, p.y);
  if (!lane) return null;
  const t = L.st(p.x);
  const slack = (4 * f.px * (m.x.hi - m.x.lo)) / L.w;
  let best: Span | null = null;
  for (const sp of lane.spans) {
    if (t >= sp.start - slack && t <= sp.end + slack) best = sp;
    if (sp.start <= t && t <= sp.end) return sp;
  }
  return best;
}

function tipLines(m: TimelineModel, s: TimelineSpec, sp: Span): TipLine[] {
  const lines: TipLine[] = [];
  const name = sp.state ? STATE_LABEL[sp.state] : sp.text;
  if (sp.text || sp.state) lines.push({ label: "Estado", value: sp.text || name, color: colorOf(m, sp) });
  if (sp.value !== null) lines.push({ label: "Valor", value: withUnit(num(sp.value, m.decimals), s.unit) });
  lines.push({ label: "Desde", value: full(new Date(sp.start)) }, { label: "Hasta", value: sp.open ? "ahora" : full(new Date(sp.end)) });
  if (sp.end > sp.start) lines.push({ label: "Duración", value: duration(sp.end - sp.start) });
  return lines;
}

function drawHover(ctx: CanvasRenderingContext2D, m: TimelineModel, s: TimelineSpec, L: Layout, f: Frame, sp: Span) {
  const mark = m.rows.get(sp.key);
  if (!mark) return;
  const y = L.y + mark.v.y * L.laneH;
  const b = spanBox(sp, L, f, y);
  ctx.strokeStyle = THEME.ink;
  ctx.lineWidth = 1.5 * f.px;
  ctx.strokeRect(b.x, b.y, b.w, b.h);
  const x = f.hover ? Math.min(Math.max(f.hover.x, b.x), b.x + b.w) : b.x;
  tooltip(ctx, { title: sp.key, lines: tipLines(m, s, sp) }, { x, y: y + L.laneH / 2 }, f.body);
}

function noteOf(m: TimelineModel, L: Layout): string {
  const parts: string[] = [];
  const hidden = m.laneCount - Math.min(L.fits, m.order.length);
  if (hidden > 0) parts.push(`y ${num(hidden)} unidades más`);
  if (m.dropped > 0) parts.push(`últimos ${num(MAX_SPANS)} tramos`);
  return parts.join(" · ");
}

function critical(m: TimelineModel): number {
  let n = 0;
  for (const lane of m.lanes.values()) if (lane.current?.state === "critico") n++;
  return n;
}

/** Title, then the unit count and how many are critical now; returns the y below them. */
function farHeading(ctx: CanvasRenderingContext2D, m: TimelineModel, s: TimelineSpec, f: Frame): number {
  const top = farTitle(ctx, kind.title(s), f);
  const size = Math.max(9, Math.min(24, f.h * 0.055));
  const crit = critical(m);
  const tail = crit ? ` · ${num(crit)} en crítico` : "";
  ctx.font = font(size, 550);
  ctx.textBaseline = "top";
  ctx.fillStyle = crit ? stateColor("critico") : THEME.faint;
  const pad = Math.max(10, f.h * 0.06);
  ctx.fillText(fit(ctx, `${num(m.laneCount)} unidades${tail}`, f.w - pad * 2), pad, top - size * 0.2);
  return top + size * 1.2;
}

function drawChrome(ctx: CanvasRenderingContext2D, m: TimelineModel, s: TimelineSpec, L: Layout, f: Frame, hover: Span | null) {
  const level = detail(f);
  if (level === "far") return;
  timeAxis(ctx, [m.x.lo, m.x.hi], { x: L.x, w: L.w, y: L.y + L.fits * L.laneH + 6 }, level === "near" ? noteOf(m, L) : "");
  if (level === "near") {
    const items = legendItems(m);
    if (items.length) legend(ctx, items, L.labelX, f.body.y + 6, f.body.w - 24);
  }
  if (hover) drawHover(ctx, m, s, L, f, hover);
}

function draw(ctx: CanvasRenderingContext2D, m: TimelineModel, s: TimelineSpec, f: Frame): boolean {
  if (m.missing) {
    missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.lanes.size && !m.rows.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const level = detail(f);
  const moving = m.rows.step(f.t, f.reduced);
  const sliding = m.x.step(f, 4);
  const top = level === "far" ? farHeading(ctx, m, s, f) : f.body.y;
  const L = layoutOf(ctx, m, f, top);
  const hover = level === "far" ? null : hoverOf(m, L, f, f.hover);
  drawLanes(ctx, m, L, f, hover?.id ?? null);
  drawChrome(ctx, m, s, L, f, hover);
  const entering = !f.reduced && f.t - m.lastBorn < ENTER_S;
  return moving || sliding || entering;
}

const STATES = ["en ruta", "detenido", "en ruta", "en ruta", "sin señal", "en ruta", "detenido"];
const UNITS = 12;

/** State changes of a few units over the last 3 hours before minute `step`. */
function sampleRowsAt(step: number) {
  const end = Date.UTC(2026, 0, 1, 12) + step * 60_000;
  const rows: Record<string, unknown>[] = [];
  for (let u = 0; u < UNITS; u++) {
    let t = end - 180 * 60_000 + Math.floor((noise(u * 3) + 1) * 600_000);
    let i = u;
    while (t < end) {
      const estado = STATES[Math.floor((noise(u * 31 + i) + 1) * 3.5) % STATES.length];
      rows.push({ unidad: `U-${101 + u}`, desde: new Date(t).toISOString(), estado });
      t += Math.round(8 + 22 * (noise(u * 7 + i) + 1)) * 60_000;
      i++;
    }
  }
  return { ...sampleReading(rows), at: new Date(end).toISOString() };
}

export const kind: LiveKind<TimelineSpec, TimelineModel> = {
  ...info,
  update,
  draw,
  sample: (step = 0) => ({
    reading: sampleRowsAt(step * 4),
    spec: { key: "unidad", time: "desde", end: null, state: "estado", value: null, label: "Estado de la flota", unit: "", decimals: null, window: "auto", sort: "name", rules: [] },
  }),
  hit(m, _s, f, p) {
    const ctx = measureCtx();
    if (!ctx || m.missing || !m.lanes.size || detail(f) === "far") return null;
    return hoverOf(m, layoutOf(ctx, m, f, f.body.y), f, p)?.id ?? null;
  },
  summary(m, s) {
    const name = `Línea de tiempo «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.lanes.size) return `${name}: sin datos.`;
    const states = (["critico", "aviso"] as const)
      .map((st) => [st, [...m.lanes.values()].filter((l) => l.current?.state === st).map((l) => l.key)] as const)
      .filter(([, keys]) => keys.length)
      .map(([st, keys]) => `${keys.length} en ${STATE_LABEL[st].toLowerCase()} (${keys.slice(0, 3).join(", ")}${keys.length > 3 ? "…" : ""})`);
    const now = states.length ? `; ahora ${states.join(", ")}` : "";
    const capped = m.laneCount > m.lanes.size ? ` (de ${num(m.laneCount)})` : "";
    return `${name}: ${num(m.lanes.size)} unidades${capped}, ${num(m.spanCount)} tramos de ${full(new Date(m.x.tlo))} a ${full(new Date(m.now))}${now}.`;
  },
};

export type { TimelineSpec };
