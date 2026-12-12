import { arc, pie, type PieArcDatum } from "d3-shape";
import { z } from "zod";
import { toNumber, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, OTHERS, withAlpha } from "./color";
import { cornerNote, farTitle, fit, font, message, missingMessage, noise, sampleReading, tooltip, type Tip } from "./draw";
import { compact, num, pct, withUnit } from "./format";
import { detail, Marks, type Mark } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import { fold, MAX_SERIES } from "./stream";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  category: z.string().min(1),
  value: z.string().min(1),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  shape: z.enum(["donut", "pie"]).default("donut"),
});

export type DonutSpec = z.output<typeof spec>;

type SliceV = { v: number };

export interface DonutModel {
  slices: Marks<SliceV>;
  /** Parts from the biggest down, "Otros" last, with their totals. */
  parts: Map<string, number>;
  colors: KeyColors;
  total: number;
  /** Categories in the reading before folding into "Otros". */
  count: number;
  decimals: number;
  missing: string | null;
}

function empty(missing: string | null): DonutModel {
  return { slices: new Marks<SliceV>({ enter: () => ({ v: 0 }), exit: () => ({ v: 0 }) }), parts: new Map(), colors: new KeyColors(), total: 0, count: 0, decimals: 0, missing };
}

function update(prev: DonutModel | null, r: Reading, s: DonutSpec, t: number): DonutModel {
  const missing = missingColumn(r, [s.category, s.value]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const sums = new Map<string, number>();
  for (const row of r.rows) {
    const v = toNumber(row[s.value]);
    if (v === null || v <= 0) continue;
    const key = keyText(row[s.category]);
    sums.set(key, (sums.get(key) ?? 0) + v);
  }
  const { kept, count } = fold(new Map([[0, sums]]));
  const named = sums.size > kept.length ? kept.slice(0, -1) : kept;
  const parts = new Map(named.map((k) => [k, sums.get(k)!]));
  const all = [...sums.values()].reduce((a, v) => a + v, 0);
  const shown = [...parts.values()].reduce((a, v) => a + v, 0);
  // A category of the data may itself be named "Otros": the folded rest adds to it.
  if (named !== kept) parts.set(OTHERS, (parts.get(OTHERS) ?? 0) + all - shown);
  for (const k of parts.keys()) m.colors.slot(k);
  m.slices.set([...parts].map(([k, v]) => [k, { v }] as const), t);
  m.parts = parts;
  m.total = [...parts.values()].reduce((a, v) => a + v, 0);
  m.count = count;
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  return m;
}

interface Geometry {
  cx: number;
  cy: number;
  outer: number;
  inner: number;
  arcs: PieArcDatum<Mark<SliceV>>[];
  /** Where the list of parts starts, or null when there is no room for it. */
  list: { x: number; y: number; w: number; row: number } | null;
}

function geometry(m: DonutModel, s: DonutSpec, f: Frame, top: number): Geometry {
  const far = detail(f) === "far";
  const pad = far ? Math.max(10, f.h * 0.06) : 14;
  const h = f.body.y + f.body.h - top - pad * 2;
  const w = f.body.w - pad * 2;
  const row = 20;
  const listed = !far && w >= 300 && h >= Math.min(m.parts.size, 3) * row;
  const size = Math.max(10, Math.min(h, listed ? w * 0.46 : w));
  const outer = size / 2;
  const cx = f.body.x + pad + (listed ? outer : w / 2);
  const arcs = pie<Mark<SliceV>>()
    .sort(null)
    .value((d) => d.v.v)([...m.slices.all()]);
  const listX = cx + outer + 22;
  return {
    cx,
    cy: top + pad + h / 2,
    outer,
    inner: s.shape === "donut" ? outer * 0.6 : 0,
    arcs,
    list: listed ? { x: listX, y: top + pad + Math.max(0, (h - m.parts.size * row) / 2), w: f.body.x + f.body.w - pad - listX, row } : null,
  };
}

const colorOf = (m: DonutModel, key: string) => m.colors.color(key);

function hoverOf(m: DonutModel, g: Geometry, p: { x: number; y: number } | null): string | null {
  if (!p) return null;
  if (g.list && p.x >= g.list.x && p.x <= g.list.x + g.list.w) {
    const i = Math.floor((p.y - g.list.y) / g.list.row);
    return [...m.parts.keys()][i] ?? null;
  }
  const d = Math.hypot(p.x - g.cx, p.y - g.cy);
  if (d > g.outer || d < g.inner) return null;
  const angle = (Math.atan2(p.x - g.cx, g.cy - p.y) + Math.PI * 2) % (Math.PI * 2);
  return g.arcs.find((a) => angle >= a.startAngle && angle < a.endAngle)?.data.key ?? null;
}

function drawSlices(ctx: CanvasRenderingContext2D, m: DonutModel, g: Geometry, f: Frame, hover: string | null) {
  const shape = arc<PieArcDatum<Mark<SliceV>>>().innerRadius(g.inner).outerRadius(g.outer).context(ctx);
  ctx.save();
  ctx.translate(g.cx, g.cy);
  ctx.strokeStyle = THEME.card;
  ctx.lineWidth = Math.max(1, 1.5 * f.px);
  for (const a of g.arcs) {
    if (a.endAngle - a.startAngle <= 0) continue;
    ctx.globalAlpha = hover && hover !== a.data.key ? 0.4 : 1;
    ctx.fillStyle = withAlpha(colorOf(m, a.data.key), 0.9);
    ctx.beginPath();
    shape(a);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
  ctx.globalAlpha = 1;
}

/** The total in the hole, or the hovered part and its share. */
function drawCenter(ctx: CanvasRenderingContext2D, m: DonutModel, s: DonutSpec, g: Geometry, hover: string | null) {
  if (!g.inner) return;
  const value = hover ? (m.parts.get(hover) ?? 0) : m.total;
  const size = Math.max(10, Math.min(26, g.inner * 0.42));
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = font(size, 650);
  ctx.fillStyle = THEME.ink;
  ctx.fillText(fit(ctx, compact(value, m.decimals), g.inner * 1.7), g.cx, g.cy - size * 0.3);
  ctx.font = font(Math.max(9, size * 0.45), 500);
  ctx.fillStyle = THEME.muted;
  const under = hover ? `${fit(ctx, hover, g.inner * 1.2)} · ${pct(m.total ? value / m.total : 0)}` : s.unit || "Total";
  ctx.fillText(fit(ctx, under, g.inner * 1.7), g.cx, g.cy + size * 0.55);
  ctx.textAlign = "left";
}

function drawList(ctx: CanvasRenderingContext2D, m: DonutModel, s: DonutSpec, g: Geometry, hover: string | null) {
  if (!g.list) return;
  const { x, y, w, row } = g.list;
  ctx.textBaseline = "middle";
  [...m.parts].forEach(([key, v], i) => {
    const at = y + i * row + row / 2;
    ctx.globalAlpha = hover && hover !== key ? 0.45 : 1;
    ctx.fillStyle = colorOf(m, key);
    ctx.beginPath();
    ctx.roundRect(x, at - 4, 8, 8, 2);
    ctx.fill();
    ctx.font = font(11, 600);
    ctx.fillStyle = THEME.muted;
    ctx.textAlign = "right";
    const share = pct(m.total ? v / m.total : 0);
    ctx.fillText(share, x + w, at);
    const shareW = ctx.measureText("100 %").width + 10;
    ctx.font = font(11, 500);
    const text = withUnit(num(v, m.decimals), s.unit);
    const valueW = w >= 220 ? ctx.measureText(text).width + 12 : 0;
    if (valueW) ctx.fillText(text, x + w - shareW, at);
    ctx.textAlign = "left";
    ctx.fillStyle = THEME.ink;
    ctx.fillText(fit(ctx, key, w - 14 - shareW - valueW), x + 14, at);
  });
  ctx.globalAlpha = 1;
}

function tipOf(m: DonutModel, s: DonutSpec, key: string): Tip {
  const v = m.parts.get(key) ?? 0;
  return { title: key, lines: [{ label: kind.title(s), value: withUnit(num(v, m.decimals), s.unit), color: colorOf(m, key) }, { label: "Parte", value: pct(m.total ? v / m.total : 0) }] };
}

function draw(ctx: CanvasRenderingContext2D, m: DonutModel, s: DonutSpec, f: Frame): boolean {
  if (m.missing) {
    missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const moving = m.slices.step(f.t, f.reduced);
  if (!m.slices.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const level = detail(f);
  const top = level === "far" ? farTitle(ctx, kind.title(s), f) : f.body.y;
  const g = geometry(m, s, f, top);
  const hover = level === "far" ? null : hoverOf(m, g, f.hover);
  drawSlices(ctx, m, g, f, hover);
  drawCenter(ctx, m, s, g, hover);
  drawList(ctx, m, s, g, hover);
  if (level === "near" && m.count > MAX_SERIES + 1) cornerNote(ctx, `${m.count - MAX_SERIES} partes en «${OTHERS}»`, f);
  if (hover && f.hover && !g.list) tooltip(ctx, tipOf(m, s, hover), f.hover, f.body);
  return moving;
}

const CAUSES = ["Tráfico", "Carga", "Documentos", "Clima", "Mecánica", "Cliente ausente", "Ruta"];

export const kind: LiveKind<DonutSpec, DonutModel> = {
  id: "donut",
  label: "Dona",
  category: "Composición",
  description: "Qué parte del total es cada categoría, con las menores juntas en «Otros»",
  sample: (step = 0) => ({
    reading: sampleReading(CAUSES.map((causa, i) => ({ causa, atrasos: Math.round(Math.max(3, [60, 42, 30, 18, 12, 8, 5][i] * (1 + 0.3 * Math.sin(step * 0.5 + i)) + 4 * noise(i + step))) }))),
    spec: { category: "causa", value: "atrasos", label: "Atrasos por causa", unit: "", decimals: null, shape: "donut" },
  }),
  icon: "M8 2a6 6 0 1 0 6 6h-3.2a2.8 2.8 0 1 1-2.8-2.8zM9.5 1.7v3.4a3 3 0 0 1 1.9 1.9h3.4a6.2 6.2 0 0 0-5.3-5.3z",
  roles: [
    { id: "category", label: "Categoría", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
  ],
  options: [{ id: "shape", label: "Forma", type: "choice", choices: [{ value: "donut", label: "Dona" }, { value: "pie", label: "Torta" }] }],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 420, h: 260 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit(m, s, f, p) {
    if (m.missing || !m.slices.size) return null;
    return hoverOf(m, geometry(m, s, f, f.body.y), p);
  },
  summary(m, s) {
    const name = `Dona «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.parts.size) return `${name}: sin datos.`;
    const top = [...m.parts].slice(0, 3).map(([k, v]) => `${k} ${pct(v / m.total)}`);
    return `${name}: ${m.count} categorías, total ${withUnit(num(m.total, m.decimals), s.unit)}; ${top.join(", ")}.`;
  },
};
