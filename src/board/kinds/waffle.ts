import { z } from "zod";
import { toNumber, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { blend, KeyColors, OTHERS, withAlpha } from "./color";
import { blank, farTitle, farTitleH, fit, font, sampleReading, tooltip, type Tip } from "./draw";
import { compact, num, pct, withUnit } from "./format";
import { detail, MOVE_S, progress } from "./marks";
import { choice } from "./options";
import { decimalsIn, keyText, missingColumn } from "./rows";
import { fold } from "./stream";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  category: z.string().min(1),
  value: z.string().min(1),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  /** Squares per side: the whole is `side` × `side` squares. */
  side: z.number().int().min(5).max(50).default(10),
  order: z.enum(["value", "data"]).default("value"),
  colors: z.enum(["series", "ordinal"]).default("series"),
});

export type WaffleSpec = z.output<typeof spec>;

interface Part {
  key: string;
  value: number;
  squares: number;
}

export interface WaffleModel {
  parts: Part[];
  /** The part of each square, by index into `parts`, row by row from the top left. */
  cells: Uint8Array;
  /** The key each square had before the last reading, and when that reading came. */
  was: (string | null)[];
  since: number;
  colors: KeyColors;
  total: number;
  /** Categories before folding into "Otros". */
  count: number;
  decimals: number;
  missing: string | null;
}

const empty = (missing: string | null): WaffleModel => ({ parts: [], cells: new Uint8Array(0), was: [], since: -Infinity, colors: new KeyColors(), total: 0, count: 0, decimals: 0, missing });

/** Squares per part that add up to `n`: every part gets at least one, the rest go by largest remainder. */
export function allot(values: number[], n: number): number[] {
  const total = values.reduce((a, v) => a + v, 0);
  if (!total || values.length > n) return values.map(() => 0);
  const exact = values.map((v) => (v / total) * n);
  const out = exact.map((x) => Math.max(1, Math.floor(x)));
  const byRemainder = exact.map((x, i) => ({ i, r: x - Math.floor(x) }));
  let left = n - out.reduce((a, v) => a + v, 0);
  for (const { i } of byRemainder.toSorted((a, b) => b.r - a.r)) {
    if (left <= 0) break;
    out[i]++;
    left--;
  }
  // Parts raised to one square took more than their share: the parts furthest above theirs give them back.
  for (; left < 0; left++) {
    const over = out.map((v, i) => (v > 1 ? v - exact[i] : -Infinity));
    out[over.indexOf(Math.max(...over))]--;
  }
  return out;
}

function partsOf(r: Reading, s: WaffleSpec): { parts: Omit<Part, "squares">[]; count: number } {
  const sums = new Map<string, number>();
  for (const row of r.rows) {
    const v = toNumber(row[s.value]);
    if (v !== null && v > 0) sums.set(keyText(row[s.category]), (sums.get(keyText(row[s.category])) ?? 0) + v);
  }
  const { kept, totals, count } = fold(new Map([[0, sums]]));
  const arrival = new Map([...sums.keys()].map((k, i) => [k, i]));
  const at = (k: string) => (k === OTHERS && !sums.has(k) ? Infinity : (arrival.get(k) ?? Infinity));
  const keys = s.order === "data" ? kept.toSorted((a, b) => at(a) - at(b)) : kept;
  return { parts: keys.map((key) => ({ key, value: totals.get(key) ?? 0 })), count };
}

function update(prev: WaffleModel | null, r: Reading, s: WaffleSpec, t: number): WaffleModel {
  const missing = missingColumn(r, [s.category, s.value]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const { parts, count } = partsOf(r, s);
  const n = s.side * s.side;
  const squares = allot(parts.map((p) => p.value), n);
  const before = m.parts;
  const old = m.cells;
  m.was = Array.from({ length: n }, (_, i) => (old.length === n ? (before[old[i]]?.key ?? null) : null));
  m.since = old.length ? t : -Infinity;
  m.parts = parts.map((p, i) => ({ ...p, squares: squares[i] }));
  m.cells = new Uint8Array(n);
  let at = 0;
  m.parts.forEach((p, i) => {
    m.cells.fill(i, at, at + p.squares);
    at += p.squares;
  });
  m.colors.keep(m.parts.map((p) => p.key), s.colors === "ordinal");
  m.total = m.parts.reduce((a, p) => a + p.value, 0);
  m.count = count;
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  return m;
}

interface Layout {
  /** Top left of the grid, and the size of one square with its gap. */
  x: number;
  y: number;
  step: number;
  gap: number;
  /** The list of parts: its box, or null when there is no room. */
  list: { x: number; y: number; w: number; h: number } | null;
}

const ROW = 20;

/** The share of a part; a part too small for one decimal says so instead of reading as zero. */
const share = (m: WaffleModel, p: Part) => (p.value / m.total < 0.0005 ? "< 0,1 %" : pct(p.value / m.total));

function layoutOf(m: WaffleModel, s: WaffleSpec, f: Frame): Layout {
  const far = f.lod === "far";
  const pad = far ? Math.max(10, f.h * 0.06) : 12;
  const top = far ? farTitleH(f.h) : f.body.y + 8;
  const w = f.body.w - pad * 2;
  const h = f.body.y + f.body.h - top - pad;
  const listH = m.parts.length * ROW;
  const beside = !far && w - h >= 150;
  const below = !far && !beside && h - w >= listH + 8;
  const size = Math.max(10, Math.min(beside ? w - 150 - 16 : w, below ? h - listH - 12 : h));
  const step = size / s.side;
  const x = f.body.x + pad + (beside ? 0 : (w - size) / 2);
  const y = top + (below ? 0 : (h - size) / 2);
  let list: Layout["list"] = null;
  if (beside) list = { x: x + size + 16, y: top + Math.max(0, (h - listH) / 2), w: w - size - 16, h: Math.min(h, listH) };
  else if (below) list = { x: f.body.x + pad, y: y + size + 12, w, h: listH };
  return { x, y, step, gap: Math.min(3, Math.max(step > 3 ? 1 : 0, step * 0.12)), list };
}

function keyAt(m: WaffleModel, s: WaffleSpec, L: Layout, p: { x: number; y: number } | null): string | null {
  if (!p) return null;
  const col = Math.floor((p.x - L.x) / L.step);
  const row = Math.floor((p.y - L.y) / L.step);
  if (col >= 0 && col < s.side && row >= 0 && row < s.side) return m.parts[m.cells[row * s.side + col]]?.key ?? null;
  if (!L.list || p.x < L.list.x || p.x > L.list.x + L.list.w) return null;
  return m.parts[Math.floor((p.y - L.list.y) / ROW)]?.key ?? null;
}

function drawGrid(ctx: CanvasRenderingContext2D, m: WaffleModel, s: WaffleSpec, f: Frame, L: Layout, hover: string | null): boolean {
  const k = progress(f, m.since, MOVE_S);
  const side = L.step - L.gap;
  const round = side >= 6 ? Math.min(3, side * 0.2) : 0;
  const colors = m.parts.map((p) => m.colors.color(p.key));
  for (let i = 0; i < m.cells.length; i++) {
    const part = m.parts[m.cells[i]];
    if (!part) continue;
    const from = k < 1 && m.was[i] && m.was[i] !== part.key ? m.colors.color(m.was[i]!) : null;
    const color = from ? blend(from, colors[m.cells[i]], k) : colors[m.cells[i]];
    ctx.fillStyle = withAlpha(color, hover && hover !== part.key ? 0.25 : 0.92);
    const x = L.x + (i % s.side) * L.step;
    const y = L.y + Math.floor(i / s.side) * L.step;
    if (round) {
      ctx.beginPath();
      ctx.roundRect(x, y, side, side, round);
      ctx.fill();
    } else ctx.fillRect(x, y, side, side);
  }
  return k < 1;
}

function drawList(ctx: CanvasRenderingContext2D, m: WaffleModel, box: NonNullable<Layout["list"]>, hover: string | null) {
  ctx.textBaseline = "middle";
  m.parts.slice(0, Math.floor(box.h / ROW)).forEach((p, i) => {
    const y = box.y + i * ROW + ROW / 2;
    ctx.globalAlpha = hover && hover !== p.key ? 0.4 : 1;
    ctx.fillStyle = m.colors.color(p.key);
    ctx.beginPath();
    ctx.roundRect(box.x, y - 5, 10, 10, 2.5);
    ctx.fill();
    ctx.font = font(12, 600);
    ctx.textAlign = "right";
    ctx.fillStyle = THEME.ink;
    const figure = share(m, p);
    ctx.fillText(figure, box.x + box.w, y);
    const figureW = ctx.measureText(figure).width;
    ctx.font = font(12, 500);
    ctx.fillStyle = THEME.muted;
    const amount = compact(p.value, m.decimals);
    const amountW = box.w >= 190 ? ctx.measureText(amount).width + 8 : 0;
    if (amountW) ctx.fillText(amount, box.x + box.w - figureW - 8, y);
    ctx.textAlign = "left";
    ctx.fillStyle = THEME.ink;
    ctx.fillText(fit(ctx, p.key, box.w - 16 - figureW - amountW - 10), box.x + 16, y);
  });
  ctx.globalAlpha = 1;
}

function tipOf(m: WaffleModel, s: WaffleSpec, key: string): Tip | null {
  const p = m.parts.find((x) => x.key === key);
  if (!p) return null;
  const squares = `${num(p.squares)} de ${num(s.side * s.side)}`;
  return { title: p.key, lines: [{ label: "Valor", value: withUnit(num(p.value, m.decimals), s.unit), color: m.colors.color(key) }, { label: "Parte", value: share(m, p) }, { label: "Cuadros", value: squares }] };
}

function draw(ctx: CanvasRenderingContext2D, m: WaffleModel, s: WaffleSpec, f: Frame): boolean {
  if (blank(ctx, m.missing, m.parts.length, f)) return false;
  const L = layoutOf(m, s, f);
  if (f.lod === "far") farTitle(ctx, kind.title(s), f);
  const hover = detail(f) === "far" ? null : keyAt(m, s, L, f.hover);
  const busy = drawGrid(ctx, m, s, f, L, hover);
  if (L.list) drawList(ctx, m, L.list, hover);
  const tip = hover && f.hover ? tipOf(m, s, hover) : null;
  if (tip && f.hover) tooltip(ctx, tip, f.hover, f.body);
  return busy;
}

const USE = [["Nunca la usó", 6700], ["Usuario gratuito", 1200], ["Paga una suscripción", 22], ["Programa con ella", 3]] as const;

export const kind: LiveKind<WaffleSpec, WaffleModel> = {
  id: "waffle",
  label: "Waffle",
  category: "Composición",
  description: "Un total repartido en una grilla de cuadros: cada cuadro es una parte igual del total",
  sample: (step = 0) => ({
    reading: sampleReading(USE.map(([grupo, personas], i) => ({ grupo, personas: Math.round(personas * (1 + 0.04 * Math.sin(step * 0.6 + i))) }))),
    spec: { category: "grupo", value: "personas", label: "Uso de IA", unit: "", decimals: null, side: 10, order: "data", colors: "series" },
  }),
  icon: "M2.5 2.5h3v3h-3zM6.5 2.5h3v3h-3zM10.5 2.5h3v3h-3zM2.5 6.5h3v3h-3zM6.5 6.5h3v3h-3zM10.5 6.5h3v3h-3zM2.5 10.5h3v3h-3zM6.5 10.5h3v3h-3zM10.5 10.5h3v3h-3z",
  roles: [
    { id: "category", label: "Categoría", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
  ],
  options: [
    { id: "side", label: "Cuadros por lado", type: "number", min: 5, max: 50 },
    choice("order", "Orden de las partes", [["value", "Mayor primero"], ["data", "Como llegan"]]),
    choice("colors", "Colores", [["series", "Uno por parte"], ["ordinal", "Escala de frío a cálido"]]),
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 480, h: 320 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit: (m, s, f, p) => (m.parts.length ? keyAt(m, s, layoutOf(m, s, f), p) : null),
  summary(m, s) {
    const name = `Waffle «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.parts.length) return `${name}: sin datos.`;
    const parts = m.parts.map((p) => `${p.key} ${share(m, p)} (${num(p.squares)} cuadros)`);
    const each = withUnit(num(m.total / (s.side * s.side), Math.max(m.decimals, 1)), s.unit);
    const folded = m.count > m.parts.length ? `; ${m.count} categorías, las menores en «${OTHERS}»` : "";
    return `${name}: ${parts.join(", ")}; total ${withUnit(num(m.total, m.decimals), s.unit)}, cada cuadro ≈ ${each}${folded}.`;
  },
};
