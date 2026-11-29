import { forceCollide, forceSimulation, forceX, forceY, type Simulation, type SimulationNodeDatum } from "d3-force";
import { interpolateRgb } from "d3-interpolate";
import { scaleLinear } from "d3-scale";
import { z } from "zod";
import type { Reading } from "../../live/data";
import { THEME } from "../../theme";
import { rulesSchema, STATE_LABEL, stateColor, stateOfText, stateOfValue, withAlpha, type Rule, type State } from "./color";
import { cornerNote, farTitle, fit, font, legend, message, noise, sampleReading, tooltip, type Tip } from "./draw";
import { compact, full, num, withUnit } from "./format";
import { detail, Glide, progress } from "./marks";
import { decimalsIn, latestByKey, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  key: z.string().min(1),
  value: z.string().min(1),
  time: z.string().min(1).nullable().default(null),
  state: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  rules: rulesSchema,
  min: z.number().nullable().default(null),
  max: z.number().nullable().default(null),
});

export type BeeswarmSpec = z.output<typeof spec>;

interface Dot extends SimulationNodeDatum {
  key: string;
  value: number;
  state: State | null;
  /** State before the latest change, and when it changed (seconds). */
  was: State | null;
  stateAt: number;
  t: number | null;
  born: number;
  placed: boolean;
  x: number;
  y: number;
}

interface Leaving {
  key: string;
  x: number;
  y: number;
  state: State | null;
  since: number;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface BeeswarmModel {
  dots: Map<string, Dot>;
  leaving: Leaving[];
  sim: Simulation<Dot, undefined>;
  box: Box | null;
  x: Glide;
  /** Rows with a number before the cap. */
  total: number;
  counts: Record<State, number>;
  decimals: number;
  missing: string | null;
  /** The next draw lays out every dot at once, without motion. */
  settle: boolean;
}

export const MAX_DOTS = 2000;
const ENTER_S = 0.5;
const RING_S = 1.2;
const LEAVE_S = 0.6;
const STATE_S = 0.6;
const LABELS = 6;
const SETTLE_TICKS = 90;
const REFIT_TICKS = 20;
const SEVERITY: Record<State, number> = { critico: 2, aviso: 1, ok: 0 };

function empty(missing: string | null): BeeswarmModel {
  const sim = forceSimulation<Dot>([]).alphaDecay(0.045).velocityDecay(0.35).stop();
  return { dots: new Map(), leaving: [], sim, box: null, x: new Glide(0, 1), total: 0, counts: { ok: 0, aviso: 0, critico: 0 }, decimals: 0, missing, settle: true };
}

/** A stable pseudo-random order of keys, so the sample of a capped reading keeps the same dots. */
function hashOf(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ (key.codePointAt(i) ?? 0), 16777619);
  return h >>> 0;
}

interface Item {
  key: string;
  value: number;
  state: State | null;
  t: number | null;
}

function itemsOf(r: Reading, s: BeeswarmSpec): Item[] {
  const out: Item[] = [];
  for (const e of latestByKey(r.rows, s.key, s.value, s.time).values()) {
    if (e.value === null) continue;
    const state = stateOfValue(e.value, s.rules) ?? (s.state ? stateOfText(e.row[s.state]) : null);
    out.push({ key: e.key, value: e.value, state, t: e.t });
  }
  return out;
}

/** All flagged items and a stable sample of the rest, at most MAX_DOTS. */
function capped(items: Item[]): Item[] {
  if (items.length <= MAX_DOTS) return items;
  const flagged = items.filter((i) => i.state === "aviso" || i.state === "critico");
  const rest = items.filter((i) => i.state !== "aviso" && i.state !== "critico").sort((a, b) => hashOf(a.key) - hashOf(b.key));
  return [...flagged.slice(0, MAX_DOTS), ...rest.slice(0, Math.max(0, MAX_DOTS - flagged.length))];
}

function domainOf(items: Item[], s: BeeswarmSpec): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const i of items) {
    lo = Math.min(lo, i.value);
    hi = Math.max(hi, i.value);
  }
  if (!Number.isFinite(lo)) [lo, hi] = [0, 1];
  const span = hi - lo || Math.abs(hi) || 1;
  for (const r of s.rules) {
    for (const b of [r.min, r.max]) if (b !== null && b > lo - span && b < hi + span) [lo, hi] = [Math.min(lo, b), Math.max(hi, b)];
  }
  if (lo === hi) [lo, hi] = [lo - 1, hi + 1];
  const [nlo, nhi] = scaleLinear().domain([lo, hi]).nice(6).domain();
  return [s.min ?? nlo, s.max ?? nhi];
}

function moveDots(m: BeeswarmModel, items: Item[], t: number) {
  const next = new Map<string, Dot>();
  for (const it of items) {
    const old = m.dots.get(it.key);
    if (old) {
      if (old.state !== it.state) Object.assign(old, { was: old.state, stateAt: t });
      Object.assign(old, { value: it.value, state: it.state, t: it.t });
      next.set(it.key, old);
    } else {
      next.set(it.key, { key: it.key, value: it.value, state: it.state, was: it.state, stateAt: -Infinity, t: it.t, born: t, placed: false, x: Number.NaN, y: Number.NaN });
    }
  }
  for (const d of m.dots.values()) {
    if (!next.has(d.key) && d.placed && Number.isFinite(t)) m.leaving.push({ key: d.key, x: d.x, y: d.y, state: d.state, since: t });
  }
  m.dots = next;
}

function update(prev: BeeswarmModel | null, r: Reading, s: BeeswarmSpec, t: number): BeeswarmModel {
  const missing = missingColumn(r, [s.key, s.value, s.time, s.state]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const all = itemsOf(r, s);
  const items = capped(all);
  moveDots(m, items, t);
  m.sim.nodes([...m.dots.values()]);
  if (!Number.isFinite(t) || !prev || prev.missing) m.settle = true;
  else m.sim.alpha(Math.max(m.sim.alpha(), 0.45));
  m.leaving = m.leaving.filter((l) => !m.dots.has(l.key));
  const [lo, hi] = domainOf(items, s);
  m.x.to(lo, hi, m.settle);
  m.total = all.length;
  m.counts = { ok: 0, aviso: 0, critico: 0 };
  for (const i of all) if (i.state) m.counts[i.state]++;
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  return m;
}

const hasStates = (m: BeeswarmModel, s: BeeswarmSpec) => s.rules.length > 0 || m.counts.aviso + m.counts.critico + m.counts.ok > 0;

function nearBox(m: BeeswarmModel, s: BeeswarmSpec, f: Frame): Box {
  const top = f.body.y + 10 + (hasStates(m, s) ? 20 : 0);
  return { x: f.body.x + 16, y: top, w: Math.max(20, f.body.w - 32), h: Math.max(20, f.body.y + f.body.h - 26 - top) };
}

function radiusOf(m: BeeswarmModel, box: Box): number {
  const n = Math.max(1, m.dots.size);
  const r = Math.sqrt((box.w * box.h * 0.32) / (n * Math.PI));
  return Math.max(2, Math.min(7, r));
}

const sameBox = (a: Box | null, b: Box) => !!a && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;

function scaleOf(m: BeeswarmModel, box: Box) {
  return scaleLinear().domain([m.x.lo, m.x.hi]).range([box.x, box.x + box.w]).clamp(true);
}

function applyForces(m: BeeswarmModel, box: Box) {
  const sx = scaleOf(m, box);
  const r = radiusOf(m, box);
  m.sim
    .force("x", forceX<Dot>((d) => sx(d.value)).strength(0.9))
    .force("y", forceY<Dot>(box.y + box.h / 2).strength(0.07))
    .force("collide", forceCollide<Dot>(r + 0.7).strength(0.9).iterations(2));
}

/** Maps positions from the box of the last draw to `box`, after a resize or a change of view. */
function fitBox(m: BeeswarmModel, box: Box) {
  const old = m.box;
  m.box = box;
  applyForces(m, box);
  if (!old) return;
  for (const d of m.dots.values()) {
    if (!d.placed) continue;
    d.x = box.x + ((d.x - old.x) / old.w) * box.w;
    d.y = box.y + ((d.y - old.y) / old.h) * box.h;
  }
  const alpha = m.sim.alpha();
  m.sim.alpha(0.3);
  m.sim.tick(REFIT_TICKS);
  m.sim.alpha(alpha);
}

function placeNew(m: BeeswarmModel, box: Box) {
  const sx = scaleOf(m, box);
  for (const d of m.dots.values()) {
    if (d.placed) continue;
    d.x = sx(d.value);
    d.y = box.y + box.h / 2 + noise(hashOf(d.key) % 9973) * box.h * 0.3;
    d.vx = 0;
    d.vy = 0;
    d.placed = true;
  }
}

function keepInside(m: BeeswarmModel, box: Box) {
  const r = radiusOf(m, box);
  for (const d of m.dots.values()) {
    d.y = Math.max(box.y + r, Math.min(box.y + box.h - r, d.y));
    d.x = Math.max(box.x, Math.min(box.x + box.w, d.x));
  }
}

/** Advances the layout to this frame; returns true while dots still travel. */
function stepLayout(m: BeeswarmModel, box: Box, f: Frame): boolean {
  if (!sameBox(m.box, box)) fitBox(m, box);
  const gliding = m.x.step(f);
  if (gliding) {
    applyForces(m, box);
    m.sim.alpha(Math.max(m.sim.alpha(), 0.1));
  }
  placeNew(m, box);
  if (m.settle || f.reduced) {
    m.sim.alpha(m.settle ? 1 : m.sim.alpha());
    let n = m.settle ? SETTLE_TICKS : 300;
    while (n-- > 0 && m.sim.alpha() > m.sim.alphaMin()) m.sim.tick();
    m.sim.alpha(0);
    m.settle = false;
  } else if (m.sim.alpha() > m.sim.alphaMin()) {
    m.sim.tick(Math.max(1, Math.min(3, Math.round(f.dt * 60))));
  }
  keepInside(m, box);
  return gliding || m.sim.alpha() > m.sim.alphaMin();
}

function dotColor(state: State | null): string {
  return state ? stateColor(state) : withAlpha(THEME.brandInk, 0.5);
}

function colorNow(d: Dot, f: Frame): string {
  const k = progress(f, d.stateAt, STATE_S);
  return k >= 1 ? dotColor(d.state) : interpolateRgb(dotColor(d.was), dotColor(d.state))(k);
}

function drawBands(ctx: CanvasRenderingContext2D, m: BeeswarmModel, rules: readonly Rule[], box: Box) {
  const sx = scaleOf(m, box);
  for (const r of rules) {
    if (r.state === "ok") continue;
    const x0 = sx(r.min ?? m.x.lo);
    const x1 = sx(r.max ?? m.x.hi);
    if (x1 - x0 < 0.5) continue;
    ctx.fillStyle = withAlpha(stateColor(r.state), 0.08);
    ctx.fillRect(x0, box.y - 4, x1 - x0, box.h + 8);
    ctx.fillStyle = withAlpha(stateColor(r.state), 0.5);
    ctx.fillRect(x0, box.y - 4, Math.max(1, (box.w / 400) * 1.5), box.h + 8);
  }
}

function drawAxis(ctx: CanvasRenderingContext2D, m: BeeswarmModel, s: BeeswarmSpec, box: Box, f: Frame) {
  const sx = scaleOf(m, box);
  const y = box.y + box.h + 6;
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.12)`;
  ctx.lineWidth = f.px;
  ctx.beginPath();
  ctx.moveTo(box.x, y);
  ctx.lineTo(box.x + box.w, y);
  ctx.stroke();
  ctx.font = font(10.5);
  ctx.fillStyle = THEME.faint;
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  const ticks = sx.ticks(Math.max(2, Math.floor(box.w / 80)));
  ticks.forEach((v, i) => {
    const text = i === ticks.length - 1 ? withUnit(compact(v, m.decimals), s.unit) : compact(v, m.decimals);
    const half = ctx.measureText(text).width / 2;
    ctx.fillText(text, Math.max(box.x + half, Math.min(box.x + box.w - half, sx(v))), y + 4);
  });
  ctx.textAlign = "left";
}

function drawLeaving(ctx: CanvasRenderingContext2D, m: BeeswarmModel, r: number, f: Frame): boolean {
  m.leaving = m.leaving.filter((l) => progress(f, l.since, LEAVE_S) < 1);
  for (const l of m.leaving) {
    const k = progress(f, l.since, LEAVE_S);
    ctx.globalAlpha = 1 - k;
    ctx.fillStyle = dotColor(l.state);
    ctx.beginPath();
    ctx.arc(l.x, l.y, r * (1 - 0.5 * k), 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  return m.leaving.length > 0;
}

function drawRing(ctx: CanvasRenderingContext2D, d: Dot, r: number, color: string, f: Frame): boolean {
  const since = Math.max(d.born, d.state && d.state !== "ok" ? d.stateAt : -Infinity);
  const q = (f.t - since) / RING_S;
  if (f.reduced || q < 0 || q >= 1) return false;
  ctx.strokeStyle = withAlpha(color, 0.7 * (1 - q));
  ctx.lineWidth = 1.2 * Math.min(1.5, f.px);
  ctx.beginPath();
  ctx.arc(d.x, d.y, r + 10 * q, 0, Math.PI * 2);
  ctx.stroke();
  return true;
}

/** Calm dots first, then by severity, so warnings stay on top. */
function drawOrder(m: BeeswarmModel): Dot[] {
  return [...m.dots.values()].sort((a, b) => (a.state ? SEVERITY[a.state] : -1) - (b.state ? SEVERITY[b.state] : -1));
}

function drawDots(ctx: CanvasRenderingContext2D, m: BeeswarmModel, box: Box, f: Frame, hover: string | null): boolean {
  const r = radiusOf(m, box);
  let busy = drawLeaving(ctx, m, r, f);
  for (const d of drawOrder(m)) {
    const grow = progress(f, d.born, ENTER_S);
    const color = colorNow(d, f);
    if (grow < 1 || progress(f, d.stateAt, STATE_S) < 1) busy = true;
    ctx.globalAlpha = hover && hover !== d.key ? 0.35 : 1;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(d.x, d.y, Math.max(0.1, r * grow), 0, Math.PI * 2);
    ctx.fill();
    if (drawRing(ctx, d, r, color, f)) busy = true;
  }
  ctx.globalAlpha = 1;
  return busy;
}

function drawLabels(ctx: CanvasRenderingContext2D, m: BeeswarmModel, box: Box) {
  const r = radiusOf(m, box);
  const flagged = [...m.dots.values()].filter((d) => d.state === "critico").sort((a, b) => b.value - a.value).slice(0, LABELS);
  const taken: Box[] = [];
  ctx.font = font(10.5, 600);
  ctx.textBaseline = "bottom";
  ctx.fillStyle = THEME.ink;
  for (const d of flagged) {
    const w = ctx.measureText(d.key).width;
    const x = Math.max(box.x, Math.min(box.x + box.w - w, d.x - w / 2));
    const y = d.y - r - 3;
    const rect = { x, y: y - 12, w, h: 12 };
    if (rect.y < box.y - 10 || taken.some((t) => t.x < rect.x + rect.w && rect.x < t.x + t.w && t.y < rect.y + rect.h && rect.y < t.y + t.h)) continue;
    taken.push(rect);
    ctx.fillText(d.key, x, y);
  }
}

function stateLegend(m: BeeswarmModel): { label: string; color: string }[] {
  return (["critico", "aviso", "ok"] as const).filter((s) => m.counts[s] > 0).map((s) => ({ label: `${STATE_LABEL[s]} ${num(m.counts[s])}`, color: stateColor(s) }));
}

function hoveredDot(m: BeeswarmModel, box: Box, p: { x: number; y: number } | null): Dot | null {
  if (!p) return null;
  const r = radiusOf(m, box) + 4;
  let best: Dot | null = null;
  let bestD = r * r;
  for (const d of m.dots.values()) {
    const dd = (d.x - p.x) ** 2 + (d.y - p.y) ** 2;
    if (dd <= bestD) {
      best = d;
      bestD = dd;
    }
  }
  return best;
}

function tipOf(m: BeeswarmModel, s: BeeswarmSpec, d: Dot): Tip {
  const lines = [{ label: "Valor", value: withUnit(num(d.value, m.decimals), s.unit), color: dotColor(d.state) }];
  if (d.state) lines.push({ label: "Estado", value: STATE_LABEL[d.state], color: stateColor(d.state) });
  return { title: d.key, lines, foot: d.t === null ? undefined : full(new Date(d.t)) };
}

function flaggedLine(m: BeeswarmModel): string {
  const parts: string[] = [];
  if (m.counts.critico) parts.push(`${num(m.counts.critico)} en crítico`);
  if (m.counts.aviso) parts.push(`${num(m.counts.aviso)} en aviso`);
  if (parts.length) return parts.join(" · ");
  return m.counts.ok ? `Todo normal · ${num(m.total)}` : `${num(m.total)} elementos`;
}

function drawFar(ctx: CanvasRenderingContext2D, m: BeeswarmModel, s: BeeswarmSpec, f: Frame): boolean {
  let y = farTitle(ctx, kind.title(s), f);
  const pad = Math.max(10, f.h * 0.06);
  const size = Math.max(12, Math.min(f.h * 0.13, f.w * 0.07, 64));
  ctx.font = font(size, 650);
  ctx.fillStyle = m.counts.critico ? stateColor("critico") : THEME.ink;
  ctx.textBaseline = "top";
  ctx.fillText(fit(ctx, flaggedLine(m), f.w - pad * 2), pad, y);
  y += size * 1.35;
  const box = { x: pad, y: y + 4, w: Math.max(20, f.w - pad * 2), h: Math.max(10, f.h - y - pad - 4) };
  const busy = stepLayout(m, box, f);
  if (s.rules.length) drawBands(ctx, m, s.rules, box);
  return drawDots(ctx, m, box, f, null) || busy;
}

function drawNear(ctx: CanvasRenderingContext2D, m: BeeswarmModel, s: BeeswarmSpec, f: Frame): boolean {
  const box = nearBox(m, s, f);
  const busy = stepLayout(m, box, f);
  if (hasStates(m, s)) legend(ctx, stateLegend(m), box.x, f.body.y + 6, box.w);
  if (s.rules.length) drawBands(ctx, m, s.rules, box);
  drawAxis(ctx, m, s, box, f);
  const hover = hoveredDot(m, box, f.hover);
  const moving = drawDots(ctx, m, box, f, hover?.key ?? null);
  if (detail(f) === "near" && !hover) drawLabels(ctx, m, box);
  if (m.total > m.dots.size) cornerNote(ctx, `${num(m.dots.size)} de ${num(m.total)}`, f);
  if (hover) {
    const r = radiusOf(m, box);
    ctx.strokeStyle = THEME.ink;
    ctx.lineWidth = 1.5 * Math.min(1.5, f.px);
    ctx.beginPath();
    ctx.arc(hover.x, hover.y, r + 2.5, 0, Math.PI * 2);
    ctx.stroke();
    tooltip(ctx, tipOf(m, s, hover), { x: hover.x + r, y: hover.y }, f.body);
  }
  return moving || busy;
}

function draw(ctx: CanvasRenderingContext2D, m: BeeswarmModel, s: BeeswarmSpec, f: Frame): boolean {
  if (m.missing) {
    message(ctx, `Falta la columna «${m.missing}»`, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.dots.size && !m.leaving.length) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  return detail(f) === "far" ? drawFar(ctx, m, s, f) : drawNear(ctx, m, s, f);
}

function summary(m: BeeswarmModel, s: BeeswarmSpec): string {
  const name = `Enjambre «${kind.title(s)}»`;
  if (m.missing) return `${name}: falta la columna «${m.missing}».`;
  if (!m.dots.size) return `${name}: sin datos.`;
  const dots = [...m.dots.values()];
  const values = dots.map((d) => d.value);
  const range = `de ${num(Math.min(...values), m.decimals)} a ${withUnit(num(Math.max(...values), m.decimals), s.unit)}`;
  const text = (d: Dot) => `${d.key} ${withUnit(num(d.value, m.decimals), s.unit)}`;
  const worst = dots.filter((d) => d.state === "critico" || d.state === "aviso").sort((a, b) => SEVERITY[b.state!] - SEVERITY[a.state!] || b.value - a.value);
  let tail: string;
  if (worst.length) {
    const counts = [m.counts.critico ? `${m.counts.critico} en crítico` : "", m.counts.aviso ? `${m.counts.aviso} en aviso` : ""].filter(Boolean).join(", ");
    tail = `${counts} (${worst.slice(0, 3).map(text).join(", ")})`;
  } else {
    tail = `mayores: ${dots.toSorted((a, b) => b.value - a.value).slice(0, 3).map(text).join(", ")}`;
  }
  const shown = m.total > m.dots.size ? ` (se muestran ${num(m.dots.size)})` : "";
  return `${name}: ${num(m.total)} elementos${shown} ${range}; ${tail}.`;
}

const SAMPLE_RULES: Rule[] = [
  { min: 8, max: null, state: "critico" },
  { min: 6, max: 8, state: "aviso" },
];

export const kind: LiveKind<BeeswarmSpec, BeeswarmModel> = {
  id: "beeswarm",
  label: "Enjambre",
  category: "Estado",
  description: "Un punto por elemento sobre su valor; se ve quién está fuera de rango ahora",
  sample: (step = 0) => ({
    reading: sampleReading(
      Array.from({ length: 60 }, (_, u) => {
        const drift = u % 11 === 3 ? 3.4 + 3 * Math.sin(step / 2 + u) : 0;
        const temp = 3.2 + 1.1 * Math.sin(step / 3 + u * 0.7) + 0.4 * noise(step * 60 + u) + drift;
        return { unidad: `U-${101 + u}`, temperatura: temp.toFixed(2) };
      }),
    ),
    spec: { key: "unidad", value: "temperatura", time: null, state: null, label: "Temperatura por unidad", unit: "°C", decimals: 1, rules: SAMPLE_RULES, min: null, max: null },
  }),
  icon: "M2 13.5h12M4 10.5h.01M6.5 9h.01M6.5 11.5h.01M9 10h.01M9 7.5h.01M11.5 10.5h.01M13 8h.01",
  roles: [
    { id: "key", label: "Elemento", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "time", label: "Tiempo", type: "time", required: false },
    { id: "state", label: "Estado", type: "text", required: false, auto: true },
  ],
  options: [
    { id: "min", label: "Mínimo del eje", type: "number", min: -1e12, max: 1e12 },
    { id: "max", label: "Máximo del eje", type: "number", min: -1e12, max: 1e12 },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 260 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit(m, s, f, p) {
    if (m.missing || detail(f) === "far") return null;
    return hoveredDot(m, m.box ?? nearBox(m, s, f), p)?.key ?? null;
  },
  summary,
};
