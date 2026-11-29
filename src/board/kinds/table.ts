import { z } from "zod";
import { cellText, profile, toNumber, toTime, type ColumnType, type Reading, type Row } from "../../live/data";
import { THEME } from "../../theme";
import { rulesSchema, STATE_LABEL, stateColor, stateOfValue, withAlpha, type State } from "./color";
import { cornerNote, farTitle, fit, font, measureCtx, message, noise, sampleReading, tooltip, type Tip } from "./draw";
import { dayMonth, hm, num, withUnit } from "./format";
import { detail, Marks, progress, type Detail } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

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
});

export type TableSpec = z.output<typeof spec>;

type SortValue = number | string | null;

interface Col {
  name: string;
  type: ColumnType;
  decimals: number;
}

interface TRow {
  key: string;
  /** Raw cells as text, for change detection. */
  raw: string[];
  /** Number or epoch ms per column, for sorting. */
  sortable: SortValue[];
  value: number | null;
  state: State | null;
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
  };
}

function columnsOf(r: Reading, s: TableSpec): Col[] {
  const names = s.columns ?? r.columns.slice(0, 12);
  const types = new Map(profile(r).map((c) => [c.name, c.type]));
  return names.map((name) => {
    const type = types.get(name) ?? "text";
    const decimals = name === s.value && s.decimals !== null ? s.decimals : decimalsIn(r.rows, name, 3);
    return { name, type, decimals: type === "number" ? decimals : 0 };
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
}

const COL_PAD = 10;
const MAX_COL_W = 220;
const MIN_COL_W = 44;

/** Columns shown at `level`: all in near view; the key, the value and two more in mid view. */
function shownColumns(m: TableModel, s: TableSpec, level: Detail): number[] {
  const all = m.cols.map((_, i) => i);
  if (level !== "mid") return all;
  const first = all.filter((i) => m.cols[i].name === s.key || m.cols[i].name === s.value);
  const rest = all.filter((i) => !first.includes(i));
  return [...first, ...rest.slice(0, 2)].sort((a, b) => a - b);
}

function measureWidths(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, shown: number[], size: number): number[] {
  const sample = m.order.slice(0, 60).map((k) => m.rows.get(k)!);
  return shown.map((i) => {
    ctx.font = font(size * 0.86, 600);
    let w = ctx.measureText(m.cols[i].name).width + 12;
    ctx.font = font(size, 500);
    for (const row of sample) w = Math.max(w, ctx.measureText(cellLabel(m, s, row, i)).width);
    return Math.min(MAX_COL_W, w + COL_PAD * 2);
  });
}

/** Columns fitted to the width: shrunk in proportion, and those past the edge dropped. */
function placeColumns(shown: number[], widths: number[], x: number, avail: number) {
  let total = widths.reduce((a, b) => a + b, 0);
  let list = shown.map((i, j) => ({ i, w: widths[j] }));
  while (list.length > 1 && avail / total < 0.6 && total - list.at(-1)!.w > 0) {
    total -= list.at(-1)!.w;
    list = list.slice(0, -1);
  }
  const k = Math.min(1.6, avail / total);
  let cx = x;
  return list.map((c) => {
    const w = Math.max(MIN_COL_W, c.w * k);
    const out = { i: c.i, x: cx, w };
    cx += w;
    return out;
  });
}

function layoutOf(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, f: Frame): Layout {
  const level = detail(f);
  const size = level === "mid" ? 14 : 12;
  const headH = level === "mid" ? 28 : 24;
  const rowH = level === "mid" ? 28 : 22;
  const dot = s.value && s.rules.length ? 14 : 0;
  const x = f.body.x + 6;
  const avail = f.body.w - 12 - dot;
  const shown = shownColumns(m, s, level);
  const cols = placeColumns(shown, measureWidths(ctx, m, s, shown, size), x + dot, avail);
  const top = f.body.y;
  const bottom = f.body.y + f.body.h - 18;
  const areaH = Math.max(0, bottom - top - headH);
  const fits = Math.floor(areaH / rowH);
  return { x, top, headH, rowH, size, cols, dot, fits, bottom, areaH };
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
  for (const mk of m.marks.all()) if (mk.phase !== "exit" && Math.round(mk.v.y) === i) return `row:${mk.key}`;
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
    const sorted = col.name === m.sortBy;
    const arrow = m.desc ? " ↓" : " ↑";
    const text = fit(ctx, col.name + (sorted ? arrow : ""), c.w - COL_PAD * 2);
    ctx.fillStyle = sorted || hover === `col:${col.name}` ? THEME.ink : THEME.muted;
    const right = col.type === "number";
    ctx.textAlign = right ? "right" : "left";
    ctx.fillText(text, right ? c.x + c.w - COL_PAD : c.x + COL_PAD, L.top + L.headH / 2);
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

function drawCells(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, row: TRow, y: number, L: Layout, f: Frame) {
  ctx.font = font(L.size, 500);
  for (const c of L.cols) {
    const tint = 1 - progress(f, row.changedAt[c.i], FLASH_S);
    if (tint > 0) {
      ctx.fillStyle = withAlpha(THEME.accent, 0.28 * tint);
      ctx.fillRect(c.x + 2, y + 2, c.w - 4, L.rowH - 4);
    }
    const col = m.cols[c.i];
    const right = col.type === "number";
    ctx.fillStyle = col.name === s.value || col.name === s.key ? THEME.ink : THEME.muted;
    ctx.textAlign = right ? "right" : "left";
    ctx.fillText(fit(ctx, cellLabel(m, s, row, c.i), c.w - COL_PAD * 2), right ? c.x + c.w - COL_PAD : c.x + COL_PAD, y + L.rowH / 2);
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
    const hot = hover === `row:${mk.key}`;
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
  if (more > 0) parts.push(`y ${num(more)} filas más`);
  if (m.total > m.rows.size) parts.push(`${num(m.rows.size)} de ${num(m.total)} leídas`);
  if (m.sortBy) parts.push(`ordenadas por ${m.sortBy} ${m.desc ? "↓" : "↑"}`);
  return parts.join(" · ");
}

/** The full row when any shown cell is cut, or a hidden column exists. */
function rowTip(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, L: Layout, key: string): Tip | null {
  const row = m.rows.get(key);
  if (!row) return null;
  ctx.font = font(L.size, 500);
  const cut = L.cols.length < m.cols.length || L.cols.some((c) => ctx.measureText(cellLabel(m, s, row, c.i)).width > c.w - COL_PAD * 2);
  if (!cut) return null;
  const lines = m.cols.map((c, i) => ({ label: c.name, value: cellLabel(m, s, row, i) || "—" })).slice(0, 12);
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

function drawNear(ctx: CanvasRenderingContext2D, m: TableModel, s: TableSpec, f: Frame): boolean {
  const L = layoutOf(ctx, m, s, f);
  const scrolling = stepScroll(m, L, f);
  const hover = hovered(m, L, f.hover);
  const hoverY = drawRows(ctx, m, s, L, f, hover);
  drawHeader(ctx, m, L, f, hover);
  scrollBar(ctx, m, L, f);
  const foot = footText(m, L);
  if (foot) cornerNote(ctx, foot, f);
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
    ctx.fillText(`y ${num(left)} filas más`, pad + w, f.h - pad);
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
    message(ctx, `Falta la columna «${m.missing}»`, f.body.x, f.body.y, f.body.w, f.body.h);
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
  description: "Filas que se reordenan y destacan lo que cambió en cada lectura",
  sample: (step = 0) => ({
    reading: sampleReading(sampleRowsAt(step)),
    spec: { key: "unidad", value: "temperatura", columns: null, sort: null, desc: true, label: "Unidades refrigeradas", unit: "°C", decimals: null, rules: [{ min: 8, max: null, state: "critico" }, { min: 6, max: 8, state: "aviso" }] },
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
    return `${name}: ${num(m.rows.size)} filas${capped}${by}; primeras: ${first.join(", ")}${tail}.`;
  },
};
