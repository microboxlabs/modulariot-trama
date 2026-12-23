import { scaleLinear } from "d3-scale";
import { z } from "zod";
import { cellText, datesOnly, profile, toNumber, toTime, type ColumnType, type Reading, type Row } from "../../live/data";
import { THEME } from "../../theme";
import { categorical, KeyColors, rulesSchema, STATE_LABEL, stateColor, stateOfValue, withAlpha, type State } from "./color";
import { cornerNote, farTitle, fit, font, measureCtx, message, noise, sampleReading, tooltip, type Tip, type TipLine, missingMessage } from "./draw";
import { dateOnly, dayMonth, hm, num, withUnit } from "./format";
import { detail, Marks, progress, type Detail } from "./marks";
import { actionItems, actionsSchema, formatsSchema, type ActionItem, type ColumnFormat } from "./actions";
import { decimalsIn, keyText, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

export type { ColumnFormat };
export type { RowAction } from "./actions";
export { actionUrl, fillTemplate } from "./actions";

const spec = z.strictObject({
  key: z.string().min(1).nullable().default(null),
  value: z.string().min(1).nullable().default(null),
  columns: z.array(z.string().min(1)).min(1).max(12).nullable().default(null),
  sort: z.string().min(1).nullable().default(null),
  desc: z.boolean().default(true),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  rules: rulesSchema,
  formats: formatsSchema,
  actions: actionsSchema,
});

export type TableSpec = z.output<typeof spec>;

type SortValue = number | string | null;

interface Col {
  name: string;
  type: ColumnType;
  decimals: number;
  /** A time column whose values are dates without a time of day. */
  dates: boolean;
}

interface TRow {
  key: string;
  /** Raw cells as text, for change detection. */
  raw: string[];
  /** Number or epoch ms per column, for sorting. */
  sortable: SortValue[];
  value: number | null;
  state: State | null;
  /** State of each cell whose column has rules. */
  cellStates: (State | null)[];
  /** The row as read, for action templates. */
  row: Row;
  /** Seconds when each cell last changed. */
  changedAt: number[];
  bornAt: number;
}

type RowV = { y: number };

export interface TableModel {
  cols: Col[];
  rows: Map<string, TRow>;
  /** Keys in sort order. */
  order: string[];
  marks: Marks<RowV>;
  /** Column the rows are sorted by now, and the direction; a header click changes them. */
  sortBy: string | null;
  desc: boolean;
  /** True once a header click chose the order, so readings keep it. */
  userSort: boolean;
  /** Rows the reading had, before the cap. */
  total: number;
  /** Day-spanning time columns show the date too. */
  longTimes: Set<string>;
  lastChange: number;
  /** First visible row, as a fraction of rows: the wheel's target and where the drawing is now. */
  top: number;
  topNow: number;
  missing: string | null;
  /** Colour per distinct value of each toned column, kept across readings. */
  tones: Map<string, KeyColors>;
  /** Smallest and largest number of each bar column. */
  extents: Map<string, [number, number]>;
}

/** Rows read from a reading; more are counted but not shown. */
export const MAX_ROWS = 5000;
/** Rows that get a mark, so the scroll reaches them; rows past this rank are only counted. */
const MARKED = 500;
const FLASH_S = 1.5;
const ENTER_FLASH_S = 1.2;

function emptyModel(missing: string | null): TableModel {
  return {
    cols: [],
    rows: new Map(),
    order: [],
    marks: new Marks<RowV>({ duration: 0.6 }),
    sortBy: null,
    desc: true,
    userSort: false,
    total: 0,
    longTimes: new Set(),
    lastChange: -Infinity,
    top: 0,
    topNow: 0,
    missing,
    tones: new Map(),
    extents: new Map(),
  };
}

function columnsOf(r: Reading, s: TableSpec): Col[] {
  const names = s.columns ?? r.columns.slice(0, 12);
  const types = new Map(profile(r).map((c) => [c.name, c.type]));
  return names.map((name) => {
    const type = formatOf(s, name)?.display === "code" ? "text" : (types.get(name) ?? "text");
    const decimals = name === s.value && s.decimals !== null ? s.decimals : decimalsIn(r.rows, name, 3);
    return { name, type, decimals: type === "number" ? decimals : 0, dates: type === "time" && datesOnly(r.rows, name) };
  });
}

function sortableOf(v: unknown, type: ColumnType): SortValue {
  if (type === "number") return toNumber(v);
  if (type === "time") return toTime(v);
  const t = cellText(v);
  return t === "" ? null : t;
}

/** Keys: the key column with "#2"… for repeats, or the row's text with an occurrence count. */
function keysOf(rows: readonly Row[], s: TableSpec, cols: Col[]): string[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const base = s.key ? keyText(row[s.key]) : cols.map((c) => cellText(row[c.name])).join("␟");
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return n === 1 ? base : `${base}#${n}`;
  });
}

const formatOf = (s: TableSpec, column: string) => s.formats.find((f) => f.column === column);

function buildRow(key: string, row: Row, cols: Col[], s: TableSpec, old: TRow | undefined, t: number, animate: boolean): TRow {
  const raw = cols.map((c) => cellText(row[c.name]));
  const changedAt = raw.map((text, i) => {
    if (!old) return -Infinity;
    return old.raw[i] !== text && animate ? t : old.changedAt[i] ?? -Infinity;
  });
  const value = s.value ? toNumber(row[s.value]) : null;
  return {
    key,
    raw,
    sortable: cols.map((c) => sortableOf(row[c.name], c.type)),
    value,
    state: stateOfValue(value, s.rules),
    cellStates: cols.map((c) => {
      const f = formatOf(s, c.name);
      return f?.rules.length ? stateOfValue(toNumber(row[c.name]), f.rules) : null;
    }),
    row,
    changedAt,
    bornAt: !old && animate ? t : (old?.bornAt ?? -Infinity),
  };
}

function compare(a: SortValue, b: SortValue): number {
  if (a === null || b === null) {
    if (a === b) return 0;
    return a === null ? 1 : -1;
  }
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), "es", { numeric: true });
}

/** Re-sorts the rows by the model's sort column and gives the first ones their marks. */
function sortRows(m: TableModel, t: number) {
  const keys = [...m.rows.keys()];
  const i = m.sortBy ? m.cols.findIndex((c) => c.name === m.sortBy) : -1;
  if (i >= 0) {
    const dir = m.desc ? -1 : 1;
    keys.sort((a, b) => {
      const va = m.rows.get(a)!.sortable[i];
      const vb = m.rows.get(b)!.sortable[i];
      if (va === null || vb === null) return compare(va, vb);
      return dir * compare(va, vb);
    });
  }
  m.order = keys;
  m.marks.set(keys.slice(0, MARKED).map((k, y) => [k, { y }] as const), t);
}

function timeSpans(r: Reading, cols: Col[]): Set<string> {
  const out = new Set<string>();
  for (const c of cols) {
    if (c.type !== "time") continue;
    let lo = Infinity;
    let hi = -Infinity;
    for (const row of r.rows.slice(0, MAX_ROWS)) {
      const v = toTime(row[c.name]);
      if (v === null) continue;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    if (hi - lo >= 86_400_000) out.add(c.name);
  }
  return out;
}

function extentsOf(rows: readonly Row[], s: TableSpec, cols: Col[]): Map<string, [number, number]> {
  const out = new Map<string, [number, number]>();
  for (const f of s.formats) {
    if (f.display !== "bar" || !cols.some((c) => c.name === f.column)) continue;
    let lo = 0;
    let hi = 0;
    for (const row of rows) {
      const v = toNumber(row[f.column]);
      if (v === null) continue;
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    out.set(f.column, [lo, hi]);
  }
  return out;
}

const ATTACH_ROW = "Agregar fila a la conversación";

/** The actions of a row: the declared ones, then attaching the row while the board takes edits and has a key column. */
export function rowActions(s: TableSpec, row: TRow, f: Frame): ActionItem[] {
  return actionItems(s.actions, row.row, s.key, f.edit, ATTACH_ROW);
}

const actionCount = (s: TableSpec, f: Frame) => s.actions.length + (f.edit && s.key ? 1 : 0);

function update(prev: TableModel | null, r: Reading, s: TableSpec, t: number): TableModel {
  const missing = missingColumn(r, [s.key, s.value, s.sort, ...(s.columns ?? [])]);
  if (missing) return emptyModel(missing);
  const m = prev && !prev.missing ? prev : emptyModel(null);
  const animate = Number.isFinite(t) && !!prev && !prev.missing;
  const cols = columnsOf(r, s);
  const sameCols = m.cols.length === cols.length && m.cols.every((c, i) => c.name === cols[i].name);
  const rows = r.rows.slice(0, MAX_ROWS);
  const keys = keysOf(rows, s, cols);
  const next = new Map<string, TRow>();
  let lastChange = m.lastChange;
  keys.forEach((key, i) => {
    const old = sameCols ? m.rows.get(key) : undefined;
    const row = buildRow(key, rows[i], cols, s, old, t, animate && sameCols);
    lastChange = Math.max(lastChange, row.bornAt, ...row.changedAt);
    next.set(key, row);
  });
  m.cols = cols;
  m.rows = next;
  m.total = r.rows.length;
  m.longTimes = timeSpans(r, cols);
  m.extents = extentsOf(rows, s, cols);
  for (const f of s.formats) {
    if (!f.tone) continue;
    let tones = m.tones.get(f.column);
    if (!tones) {
      tones = new KeyColors();
      m.tones.set(f.column, tones);
    }
    tones.keep([...new Set(rows.map((row) => cellText(row[f.column])))].sort((a, b) => a.localeCompare(b, "es")));
  }
  m.lastChange = lastChange;
  if (!m.userSort) {
    m.sortBy = s.sort ?? s.value;
    m.desc = s.desc;
  }
  sortRows(m, t);
  return m;
}

/** A cell as shown: numbers in Spanish format, times short, text as is. */
function cellLabel(m: TableModel, s: TableSpec, row: TRow, i: number): string {
  const c = m.cols[i];
  const v = row.sortable[i];
  if (c.type === "number" && typeof v === "number") return withUnit(num(v, c.decimals), c.name === s.value ? s.unit : "");
  if (c.type === "time" && typeof v === "number") {
    const d = new Date(v);
    if (c.dates) return dateOnly(d);
    return m.longTimes.has(c.name) ? `${dayMonth(d)} ${hm(d)}` : hm(d);
  }
  return row.raw[i];
}

interface Layout {
  x: number;
  top: number;
  headH: number;
  rowH: number;
  size: number;
  /** Indexes into m.cols of the columns shown, with their x and width. */
  cols: { i: number; x: number; w: number }[];
  dot: number;
  /** Rows that fit below the header. */
  fits: number;
  bottom: number;
  /** Height of the row area below the header. */
  areaH: number;
  /** Left edge of the row actions button; Infinity without actions. */
  actX: number;
}

const COL_PAD = 10;
const ACT = 18;
const MAX_COL_W = 220;
const MIN_COL_W = 44;

/** Columns shown at `level`: all in near view; in mid view the key, the value, two more and then the others in order while they fit `avail`. */
function shownColumns(m: TableModel, s: TableSpec, level: Detail, widths: number[], avail: number): number[] {
  const all = m.cols.map((_, i) => i);
  if (level !== "mid") return all;
  const first = all.filter((i) => m.cols[i].name === s.key || m.cols[i].name === s.value);
  const rest = all.filter((i) => !first.includes(i));
  let used = first.reduce((a, i) => a + widths[i], 0);
  const picked = [...first];
  for (const [n, i] of rest.entries()) {
    if (n >= 2 && used + widths[i] > avail) break;
    picked.push(i);
    used += widths[i];
  }
  return picked.sort((a, b) => a - b);
}

/** Width of each column with its header on one line and on two, and the least it may shrink to: numbers, times and codes keep the width of their values; text keeps 40 %; no column is narrower than the longest word of its header. */
function measureWidths(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, shown: number[], size: number): { widths: number[]; softs: number[]; floors: number[] } {
  const sample = m.order.slice(0, 60).map((k) => m.rows.get(k)!);
  const widths: number[] = [];
  const softs: number[] = [];
  const floors: number[] = [];
  for (const i of shown) {
    const name = m.cols[i].name;
    ctx.font = font(size * 0.86, 600);
    const width = (t: string) => ctx.measureText(t).width;
    const words = name.split(" ");
    const head = width(name) + 12;
    const word = Math.max(...words.map(width)) + 12;
    const two = Math.min(head, ...words.slice(1).map((_, k) => Math.max(width(words.slice(0, k + 1).join(" ")), width(words.slice(k + 1).join(" "))) + 12));
    ctx.font = font(size, 500);
    let values = 0;
    for (const row of sample) values = Math.max(values, ctx.measureText(cellLabel(m, s, row, i)).width);
    const w = Math.min(MAX_COL_W, Math.max(head, values) + COL_PAD * 2);
    const soft = Math.min(w, Math.max(two, values) + COL_PAD * 2);
    const whole = m.cols[i].type !== "text" || formatOf(s, m.cols[i].name)?.display === "code";
    widths.push(w);
    softs.push(soft);
    floors.push(Math.min(soft, Math.max(MIN_COL_W, word + COL_PAD * 2, whole ? values + COL_PAD * 2 : w * 0.4)));
  }
  return { widths, softs, floors };
}

/** Columns fitted to the width. With room they grow in proportion. Short of room, headers first take two lines, then each column gives up width down to its floor; the last columns other than `keep` are dropped until the rest fit. */
function placeColumns(shown: number[], widths: number[], softs: number[], floors: number[], keep: Set<number>, x: number, avail: number) {
  let list = shown.map((i, j) => ({ i, w: widths[j], soft: softs[j], floor: floors[j] }));
  const sum = (key: "w" | "soft" | "floor") => list.reduce((a, c) => a + c[key], 0);
  while (list.length > 1 && (avail / sum("soft") < 0.6 || sum("floor") > avail)) {
    const j = list.findLastIndex((c) => !keep.has(c.i));
    if (j < 0) break;
    list = list.filter((_, k) => k !== j);
  }
  const total = sum("w");
  const need = total - avail;
  const wrap = total - sum("soft");
  const squeeze = sum("soft") - sum("floor");
  const sized = list.map((c) => {
    if (need <= 0) return c.w * Math.min(1.6, avail / total);
    if (need <= wrap) return c.w - (c.w - c.soft) * (need / wrap);
    if (need <= wrap + squeeze) return c.soft - (c.soft - c.floor) * ((need - wrap) / squeeze);
    return c.floor * (avail / sum("floor"));
  });
  let cx = x;
  return list.map((c, j) => {
    const w = Math.max(MIN_COL_W, sized[j]);
    const out = { i: c.i, x: cx, w };
    cx += w;
    return out;
  });
}

/** A header's text, with the sort arrow kept on the same line as the last word. */
const headText = (m: TableModel, name: string) => name + (name === m.sortBy ? (m.desc ? "\u00a0↓" : "\u00a0↑") : "");

/** A header on one line, or on two when it does not fit; what still does not fit ends in «…». */
function headLines(ctx: CanvasRenderingContext2D, text: string, w: number): string[] {
  if (ctx.measureText(text).width <= w) return [text];
  const words = text.split(" ");
  if (words.length === 1) return [fit(ctx, text, w)];
  let n = 1;
  while (n < words.length - 1 && ctx.measureText(words.slice(0, n + 1).join(" ")).width <= w) n++;
  return [fit(ctx, words.slice(0, n).join(" "), w), fit(ctx, words.slice(n).join(" "), w)];
}

function layoutOf(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, f: Frame): Layout {
  const level = detail(f);
  const size = level === "mid" ? 14 : 12;
  const rowH = level === "mid" ? 28 : 22;
  const dot = s.value && s.rules.length ? 14 : 0;
  const x = f.body.x + 6;
  const avail = f.body.w - 12 - dot;
  const { widths, softs, floors } = measureWidths(ctx, m, s, m.cols.map((_, i) => i), size);
  const shown = shownColumns(m, s, level, widths, avail);
  const keep = new Set(shown.filter((i) => m.cols[i].name === s.key || m.cols[i].name === s.value));
  const cols = placeColumns(shown, shown.map((i) => widths[i]), shown.map((i) => softs[i]), shown.map((i) => floors[i]), keep, x + dot, avail);
  ctx.font = font(size * 0.86, 600);
  const wraps = cols.some((c) => headLines(ctx, headText(m, m.cols[c.i].name), c.w - COL_PAD * 2).length > 1);
  const headH = (level === "mid" ? 28 : 24) + (wraps ? Math.round(size * 1.1) : 0);
  const top = f.body.y;
  const bottom = f.body.y + f.body.h - 18;
  const areaH = Math.max(0, bottom - top - headH);
  const fits = Math.floor(areaH / rowH);
  const actX = actionCount(s, f) ? f.body.x + f.body.w - ACT - 12 : Infinity;
  return { x, top, headH, rowH, size, cols, dot, fits, bottom, areaH, actX };
}

/** Index in the sort order of the row under `p`, taking the scroll into account. */
function rowIndexAt(m: TableModel, L: Layout, p: { x: number; y: number }): number | null {
  if (p.y < L.top + L.headH || p.y > L.top + L.headH + L.areaH) return null;
  return Math.floor((p.y - L.top - L.headH) / L.rowH + m.topNow);
}

/** Rows the scroll can reach. */
const scrollable = (m: TableModel) => Math.min(m.order.length, MARKED);

/** Largest first-row offset that still fills the row area. */
function maxTop(m: TableModel, L: Layout): number {
  return Math.max(0, scrollable(m) - L.areaH / L.rowH);
}

/** Moves the scroll target by `dy` world units; false when it is already at that end. */
export function scrollBy(m: TableModel, L: Layout, dy: number): boolean {
  const limit = maxTop(m, L);
  const next = Math.max(0, Math.min(limit, m.top + dy / L.rowH));
  if (Math.abs(next - m.top) < 1e-6) return false;
  m.top = next;
  return true;
}

/** Glides the drawn offset toward the target; true while it moves. */
function stepScroll(m: TableModel, L: Layout, f: Frame): boolean {
  m.top = Math.min(m.top, maxTop(m, L));
  const d = m.top - m.topNow;
  if (f.reduced || Math.abs(d) < 0.002) {
    m.topNow = m.top;
    return false;
  }
  m.topNow += d * (1 - Math.exp(-18 * f.dt));
  return true;
}

function hovered(m: TableModel, L: Layout, p: { x: number; y: number } | null): string | null {
  if (!p) return null;
  if (p.y >= L.top && p.y < L.top + L.headH) {
    const c = L.cols.find((col) => p.x >= col.x && p.x < col.x + col.w);
    return c ? `col:${m.cols[c.i].name}` : null;
  }
  const i = rowIndexAt(m, L, p);
  if (i === null) return null;
  const onAct = p.x >= L.actX - 2;
  for (const mk of m.marks.all()) if (mk.phase !== "exit" && Math.round(mk.v.y) === i) return `${onAct ? "act" : "row"}:${mk.key}`;
  return null;
}

function drawHeader(ctx: CanvasRenderingContext2D, m: TableModel, L: Layout, f: Frame, hover: string | null) {
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.035)`;
  ctx.fillRect(f.body.x, L.top, f.body.w, L.headH);
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.1)`;
  ctx.fillRect(f.body.x, L.top + L.headH - f.px, f.body.w, f.px);
  ctx.font = font(L.size * 0.86, 600);
  ctx.textBaseline = "middle";
  for (const c of L.cols) {
    const col = m.cols[c.i];
    const lines = headLines(ctx, headText(m, col.name), c.w - COL_PAD * 2);
    ctx.fillStyle = col.name === m.sortBy || hover === `col:${col.name}` ? THEME.ink : THEME.muted;
    const right = col.type === "number";
    ctx.textAlign = right ? "right" : "left";
    const tx = right ? c.x + c.w - COL_PAD : c.x + COL_PAD;
    lines.forEach((line, k) => ctx.fillText(line, tx, L.top + L.headH / 2 + (k - (lines.length - 1) / 2) * L.size * 1.1));
  }
  ctx.textAlign = "left";
}

function rowBackground(ctx: CanvasRenderingContext2D, row: TRow, y: number, L: Layout, f: Frame, hot: boolean) {
  const x = f.body.x;
  const w = f.body.w;
  if (hot) {
    ctx.fillStyle = THEME.hover;
    ctx.fillRect(x, y, w, L.rowH);
  }
  if (row.state && row.state !== "ok") {
    ctx.fillStyle = withAlpha(stateColor(row.state), 0.07);
    ctx.fillRect(x, y, w, L.rowH);
  }
  const flash = 1 - progress(f, row.bornAt, ENTER_FLASH_S);
  if (flash > 0) {
    ctx.fillStyle = withAlpha(THEME.accent, 0.2 * flash);
    ctx.fillRect(x, y, w, L.rowH);
  }
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.05)`;
  ctx.fillRect(x, y + L.rowH - f.px, w, f.px);
}

/** Bar, state tint and dot, or tone pill of a formatted cell; returns how far the text moves right. */
function cellFormat(ctx: CanvasRenderingContext2D, m: TableModel, row: TRow, c: { i: number; x: number; w: number; y: number }, fmt: ColumnFormat, L: Layout, f: Frame): number {
  const col = m.cols[c.i];
  const state = row.cellStates[c.i];
  const inner = { x: c.x + 3, y: c.y + 3, w: c.w - 6, h: L.rowH - 6 };
  const extent = m.extents.get(col.name);
  const v = toNumber(row.row[col.name]);
  if (fmt.display === "bar" && extent && v !== null && extent[1] > extent[0]) {
    const x = scaleLinear().domain(extent).range([inner.x, inner.x + inner.w]);
    const x0 = x(0);
    const x1 = x(v);
    ctx.fillStyle = withAlpha(state ? stateColor(state) : categorical(0), 0.22);
    ctx.fillRect(Math.min(x0, x1), inner.y + 1, Math.max(f.px, Math.abs(x1 - x0)), inner.h - 2);
  } else if (state && state !== "ok") {
    ctx.fillStyle = withAlpha(stateColor(state), 0.12);
    ctx.fillRect(inner.x, inner.y, inner.w, inner.h);
  }
  let shift = 0;
  if (state) {
    ctx.fillStyle = stateColor(state);
    ctx.beginPath();
    ctx.arc(c.x + 7, c.y + L.rowH / 2, 3, 0, Math.PI * 2);
    ctx.fill();
    shift = 5;
  }
  const tones = fmt.tone ? m.tones.get(col.name) : undefined;
  if (tones && row.raw[c.i]) {
    const color = tones.color(row.raw[c.i]);
    const w = Math.min(c.w - COL_PAD * 2 - shift + 4, ctx.measureText(row.raw[c.i]).width + 18);
    ctx.fillStyle = withAlpha(color, 0.16);
    ctx.beginPath();
    ctx.roundRect(c.x + COL_PAD + shift - 4, c.y + 4, w, L.rowH - 8, (L.rowH - 8) / 2);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(c.x + COL_PAD + shift + 3, c.y + L.rowH / 2, 2.5, 0, Math.PI * 2);
    ctx.fill();
    shift += 10;
  }
  return shift;
}

function drawCells(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, row: TRow, y: number, L: Layout, f: Frame) {
  ctx.font = font(L.size, 500);
  for (const c of L.cols) {
    const tint = 1 - progress(f, row.changedAt[c.i], FLASH_S);
    if (tint > 0) {
      ctx.fillStyle = withAlpha(THEME.accent, 0.28 * tint);
      ctx.fillRect(c.x + 2, y + 2, c.w - 4, L.rowH - 4);
    }
    const col = m.cols[c.i];
    const fmt = formatOf(s, col.name);
    const shift = fmt ? cellFormat(ctx, m, row, { ...c, y }, fmt, L, f) : 0;
    const right = col.type === "number";
    ctx.fillStyle = col.name === s.value || col.name === s.key || fmt?.tone ? THEME.ink : THEME.muted;
    ctx.textAlign = right ? "right" : "left";
    ctx.fillText(fit(ctx, cellLabel(m, s, row, c.i), c.w - COL_PAD * 2 - shift), right ? c.x + c.w - COL_PAD : c.x + COL_PAD + shift, y + L.rowH / 2);
  }
  ctx.textAlign = "left";
  if (L.dot && row.state) {
    ctx.fillStyle = stateColor(row.state);
    ctx.beginPath();
    ctx.arc(L.x + L.dot / 2, y + L.rowH / 2, 3.5, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** Draws the rows that fit; returns the y of the hovered row, for its tooltip. */
function drawRows(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, L: Layout, f: Frame, hover: string | null): number | null {
  let hoverY: number | null = null;
  ctx.save();
  ctx.beginPath();
  ctx.rect(f.body.x, L.top + L.headH, f.body.w, L.areaH);
  ctx.clip();
  ctx.textBaseline = "middle";
  for (const mk of m.marks.all()) {
    const y = L.top + L.headH + (mk.v.y - m.topNow) * L.rowH;
    if (y > L.top + L.headH + L.areaH || y + L.rowH < L.top + L.headH) continue;
    const row = m.rows.get(mk.key);
    if (!row) continue;
    const hot = hover === `row:${mk.key}` || hover === `act:${mk.key}`;
    if (hot) hoverY = y;
    ctx.save();
    ctx.globalAlpha *= mk.alpha;
    rowBackground(ctx, row, y, L, f, hot);
    drawCells(ctx, m, s, row, y, L, f);
    ctx.restore();
  }
  ctx.restore();
  return hoverY;
}

function footText(m: TableModel, L: Layout): string {
  const parts: string[] = [];
  const below = Math.floor(m.topNow + L.areaH / L.rowH + 0.05);
  const more = m.order.length - Math.min(below, m.order.length);
  if (more > 0) parts.push(more === 1 ? "y 1 fila más" : `y ${num(more)} filas más`);
  if (m.total > m.rows.size) parts.push(`${num(m.rows.size)} de ${num(m.total)} leídas`);
  if (m.sortBy) parts.push(`ordenadas por ${m.sortBy} ${m.desc ? "↓" : "↑"}`);
  return parts.join(" · ");
}

/** The full row when any shown cell is cut, or a hidden column exists. */
function rowTip(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, L: Layout, key: string): Tip | null {
  const row = m.rows.get(key);
  if (!row) return null;
  ctx.font = font(L.size, 500);
  const cut = L.cols.length < m.cols.length || L.cols.some((c) => ctx.measureText(cellLabel(m, s, row, c.i)).width > c.w - COL_PAD * 2 - (row.cellStates[c.i] ? 5 : 0));
  if (!cut) return null;
  const lines: TipLine[] = m.cols.map((c, i) => {
    const st = row.cellStates[i];
    return { label: c.name, value: (cellLabel(m, s, row, i) || "—") + (st ? ` · ${STATE_LABEL[st]}` : ""), color: st ? stateColor(st) : undefined };
  }).slice(0, 12);
  if (row.state) lines.push({ label: "Estado", value: STATE_LABEL[row.state] });
  return { title: s.key ? row.key : "Fila", lines };
}

/** A thin bar at the right edge showing where the visible rows are, when not all fit. */
function scrollBar(ctx: CanvasRenderingContext2D, m: TableModel, L: Layout, f: Frame) {
  const n = scrollable(m);
  const shown = L.areaH / L.rowH;
  if (n <= shown) return;
  const h = Math.max(12 * f.px, (L.areaH * shown) / n);
  const y = L.top + L.headH + ((L.areaH - h) * m.topNow) / Math.max(1e-6, n - shown);
  ctx.fillStyle = `rgba(${THEME.strokeRgb},0.22)`;
  ctx.beginPath();
  ctx.roundRect(f.body.x + f.body.w - 5 * f.px - 2, y, 3 * f.px, h, 1.5 * f.px);
  ctx.fill();
}

/** The row actions button at the right of the hovered row: the single action's icon, or "⋯" for a menu. */
function drawActButton(ctx: CanvasRenderingContext2D, s: TableSpec, L: Layout, f: Frame, y: number, hot: boolean) {
  if (y + L.rowH / 2 < L.top + L.headH || y + L.rowH / 2 > L.top + L.headH + L.areaH) return;
  const x = L.actX;
  const size = Math.min(ACT, L.rowH - 4);
  const top = y + (L.rowH - size) / 2;
  ctx.save();
  ctx.fillStyle = THEME.card;
  ctx.beginPath();
  ctx.roundRect(x, top, size, size, 5);
  ctx.fill();
  if (hot) {
    ctx.fillStyle = THEME.active;
    ctx.fill();
  }
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},${hot ? 0.22 : 0.12})`;
  ctx.lineWidth = f.px;
  ctx.stroke();
  const cx = x + size / 2;
  const cy = top + size / 2;
  ctx.strokeStyle = ctx.fillStyle = hot ? THEME.ink : THEME.muted;
  ctx.lineWidth = 1.3;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  const only = actionCount(s, f) === 1 ? (s.actions[0]?.kind ?? "attach_row") : "menu";
  ctx.beginPath();
  if (only === "menu") {
    for (const dx of [-4, 0, 4]) {
      ctx.moveTo(cx + dx + 1, cy);
      ctx.arc(cx + dx, cy, 1, 0, Math.PI * 2);
    }
    ctx.fill();
  } else if (only === "open_url") {
    ctx.moveTo(cx - 3.5, cy + 3.5);
    ctx.lineTo(cx + 3.5, cy - 3.5);
    ctx.moveTo(cx - 1, cy - 3.5);
    ctx.lineTo(cx + 3.5, cy - 3.5);
    ctx.lineTo(cx + 3.5, cy + 1);
    ctx.stroke();
  } else if (only === "copy") {
    ctx.roundRect(cx - 4, cy - 2, 6, 6, 1.2);
    ctx.moveTo(cx - 2, cy - 4);
    ctx.lineTo(cx + 4, cy - 4);
    ctx.lineTo(cx + 4, cy + 2);
    ctx.stroke();
  } else {
    ctx.moveTo(cx - 4, cy);
    ctx.lineTo(cx + 4, cy);
    ctx.moveTo(cx, cy - 4);
    ctx.lineTo(cx, cy + 4);
    ctx.stroke();
  }
  ctx.restore();
}

function drawNear(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, f: Frame): boolean {
  const L = layoutOf(ctx, m, s, f);
  const scrolling = stepScroll(m, L, f);
  const hover = hovered(m, L, f.hover);
  const hoverY = drawRows(ctx, m, s, L, f, hover);
  drawHeader(ctx, m, L, f, hover);
  scrollBar(ctx, m, L, f);
  const foot = footText(m, L);
  if (foot) cornerNote(ctx, foot, f);
  if (hover && hoverY !== null && Number.isFinite(L.actX)) drawActButton(ctx, s, L, f, hoverY, hover.startsWith("act:"));
  if (hover?.startsWith("row:") && hoverY !== null) {
    const tip = rowTip(ctx, m, s, L, hover.slice(4));
    const last = L.cols.at(-1);
    if (tip && last) tooltip(ctx, tip, { x: Math.min(last.x + last.w, f.body.x + f.body.w * 0.6), y: hoverY + L.rowH / 2 }, f.body);
  }
  return scrolling;
}

/** Key and value of the first rows in large type, the count beside the title, and a strip of the rest. */
function drawFar(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, f: Frame) {
  const top = farTitle(ctx, `${kind.title(s)} · ${num(m.total)} filas`, f);
  const pad = Math.max(10, f.h * 0.06);
  const w = f.w - pad * 2;
  const rowH = Math.max(f.h * 0.12, 16 * f.px);
  const room = f.h - pad - top;
  const shown = Math.min(m.order.length, Math.max(0, Math.floor((room * 0.7) / rowH)));
  const ki = Math.max(0, s.key ? m.cols.findIndex((c) => c.name === s.key) : 0);
  const vi = s.value ? m.cols.findIndex((c) => c.name === s.value) : -1;
  ctx.textBaseline = "middle";
  ctx.font = font(rowH * 0.62, 600);
  for (let i = 0; i < shown; i++) {
    const row = m.rows.get(m.order[i])!;
    const y = top + i * rowH + rowH / 2;
    let x = pad;
    if (row.state) {
      ctx.fillStyle = stateColor(row.state);
      ctx.beginPath();
      ctx.arc(x + rowH * 0.15, y, rowH * 0.15, 0, Math.PI * 2);
      ctx.fill();
      x += rowH * 0.5;
    }
    ctx.fillStyle = THEME.ink;
    ctx.textAlign = "left";
    ctx.fillText(fit(ctx, cellLabel(m, s, row, ki), w * 0.55), x, y);
    if (vi >= 0) {
      ctx.textAlign = "right";
      ctx.fillText(fit(ctx, cellLabel(m, s, row, vi), w * 0.4), pad + w, y);
    }
  }
  ctx.textAlign = "left";
  const stripY = top + shown * rowH + rowH * 0.3;
  const left = m.order.length - shown;
  const noteH = left > 0 ? rowH * 0.7 : 0;
  drawStrip(m, s, f, ctx, { x: pad, y: stripY, w, h: f.h - pad - stripY - noteH }, shown);
  if (left > 0 && f.h - pad - stripY >= noteH) {
    ctx.font = font(rowH * 0.42, 500);
    ctx.fillStyle = THEME.faint;
    ctx.textAlign = "right";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(left === 1 ? "y 1 fila más" : `y ${num(left)} filas más`, pad + w, f.h - pad);
    ctx.textAlign = "left";
  }
}

/** One thin line per remaining row, coloured by state when rules exist. */
function drawStrip(m: TableModel, s: TableSpec, f: Frame, ctx: CanvasRenderingContext2D, box: { x: number; y: number; w: number; h: number }, from: number) {
  const left = m.order.length - from;
  if (box.h <= 4 || left <= 0) return;
  const n = Math.min(left, Math.floor(box.h / Math.max(f.px, 1)));
  const step = box.h / n;
  const rules = s.value && s.rules.length;
  for (let i = 0; i < n; i++) {
    const row = m.rows.get(m.order[from + i])!;
    ctx.fillStyle = rules && row.state ? stateColor(row.state) : `rgba(${THEME.strokeRgb},0.16)`;
    ctx.fillRect(box.x, box.y + i * step, box.w, Math.max(f.px, step * 0.6));
  }
}

function draw(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, f: Frame): boolean {
  if (m.missing) {
    missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.rows.size && !m.marks.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const moving = m.marks.step(f.t, f.reduced);
  let scrolling = false;
  if (detail(f) === "far") drawFar(ctx, m, s, f);
  else scrolling = drawNear(ctx, m, s, f);
  const flashing = !f.reduced && f.t - m.lastChange < FLASH_S;
  return moving || flashing || scrolling;
}

const ZONES = ["Norte", "Centro", "Sur", "Puerto", "Valle"];

function sampleRowsAt(step: number) {
  return Array.from({ length: 15 }, (_, u) => {
    const temp = 3.4 + 1.4 * Math.sin(step * 0.5 + u * 0.9) + 0.4 * noise(u * 31 + step) + (u % 6 === 2 ? 3.6 : 0);
    let estado = "normal";
    if (temp >= 8) estado = "crítico";
    else if (temp >= 6) estado = "aviso";
    return { unidad: `U-${101 + u}`, zona: ZONES[u % ZONES.length], temperatura: temp.toFixed(2), estado };
  });
}

export const kind: LiveKind<TableSpec, TableModel> = {
  id: "table",
  label: "Tabla viva",
  category: "Tablas",
  description: "Filas que se reordenan y destacan lo que cambió; colores por columna y acciones por fila",
  sample: (step = 0) => ({
    reading: sampleReading(sampleRowsAt(step)),
    spec: { key: "unidad", value: "temperatura", columns: null, sort: null, desc: true, label: "Unidades refrigeradas", unit: "°C", decimals: null, rules: [],
      formats: [
        { column: "temperatura", rules: [{ min: 8, max: null, state: "critico" }, { min: 6, max: 8, state: "aviso" }], display: "bar", tone: false },
        { column: "zona", rules: [], display: "text", tone: true },
      ],
      actions: [{ label: "Abrir ficha", kind: "open_url", url: "https://example.com/unidades/{unidad}" }, { label: "Copiar unidad", kind: "copy", text: "{unidad}" }],
    },
  }),
  icon: "M2 3h12v10H2zM2 6.5h12M2 9.75h12M6.5 6.5V13",
  roles: [
    { id: "key", label: "Identificador", type: "text", required: false, auto: true },
    { id: "value", label: "Valor (estados)", type: "number", required: false },
  ],
  options: [{ id: "desc", label: "Mayor primero", type: "boolean" }],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 320 },
  title: (s) => s.label || "Tabla",
  update,
  draw,
  hit(m, s, f, p) {
    const ctx = measureCtx();
    if (!ctx || m.missing || detail(f) === "far") return null;
    return hovered(m, layoutOf(ctx, m, s, f), p);
  },
  click(m, s, f, p) {
    const ctx = measureCtx();
    if (!ctx || m.missing || detail(f) === "far") return false;
    const h = hovered(m, layoutOf(ctx, m, s, f), p);
    if (h?.startsWith("act:")) {
      const row = m.rows.get(h.slice(4));
      if (!row) return false;
      const items = rowActions(s, row, f);
      if (items.length === 1) return items[0].action ?? false;
      return items.length ? { kind: "menu", items } : false;
    }
    if (!h?.startsWith("col:")) return false;
    const name = h.slice(4);
    m.desc = m.sortBy === name ? !m.desc : true;
    m.sortBy = name;
    m.userSort = true;
    sortRows(m, f.t);
    return true;
  },
  scroll(m, s, f, dy) {
    const ctx = measureCtx();
    if (!ctx || m.missing || detail(f) === "far") return false;
    return scrollBy(m, layoutOf(ctx, m, s, f), dy);
  },
  summary(m, s) {
    const name = `Tabla «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.rows.size) return `${name}: sin datos.`;
    const arrow = m.desc ? "↓" : "↑";
    const by = m.sortBy ? `, ordenadas por ${m.sortBy} ${arrow}` : "";
    const vi = s.value ? m.cols.findIndex((c) => c.name === s.value) : -1;
    const ki = s.key ? m.cols.findIndex((c) => c.name === s.key) : 0;
    const first = m.order.slice(0, 3).map((k) => {
      const row = m.rows.get(k)!;
      const label = ki >= 0 ? cellLabel(m, s, row, ki) : k;
      return vi >= 0 ? `${label} (${cellLabel(m, s, row, vi)})` : label;
    });
    const states = (["critico", "aviso"] as const)
      .map((st) => [st, [...m.rows.values()].filter((r) => r.state === st).length] as const)
      .filter(([, n]) => n > 0)
      .map(([st, n]) => `${n} en ${STATE_LABEL[st].toLowerCase()}`);
    const capped = m.total > m.rows.size ? ` (de ${num(m.total)} leídas)` : "";
    const tail = states.length ? `; ${states.join(", ")}` : "";
    const cells = s.formats.flatMap((fmt) => {
      const i = m.cols.findIndex((c) => c.name === fmt.column);
      if (i < 0 || !fmt.rules.length) return [];
      const counts = (["critico", "aviso"] as const)
        .map((st) => [st, [...m.rows.values()].filter((r) => r.cellStates[i] === st).length] as const)
        .filter(([, n]) => n > 0)
        .map(([st, n]) => `${n} en ${STATE_LABEL[st].toLowerCase()}`);
      return counts.length ? [`${fmt.column}: ${counts.join(", ")}`] : [];
    });
    const cellTail = cells.length ? `; ${cells.join("; ")}` : "";
    const acts = s.actions.length ? `; acciones por fila: ${s.actions.map((a) => a.label).join(", ")}` : "";
    return `${name}: ${num(m.rows.size)} filas${capped}${by}; primeras: ${first.join(", ")}${tail}${cellTail}${acts}.`;
  },
};
