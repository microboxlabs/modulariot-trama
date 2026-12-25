import { z } from "zod";
import type { Reading } from "../../live/data";
import { cellText } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, rulesSchema, STATE_LABEL, stateColor, stateOfValue, withAlpha, type State } from "./color";
import { farTitle, fit, font, legend, measureCtx, message, noise, sampleReading, tooltip, type Tip, missingMessage } from "./draw";
import { compact, full, num, withUnit } from "./format";
import { detail, Glide, Marks, progress, type Mark } from "./marks";
import { decimalsIn, latestByKey, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  key: z.string().min(1),
  value: z.string().min(1),
  time: z.string().min(1).nullable().default(null),
  category: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  limit: z.number().int().min(3).max(40).default(10),
  order: z.enum(["desc", "asc"]).default("desc"),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  rules: rulesSchema,
});

export type RankingSpec = z.output<typeof spec>;

interface Entry {
  key: string;
  value: number;
  rank: number;
  /** Rank in the reading before, and when the rank changed (seconds). */
  was: number | null;
  movedAt: number;
  category: string | null;
  state: State | null;
  t: number | null;
}

type BarV = { y: number; v: number };

export interface RankingModel {
  bars: Marks<BarV>;
  entries: Map<string, Entry>;
  x: Glide;
  colors: KeyColors;
  count: number;
  total: number;
  decimals: number;
  missing: string | null;
}

const MOVE_NOTE_S = 2.5;

function empty(missing: string | null, limit: number): RankingModel {
  const off = limit + 0.6;
  const bars = new Marks<BarV>({ enter: (to) => ({ y: off, v: to.v * 0.2 }), exit: (v) => ({ y: off, v: v.v }) });
  return { bars, entries: new Map(), x: new Glide(0, 1), colors: new KeyColors(), count: 0, total: 0, decimals: 0, missing };
}

function update(prev: RankingModel | null, r: Reading, s: RankingSpec, t: number): RankingModel {
  const missing = missingColumn(r, [s.key, s.value, s.time, s.category]);
  if (missing) return empty(missing, s.limit);
  const m = prev && !prev.missing ? prev : empty(null, s.limit);
  const latest = [...latestByKey(r.rows, s.key, s.value, s.time).values()].filter((e) => e.value !== null);
  const dir = s.order === "desc" ? -1 : 1;
  latest.sort((a, b) => dir * (a.value! - b.value!) || a.key.localeCompare(b.key, "es"));
  const top = latest.slice(0, s.limit);
  const entries = new Map<string, Entry>();
  top.forEach((e, rank) => {
    const old = m.entries.get(e.key);
    const moved = !!old && old.rank !== rank;
    entries.set(e.key, {
      key: e.key,
      value: e.value!,
      rank,
      was: moved ? old.rank : (old?.was ?? null),
      movedAt: moved ? t : (old?.movedAt ?? -Infinity),
      category: s.category ? cellText(e.row[s.category]) || "—" : null,
      state: stateOfValue(e.value, s.rules),
      t: e.t,
    });
  });
  m.bars.set([...entries.values()].map((e) => [e.key, { y: e.rank, v: e.value }] as const), t);
  m.entries = entries;
  // Group colours follow the groups' alphabetical order, so two rankings with the same groups share colours.
  if (s.category) m.colors.keep([...new Set(latest.map((e) => cellText(e.row[s.category!]) || "—"))].sort((a, b) => a.localeCompare(b, "es")));
  const values = top.map((e) => e.value!);
  const lo = Math.min(0, ...values);
  const hi = Math.max(0, ...values);
  m.x.to(lo, hi === lo ? lo + 1 : hi, !prev || !!prev.missing);
  m.count = latest.length;
  m.total = latest.reduce((a, e) => a + e.value!, 0);
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  return m;
}

/** State colour when a rule matches; with rules, the rest stay neutral so states stand out; else the group colour. */
function colorOf(m: RankingModel, s: RankingSpec, e: Entry | undefined): string {
  if (e?.state) return stateColor(e.state);
  if (e?.category && !s.rules.length) return m.colors.color(e.category);
  return THEME.brandInk;
}

interface Layout {
  x: number;
  y: number;
  w: number;
  h: number;
  row: number;
  labelW: number;
  valueW: number;
  size: number;
}

/** Groups of the shown bars, in the order their colours were given; none with rules or with a single group. */
function groups(m: RankingModel, s: RankingSpec): string[] {
  if (!s.category || s.rules.length) return [];
  const all = [...new Set([...m.entries.values()].map((e) => e.category ?? "—"))].sort((a, b) => a.localeCompare(b, "es"));
  return all.length > 1 ? all : [];
}

const LEGEND_H = 18;

const legendRoom = (m: RankingModel, s: RankingSpec) => (groups(m, s).length ? LEGEND_H : 0);

function layoutOf(ctx: CanvasRenderingContext2D, m: RankingModel, s: RankingSpec, f: Frame): Layout {
  const far = f.lod === "far";
  const top = far ? farTitle(ctx, kind.title(s), f) : f.body.y + 8 + legendRoom(m, s);
  const x = f.body.x + (far ? Math.max(10, f.h * 0.06) : 12);
  const w = f.body.w - (x - f.body.x) * 2;
  const h = f.body.y + f.body.h - top - (far ? Math.max(10, f.h * 0.06) : 10);
  const rows = Math.max(3, Math.min(s.limit, far ? 6 : s.limit));
  const row = h / rows;
  const size = Math.max(9, Math.min(far ? row * 0.5 : 12.5, row * 0.62));
  ctx.font = font(size, 550);
  let longest = 0;
  for (const e of m.entries.values()) longest = Math.max(longest, ctx.measureText(e.key).width);
  const labelW = Math.min(w * 0.38, longest + size * 1.6);
  ctx.font = font(size, 600);
  let valueW = 0;
  for (const e of m.entries.values()) valueW = Math.max(valueW, ctx.measureText(far ? compact(e.value, m.decimals) : withUnit(num(e.value, m.decimals), s.unit)).width);
  valueW += 10;
  return { x, y: top, w, h, row, labelW, valueW, size };
}

function hoveredKey(m: RankingModel, L: Layout, p: { x: number; y: number } | null): string | null {
  if (!p || p.x < L.x || p.x > L.x + L.w) return null;
  const i = Math.floor((p.y - L.y) / L.row);
  for (const b of m.bars.all()) if (b.phase !== "exit" && Math.round(b.v.y) === i) return b.key;
  return null;
}

function drawRankNote(ctx: CanvasRenderingContext2D, e: Entry, f: Frame, x: number, y: number, size: number) {
  if (e.was === null) return;
  const k = progress(f, e.movedAt, MOVE_NOTE_S);
  if (k >= 1) return;
  const up = e.rank < e.was;
  ctx.save();
  ctx.globalAlpha *= 1 - k;
  ctx.font = font(size * 0.82, 650);
  ctx.fillStyle = up ? THEME.okText : THEME.danger;
  ctx.textAlign = "right";
  ctx.fillText(`${up ? "▲" : "▼"}${Math.abs(e.rank - e.was)}`, x, y);
  ctx.restore();
}

/** Label opacity of a bar moving from row `from` to row `to`: full at both ends, faint in between, so crossing labels do not pile up. */
export function swapAlpha(y: number, from: number, to: number): number {
  if (from === to) return 1;
  const d = Math.min(Math.abs(y - from), Math.abs(y - to));
  return 1 - 0.85 * Math.min(1, d * 2);
}

interface BarGeom {
  L: Layout;
  barX: number;
  zero: number;
  thick: number;
  sx: (v: number) => number;
}

function drawBar(ctx: CanvasRenderingContext2D, m: RankingModel, s: RankingSpec, f: Frame, g: BarGeom, b: Mark<BarV>, dim: boolean) {
  const { L } = g;
  const far = f.lod === "far";
  const y = L.y + b.v.y * L.row + L.row / 2;
  const e = m.entries.get(b.key);
  const x1 = g.sx(b.v.v);
  const color = colorOf(m, s, e);
  ctx.save();
  ctx.globalAlpha *= b.alpha * (dim ? 0.4 : 1);
  ctx.fillStyle = withAlpha(color, color === THEME.brandInk ? 0.78 : 0.9);
  ctx.beginPath();
  ctx.roundRect(Math.min(g.zero, x1), y - g.thick / 2, Math.max(1, Math.abs(x1 - g.zero)), g.thick, Math.min(4, g.thick / 2));
  ctx.fill();
  const from = e && b.phase === "update" && e.was !== null ? e.was : b.to.y;
  const labelAlpha = swapAlpha(b.v.y, from, b.to.y);
  ctx.globalAlpha *= labelAlpha;
  ctx.font = font(L.size, 500);
  ctx.fillStyle = THEME.ink;
  ctx.fillText(fit(ctx, b.key, L.labelW - L.size * 1.6), L.x, y);
  if (e && !far) drawRankNote(ctx, e, f, g.barX - 6, y, L.size);
  ctx.font = font(L.size, 600);
  ctx.fillStyle = far ? THEME.ink : THEME.muted;
  const text = far ? compact(b.v.v, m.decimals) : withUnit(num(b.v.v, m.decimals), s.unit);
  ctx.fillText(text, Math.max(x1, g.zero) + 6, y);
  ctx.restore();
}

/** Draws the bars; returns where the hovered bar ends, for its tooltip. */
function drawBars(ctx: CanvasRenderingContext2D, m: RankingModel, s: RankingSpec, f: Frame, L: Layout, hover: string | null): { x: number; y: number } | null {
  const span = m.x.hi - m.x.lo || 1;
  const barX = L.x + L.labelW;
  const barW = Math.max(10, L.w - L.labelW - L.valueW);
  const sx = (v: number) => barX + ((v - m.x.lo) / span) * barW;
  const g: BarGeom = { L, barX, zero: sx(0), thick: Math.max(2, Math.min(L.row * 0.66, 22)), sx };
  let anchor: { x: number; y: number } | null = null;
  ctx.textBaseline = "middle";
  for (const b of m.bars.all()) {
    const y = L.y + b.v.y * L.row + L.row / 2;
    if (y - g.thick / 2 > L.y + L.h + 2) continue;
    if (b.key === hover) anchor = { x: Math.max(sx(b.v.v), g.zero), y };
    drawBar(ctx, m, s, f, g, b, !!hover && hover !== b.key);
  }
  return anchor;
}

function tipOf(m: RankingModel, s: RankingSpec, key: string): Tip | null {
  const e = m.entries.get(key);
  if (!e) return null;
  const lines = [{ label: "Valor", value: withUnit(num(e.value, m.decimals), s.unit), color: colorOf(m, s, e) }, { label: "Puesto", value: `${e.rank + 1} de ${m.count}` }];
  if (e.category) lines.push({ label: "Grupo", value: e.category });
  if (e.state) lines.push({ label: "Estado", value: STATE_LABEL[e.state] });
  return { title: e.key, lines, foot: e.t === null ? undefined : full(new Date(e.t)) };
}

function draw(ctx: CanvasRenderingContext2D, m: RankingModel, s: RankingSpec, f: Frame): boolean {
  if (m.missing) {
    missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.entries.size && !m.bars.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const moving = m.x.step(f);
  const busy = m.bars.step(f.t, f.reduced) || moving;
  const L = layoutOf(ctx, m, s, f);
  if (f.lod !== "far") {
    const items = groups(m, s).map((g) => ({ label: g, color: m.colors.color(g) }));
    if (items.length) legend(ctx, items, L.x, L.y - LEGEND_H, L.w);
  }
  const hover = detail(f) === "far" ? null : hoveredKey(m, L, f.hover);
  ctx.save();
  ctx.beginPath();
  ctx.rect(f.body.x, L.y - 2, f.body.w, L.h + 4);
  ctx.clip();
  const anchor = drawBars(ctx, m, s, f, L, hover);
  ctx.restore();
  const noting = [...m.entries.values()].some((e) => e.was !== null && f.t - e.movedAt < MOVE_NOTE_S && !f.reduced);
  const tip = hover && anchor ? tipOf(m, s, hover) : null;
  if (tip && anchor) tooltip(ctx, tip, anchor, f.body);
  return busy || noting;
}

const CITIES = ["Norte", "Centro", "Sur", "Puerto", "Valle", "Costa", "Cordillera", "Llano", "Bahía", "Mina"];

export const kind: LiveKind<RankingSpec, RankingModel> = {
  id: "ranking",
  label: "Ranking vivo",
  category: "Estado",
  description: "Barras ordenadas que cambian de puesto al llegar cada lectura",
  sample: (step = 0) => ({
    reading: sampleReading(CITIES.map((zona, i) => ({ zona, pedidos: Math.round(120 + 70 * Math.sin(i * 1.3 + step * 0.45 * (1 + (i % 3) * 0.3)) + 15 * noise(i + step)) }))),
    spec: { key: "zona", value: "pedidos", time: null, category: null, label: "Pedidos por zona", unit: "", limit: 8, order: "desc", decimals: null, rules: [] },
  }),
  icon: "M2 3.5h9M2 6.5h12M2 9.5h6.5M2 12.5h4",
  roles: [
    { id: "key", label: "Elemento", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "time", label: "Tiempo", type: "time", required: false },
    { id: "category", label: "Grupo (color)", type: "text", required: false },
  ],
  options: [
    { id: "limit", label: "Cuántos mostrar", type: "number", min: 3, max: 40 },
    { id: "order", label: "Orden", type: "choice", choices: [{ value: "desc", label: "Mayor primero" }, { value: "asc", label: "Menor primero" }] },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 380, h: 300 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit(m, s, f, p) {
    const ctx = measureCtx();
    return ctx ? hoveredKey(m, layoutOf(ctx, m, s, f), p) : null;
  },
  summary(m, s) {
    const name = `Ranking «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.entries.size) return `${name}: sin datos.`;
    const top = [...m.entries.values()].slice(0, 3).map((e) => `${e.rank + 1}.º ${e.key} ${withUnit(num(e.value, m.decimals), s.unit)}`);
    return `${name}: ${top.join(", ")}; ${m.count} elementos, total ${withUnit(num(m.total, m.decimals), s.unit)}.`;
  },
};
