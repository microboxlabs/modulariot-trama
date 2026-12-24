import { z } from "zod";
import { decimalsOf, formatNumber, formatTime, toNumber, toTime, type Reading } from "../../live/data";
import { clamp, easeOutCubic } from "../motion";
import { THEME } from "../../theme";
import { fit, font, message, sampleRows, sparkline, missingMessage } from "./draw";
import { unitFor, withUnit as unitText } from "./format";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  value: z.string().min(1),
  time: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  sparkline: z.boolean().default(true),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  /** Which way is good news: `lower` colours a rise red, for days of debt or stock. */
  better: z.enum(["higher", "lower"]).default("higher"),
});

export type IndicatorSpec = z.output<typeof spec>;

export interface IndicatorModel {
  value: number | null;
  previous: number | null;
  at: number | null;
  /** What the previous value is called: «el mes anterior» when the rows are a month apart. */
  before: string;
  /** Value the number counts from after a change, and when the change arrived (seconds). */
  from: number | null;
  changedAt: number;
  decimals: number;
  spark: (number | null)[];
  missing: string | null;
}

const TWEEN_S = 0.6;
const FLASH_S = 1.2;
const SPARK_POINTS = 40;

function update(prev: IndicatorModel | null, r: Reading, s: IndicatorSpec, now: number): IndicatorModel {
  const missing = [s.value, s.time].find((c) => c && !r.columns.includes(c)) ?? null;
  const base = { from: null, changedAt: -Infinity, decimals: 0, spark: [], missing };
  if (missing) return { value: null, previous: null, at: null, before: READING, ...base };
  let rows = r.rows.map((row) => ({ v: toNumber(row[s.value]), t: s.time ? toTime(row[s.time]) : null, raw: row[s.value] }));
  if (s.time) rows = rows.filter((x) => x.t !== null).sort((a, b) => a.t! - b.t!);
  const numeric = rows.filter((x) => x.v !== null);
  const last = numeric.at(-1);
  const value = last?.v ?? null;
  const previous = s.time ? (numeric.at(-2)?.v ?? null) : (prev?.value ?? null);
  const gap = s.time && numeric.length > 1 ? numeric.at(-1)!.t! - numeric.at(-2)!.t! : null;
  const decimals = s.decimals ?? Math.max(0, ...numeric.slice(-20).map((x) => decimalsOf(x.raw)));
  const changed = !!prev && prev.value !== null && value !== null && value !== prev.value;
  return {
    value,
    previous,
    at: last?.t ?? null,
    before: periodBefore(gap),
    from: changed ? prev.value : (prev?.from ?? null),
    changedAt: changed ? now : (prev?.changedAt ?? -Infinity),
    decimals,
    spark: s.time && s.sparkline ? rows.slice(-SPARK_POINTS).map((x) => x.v) : [],
    missing: null,
  };
}

const DAY = 86_400_000;
const READING = "la lectura anterior";
const PERIODS: [number, number, string][] = [
  [0.5, 1.5, "el día anterior"],
  [6, 8, "la semana anterior"],
  [20, 40, "el mes anterior"],
  [80, 100, "el trimestre anterior"],
  [170, 195, "el semestre anterior"],
  [350, 380, "el año anterior"],
];

/** Name of the previous row from the days between the last two rows. */
export function periodBefore(gapMs: number | null): string {
  if (gapMs === null) return READING;
  const days = gapMs / DAY;
  return PERIODS.find(([lo, hi]) => days >= lo && days <= hi)?.[2] ?? READING;
}

const withUnit = (text: string, s: IndicatorSpec) => unitText(text, s.unit);

const SIGNS: Record<string, [string, string]> = { "1": ["▲", "+"], "-1": ["▼", "−"], "0": ["=", "±"] };

export function changeColor(sign: number, better: IndicatorSpec["better"]): string {
  if (sign === 0) return THEME.faint;
  const good = (better === "lower" ? -sign : sign) > 0;
  return good ? THEME.okText : THEME.danger;
}

/** The change from the previous value. A percentage changes in points, with no relative change beside it. */
function change(m: IndicatorModel, s: IndicatorSpec): { text: string; sign: number } | null {
  if (m.value === null || m.previous === null) return null;
  const d = m.value - m.previous;
  const sign = Math.sign(d);
  const [arrow, plus] = SIGNS[String(sign)];
  const size = formatNumber(Math.abs(d), m.decimals);
  if (s.unit === "%") return { text: `${arrow} ${plus}${size} ${unitFor(size, "puntos")}`, sign };
  const pct = m.previous !== 0 ? ` (${formatNumber((Math.abs(d) / Math.abs(m.previous)) * 100, 1)} %)` : "";
  return { text: `${arrow} ${plus}${size}${pct}`, sign };
}

/** The label above the value in far view; returns the height it took. */
function drawFarLabel(ctx: CanvasRenderingContext2D, s: IndicatorSpec, f: Frame, pad: number, y: number): number {
  const labelSize = clamp(f.h * 0.11, 10, 40);
  ctx.font = font(labelSize, 600);
  ctx.fillStyle = THEME.muted;
  ctx.textBaseline = "top";
  ctx.fillText(fit(ctx, kind.title(s), f.w - pad * 2 - labelSize), pad, y);
  return labelSize * 1.35;
}

/** How far below the top of a line its baseline and the tail of a comma fall, as a share of the font size. */
function depths(ctx: CanvasRenderingContext2D, size: number): { base: number; comma: number } {
  return { base: (ctx.measureText("0").actualBoundingBoxDescent || size * 0.8) / size, comma: (ctx.measureText(",").actualBoundingBoxDescent || size) / size };
}

/** The number, its unit and the accent line after a change; returns how far below at.y the number reaches. */
function drawValue(ctx: CanvasRenderingContext2D, text: string, s: IndicatorSpec, at: { x: number; y: number; size: number; max: number }, flash: number): number {
  const { x, y } = at;
  const number = s.unit === "$" ? unitText(text, "$") : text;
  const unit = s.unit && s.unit !== "$" ? unitFor(text, s.unit) : "";
  // The number shrinks until it fits beside its unit.
  const widthAt = (size: number) => {
    ctx.font = font(size, 650);
    const n = ctx.measureText(number).width;
    ctx.font = font(size * 0.42, 600);
    return n + (unit ? size * 0.12 + ctx.measureText(unit).width : 0);
  };
  const size = Math.max(at.size * 0.6, at.size * Math.min(1, at.max / widthAt(at.size)));
  const top = y + at.size - size;
  ctx.font = font(size, 650);
  ctx.textBaseline = "top";
  ctx.fillStyle = THEME.ink;
  const shown = fit(ctx, number, at.max);
  ctx.fillText(shown, x, top);
  const nw = ctx.measureText(shown).width;
  const big = depths(ctx, size);
  if (unit) {
    ctx.font = font(size * 0.42, 600);
    ctx.fillStyle = THEME.muted;
    ctx.fillText(unit, x + nw + size * 0.12, top + size * big.base - size * 0.42 * depths(ctx, size * 0.42).base);
  }
  if (flash > 0) {
    ctx.save();
    ctx.globalAlpha *= flash;
    ctx.fillStyle = THEME.accent;
    ctx.fillRect(x, top + size * 1.02, nw, Math.max(2, size * 0.04));
    ctx.restore();
  }
  return at.size * big.comma;
}

/** The value counting from the previous one after a change; `k` is the progress, 1 when done. */
function tween(m: IndicatorModel, value: number, f: Frame): { k: number; shown: number } {
  if (m.from === null) return { k: 1, shown: value };
  const k = f.reduced ? 1 : clamp((f.t - m.changedAt) / TWEEN_S, 0, 1);
  return { k, shown: m.from + (value - m.from) * easeOutCubic(k) };
}

function drawChange(ctx: CanvasRenderingContext2D, m: IndicatorModel, s: IndicatorSpec, far: boolean, at: { x: number; y: number; size: number; max: number }) {
  const c = change(m, s);
  if (!c) return;
  ctx.font = font(far ? clamp(at.size * 0.28, 10, 48) : 11.5, 600);
  ctx.fillStyle = changeColor(c.sign, s.better);
  ctx.fillText(fit(ctx, far ? c.text : `${c.text} vs. ${m.before.replace(/^(el|la) /, "")}`, at.max), at.x, at.y);
}

function drawSpark(ctx: CanvasRenderingContext2D, m: IndicatorModel, f: Frame, pad: number) {
  const b = f.body;
  const box = { x: b.x + pad, y: b.y + b.h - b.h * 0.24 - (f.lod === "far" ? pad * 0.5 : 6), w: b.w - pad * 2, h: b.h * 0.22 };
  sparkline(ctx, m.spark, box, THEME.brandInk, Math.max(1.25, 1.5 * f.px));
}

function draw(ctx: CanvasRenderingContext2D, m: IndicatorModel, s: IndicatorSpec, f: Frame): boolean {
  const b = f.body;
  if (m.missing) {
    missingMessage(ctx, m.missing, b.x, b.y, b.w, b.h);
    return false;
  }
  const far = f.lod === "far";
  const pad = far ? Math.max(10, f.h * 0.08) : 14;
  let y = b.y + (far ? pad : 4);
  if (far) y += drawFarLabel(ctx, s, f, pad, y);
  if (m.value === null) {
    message(ctx, "Sin datos", b.x, y, b.w, b.y + b.h - y, far ? clamp(f.h * 0.12, 12, 40) : 12);
    return false;
  }
  const { k, shown } = tween(m, m.value, f);
  const spark = m.spark.length > 1;
  const room = b.y + b.h - y - (spark ? b.h * 0.26 : 0) - (far ? pad : 22);
  const size = clamp(Math.min(room * 0.8, (b.w - pad * 2) * 0.22), 12, 200);
  const flash = f.reduced ? 0 : clamp(1 - (f.t - m.changedAt) / FLASH_S, 0, 1);
  const reach = drawValue(ctx, formatNumber(shown, m.decimals), s, { x: b.x + pad, y, size, max: b.w - pad * 2 }, flash);
  y += Math.max(size * 1.12, reach + Math.max(3, size * 0.05));
  drawChange(ctx, m, s, far, { x: b.x + pad, y, size, max: b.w - pad * 2 });
  if (spark) drawSpark(ctx, m, f, pad);
  return k < 1 || flash > 0;
}

export const kind: LiveKind<IndicatorSpec, IndicatorModel> = {
  id: "indicator",
  label: "Indicador",
  category: "Estado",
  description: "El último valor y su cambio",
  sample: () => ({
    reading: sampleRows(24, (i) => 118 + 14 * Math.sin(i / 4) + i),
    spec: { value: "valor", time: "ts", label: "Pedidos", unit: "", sparkline: true, decimals: 0, better: "higher" },
  }),
  icon: "M2.5 13.5V9.5M6.5 13.5V6M10.5 13.5V8M14 2.5l-3 3",
  roles: [
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "time", label: "Tiempo", type: "time", required: false },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 260, h: 180 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit: () => null,
  summary(m, s) {
    const name = `Indicador «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (m.value === null) return `${name}: sin datos.`;
    const c = change(m, s);
    const at = m.at !== null ? ` (${formatTime(m.at)})` : "";
    const to = m.before.startsWith("el ") ? "al " + m.before.slice(3) : "a " + m.before;
    const delta = c ? `, ${c.text} frente ${to}` : "";
    return `${name}: ${withUnit(formatNumber(m.value, m.decimals), s)}${delta}${at}.`;
  },
};
