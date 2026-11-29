import { easeCubicInOut } from "d3-ease";
import { interpolateRgb } from "d3-interpolate";
import { cellText, toNumber, toTime, type Reading, type Row } from "../../live/data";
import { THEME } from "../../theme";
import { OTHERS, sequential, SEVERITY, STATE_LABEL, stateColor, stateOfText, stateOfValue, withAlpha, type State } from "./color";
import { cornerNote, farTitle, fit, font, haloText, legend, message, noise, sampleReading, tooltip, type Tip, missingMessage } from "./draw";
import { full, num, withUnit } from "./format";
import { info, type MatrixSpec } from "./matrix.info";
import { detail, MOVE_S, progress } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

/** Entities read from a reading; the rest are counted and noted. */
export const MAX_CELLS = 4000;
/** Groups shown as bands; smaller ones fold into "Otros". */
export const MAX_GROUPS = 12;
const FADE_S = 0.6;
const PULSE_S = 1.2;
const NO_GROUP = "";

interface Cell {
  key: string;
  group: string;
  slot: number;
  /** Where a move started, by group name and slot. */
  from: { group: string; slot: number } | null;
  movedAt: number;
  value: number | null;
  state: State | null;
  t: number | null;
  bornAt: number;
  /** Seconds when it left the reading; null while present. */
  goneAt: number | null;
  /** Colour before the last change, and when it changed. */
  was: string | null;
  colorAt: number;
  pulseAt: number;
}

interface Group {
  name: string;
  slots: (string | null)[];
}

export interface MatrixModel {
  cells: Map<string, Cell>;
  groups: Group[];
  lo: number;
  hi: number;
  stateful: boolean;
  decimals: number;
  /** Entities in the reading before the cap. */
  total: number;
  lastChange: number;
  missing: string | null;
}

function empty(missing: string | null): MatrixModel {
  return { cells: new Map(), groups: [], lo: 0, hi: 1, stateful: false, decimals: 0, total: 0, lastChange: -Infinity, missing };
}

interface Entity {
  key: string;
  group: string;
  value: number | null;
  state: State | null;
  t: number | null;
}

const byName = (a: string, b: string) => a.localeCompare(b, "es", { numeric: true });

function stateOf(row: Row, value: number | null, s: MatrixSpec): State | null {
  return stateOfValue(value, s.rules) ?? (s.state ? stateOfText(row[s.state], s.states) : null);
}

/** One entity per key, the latest row by time when `time` is set, else the last row. */
function entitiesOf(r: Reading, s: MatrixSpec): Map<string, Entity> {
  const out = new Map<string, Entity>();
  for (const row of r.rows) {
    const key = keyText(row[s.key]);
    const t = s.time ? toTime(row[s.time]) : null;
    const old = out.get(key);
    if (old && s.time && (t === null || (old.t !== null && t < old.t))) continue;
    const value = s.value ? toNumber(row[s.value]) : null;
    const group = s.category ? cellText(row[s.category]).trim() || "—" : NO_GROUP;
    out.set(key, { key, group, value, state: stateOf(row, value, s), t });
  }
  return out;
}

/** Keeps the largest groups and names the rest "Otros". */
function foldGroups(list: Entity[]): void {
  const sizes = new Map<string, number>();
  for (const e of list) sizes.set(e.group, (sizes.get(e.group) ?? 0) + 1);
  if (sizes.size <= MAX_GROUPS) return;
  const keep = new Set([...sizes.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_GROUPS - 1).map(([g]) => g));
  for (const e of list) if (!keep.has(e.group)) e.group = OTHERS;
}

function colorOf(m: MatrixModel, c: Pick<Cell, "state" | "value">): string {
  if (m.stateful) {
    if (c.state === "ok") return withAlpha(stateColor("ok"), 0.3);
    if (c.state === "inactivo") return withAlpha(stateColor("inactivo"), 0.45);
    if (c.state) return stateColor(c.state);
    return `rgba(${THEME.strokeRgb},0.14)`;
  }
  if (c.value === null) return `rgba(${THEME.strokeRgb},0.1)`;
  const k = Math.round(((c.value - m.lo) / (m.hi - m.lo || 1)) * 24) / 24;
  return sequential(0.12 + 0.88 * k);
}

function groupOf(m: MatrixModel, name: string): Group {
  let g = m.groups.find((x) => x.name === name);
  if (!g) {
    g = { name, slots: [] };
    m.groups.push(g);
    m.groups.sort((a, b) => (a.name === OTHERS ? 1 : 0) - (b.name === OTHERS ? 1 : 0) || byName(a.name, b.name));
  }
  return g;
}

function take(g: Group, key: string): number {
  const free = g.slots.indexOf(null);
  if (free >= 0) {
    g.slots[free] = key;
    return free;
  }
  g.slots.push(key);
  return g.slots.length - 1;
}

function release(m: MatrixModel, c: Cell) {
  const g = m.groups.find((x) => x.name === c.group);
  if (g?.slots[c.slot] === c.key) g.slots[c.slot] = null;
}

/** Drops cells whose exit ended, trims free slots at the end and empty groups. */
function prune(m: MatrixModel, t: number) {
  for (const c of m.cells.values()) {
    if (c.goneAt !== null && t - c.goneAt >= FADE_S) {
      release(m, c);
      m.cells.delete(c.key);
    }
  }
  for (const g of m.groups) while (g.slots.length && g.slots.at(-1) === null) g.slots.pop();
  m.groups = m.groups.filter((g) => g.slots.length > 0);
}

/** Closes the gaps of a group that has many free slots, keeping the order of its cells. */
function repack(m: MatrixModel, g: Group, t: number) {
  const free = g.slots.filter((k) => k === null).length;
  if (free < Math.max(8, g.slots.length * 0.3)) return;
  const keys = g.slots.filter((k): k is string => k !== null && m.cells.get(k)?.goneAt === null);
  const kept = new Set(keys);
  for (const k of g.slots) if (k !== null && !kept.has(k)) m.cells.delete(k);
  g.slots = keys;
  keys.forEach((k, slot) => {
    const c = m.cells.get(k)!;
    if (c.slot === slot) return;
    c.from = { group: g.name, slot: c.slot };
    c.slot = slot;
    c.movedAt = t;
  });
}

function enter(m: MatrixModel, e: Entity, t: number, animate: boolean): Cell {
  const slot = take(groupOf(m, e.group), e.key);
  return { ...e, slot, from: null, movedAt: -Infinity, bornAt: animate ? t : -Infinity, goneAt: null, was: null, colorAt: -Infinity, pulseAt: -Infinity };
}

function changed(m: MatrixModel, c: Cell, e: Entity): boolean {
  if (m.stateful) return c.state !== e.state;
  if (c.value === null || e.value === null) return c.value !== e.value;
  return Math.abs(e.value - c.value) > (m.hi - m.lo) * 0.25;
}

function refresh(m: MatrixModel, c: Cell, e: Entity, t: number, animate: boolean) {
  if (c.group !== e.group) {
    release(m, c);
    c.from = { group: c.group, slot: c.slot };
    c.group = e.group;
    c.slot = take(groupOf(m, e.group), c.key);
    c.movedAt = t;
  }
  if (animate && changed(m, c, e)) c.pulseAt = t;
  if (animate && colorOf(m, c) !== colorOf(m, e)) {
    c.was = colorOf(m, c);
    c.colorAt = t;
  }
  c.value = e.value;
  c.state = e.state;
  c.t = e.t;
  if (c.goneAt !== null) {
    c.goneAt = null;
    c.bornAt = t;
  }
}

function place(m: MatrixModel, list: readonly Entity[], t: number, animate: boolean) {
  const seen = new Set<string>();
  for (const e of list) {
    seen.add(e.key);
    const c = m.cells.get(e.key);
    if (c) refresh(m, c, e, t, animate);
    else m.cells.set(e.key, enter(m, e, t, animate));
  }
  for (const c of m.cells.values()) {
    if (seen.has(c.key) || c.goneAt !== null) continue;
    if (animate) c.goneAt = t;
    else {
      release(m, c);
      m.cells.delete(c.key);
    }
  }
  if (!animate) prune(m, t);
}

function update(prev: MatrixModel | null, r: Reading, s: MatrixSpec, t: number): MatrixModel {
  const missing = missingColumn(r, [s.key, s.value, s.state, s.category, s.time]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const animate = Number.isFinite(t) && m.cells.size > 0;
  prune(m, t);
  const all = [...entitiesOf(r, s).values()];
  m.total = all.length;
  const list = all.slice(0, MAX_CELLS);
  foldGroups(list);
  list.sort((a, b) => byName(a.key, b.key));
  m.stateful = s.rules.length > 0 || !!s.state;
  const values = list.map((e) => e.value).filter((v): v is number => v !== null);
  m.lo = values.length ? Math.min(...values) : 0;
  m.hi = values.length ? Math.max(...values) : 1;
  place(m, list, t, animate);
  for (const g of m.groups) repack(m, g, t);
  m.decimals = s.decimals ?? (s.value ? decimalsIn(r.rows, s.value) : 0);
  if (animate) m.lastChange = t;
  return m;
}

interface Band {
  group: Group;
  x: number;
  y: number;
  rows: number;
}

interface Layout {
  x: number;
  top: number;
  w: number;
  h: number;
  /** Width of a group's block, for its label. */
  bw: number;
  cols: number;
  c: number;
  labelH: number;
  bands: Map<string, Band>;
}

const labelSize = (labelH: number) => labelH * 0.68;

interface Grid {
  /** Groups per row of blocks, cell columns per block, cell size. */
  gc: number;
  cols: number;
  c: number;
}

/** Cell rows of each row of blocks when groups fill `gc` blocks per row. */
function blockRows(groups: readonly Group[], gc: number, cols: number): number[] {
  const out: number[] = [];
  groups.forEach((g, i) => {
    const r = Math.floor(i / gc);
    out[r] = Math.max(out[r] ?? 0, Math.ceil(g.slots.length / cols));
  });
  return out;
}

const MIN_BLOCK_W = 90;

/** Largest square cell for which every group's block fits the box, trying one to G blocks per row. */
function gridOf(groups: readonly Group[], w: number, h: number, labelH: number): Grid {
  const longest = Math.max(1, ...groups.map((g) => g.slots.length));
  const gap = Math.max(labelH, 12);
  let best: Grid = { gc: 1, cols: longest, c: w / longest };
  for (let gc = 1; gc <= Math.max(1, groups.length); gc++) {
    const bw = (w - gap * (gc - 1)) / gc;
    if (gc > 1 && bw < MIN_BLOCK_W) break;
    const lines = Math.ceil(groups.length / gc);
    const room = h - lines * labelH - labelH * 0.5 * (lines - 1);
    if (room <= 0) continue;
    for (let cols = 1; cols <= longest; cols++) {
      if (bw / cols <= best.c) break;
      const rows = blockRows(groups, gc, cols).reduce((x, y) => x + y, 0);
      const c = Math.min(bw / cols, room / rows);
      if (c > best.c) best = { gc, cols, c };
    }
  }
  return best;
}

function headerHeight(f: Frame): number {
  if (detail(f) === "far") {
    const pad = Math.max(10, f.h * 0.06);
    const size = Math.max(10, Math.min(40, f.h * 0.09));
    return pad + size * 1.45 + size * 1.1;
  }
  return f.body.y + 8 + 22;
}

function layoutOf(m: MatrixModel, f: Frame): Layout {
  const far = detail(f) === "far";
  const pad = far ? Math.max(10, f.h * 0.06) : 12;
  const top = headerHeight(f);
  const x = f.body.x + pad;
  const w = f.body.w - pad * 2;
  const h = f.body.y + f.body.h - top - (far ? pad : 18);
  const grouped = m.groups.length > 1 || (m.groups[0] && m.groups[0].name !== NO_GROUP);
  let labelH = 0;
  if (grouped) labelH = far ? Math.max(12, Math.min(30, f.h * 0.075)) : 18;
  const { gc, cols, c } = gridOf(m.groups, w, h, labelH);
  const gap = Math.max(labelH, 12);
  const bw = gc > 1 ? (w - gap * (gc - 1)) / gc : w;
  const bands = new Map<string, Band>();
  let y = top;
  blockRows(m.groups, gc, cols).forEach((rows, line) => {
    m.groups.slice(line * gc, line * gc + gc).forEach((g, i) => {
      bands.set(g.name, { group: g, x: x + i * (bw + gap), y: y + labelH, rows: Math.ceil(g.slots.length / cols) });
    });
    y += labelH + rows * c + labelH * 0.5;
  });
  return { x, top, w, h, bw, cols, c, labelH, bands };
}

function slotXY(L: Layout, group: string, slot: number): { x: number; y: number } | null {
  const b = L.bands.get(group);
  if (!b) return null;
  return { x: b.x + (slot % L.cols) * L.c, y: b.y + Math.floor(slot / L.cols) * L.c };
}

function cellXY(L: Layout, c: Cell, f: Frame): { x: number; y: number } | null {
  const to = slotXY(L, c.group, c.slot);
  if (!to || !c.from) return to;
  const k = f.reduced ? 1 : Math.min(1, Math.max(0, (f.t - c.movedAt) / MOVE_S));
  if (k >= 1) {
    c.from = null;
    return to;
  }
  const from = slotXY(L, c.from.group, c.from.slot) ?? to;
  const e = easeCubicInOut(k);
  return { x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e };
}

function alphaOf(c: Cell, f: Frame): number {
  if (c.goneAt !== null) return 1 - progress(f, c.goneAt, FADE_S);
  return progress(f, c.bornAt, FADE_S);
}

function fillOf(m: MatrixModel, c: Cell, f: Frame): string {
  const to = colorOf(m, c);
  if (c.was === null) return to;
  const k = progress(f, c.colorAt, FADE_S);
  if (k >= 1) {
    c.was = null;
    return to;
  }
  return interpolateRgb(c.was, to)(k);
}

/** Steady cells batched by colour; cells fading or changing colour drawn one by one. */
function drawCells(ctx: CanvasRenderingContext2D, m: MatrixModel, L: Layout, f: Frame) {
  const size = Math.max(f.px * 0.6, L.c * (L.c / f.px > 6 ? 0.84 : 0.9));
  const off = (L.c - size) / 2;
  const radius = L.c / f.px > 10 ? Math.min(3 * f.px, size * 0.18) : 0;
  const batches = new Map<string, number[]>();
  for (const c of m.cells.values()) {
    const p = cellXY(L, c, f);
    if (!p) continue;
    const a = alphaOf(c, f);
    const color = fillOf(m, c, f);
    if (a >= 1) {
      const list = batches.get(color);
      if (list) list.push(p.x + off, p.y + off);
      else batches.set(color, [p.x + off, p.y + off]);
      continue;
    }
    ctx.globalAlpha = a;
    ctx.fillStyle = color;
    ctx.beginPath();
    cellPath(ctx, p.x + off, p.y + off, size, radius);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  for (const [color, xy] of batches) {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i < xy.length; i += 2) cellPath(ctx, xy[i], xy[i + 1], size, radius);
    ctx.fill();
  }
}

function cellPath(ctx: CanvasRenderingContext2D, x: number, y: number, size: number, radius: number) {
  if (radius > 0) {
    ctx.roundRect(x, y, size, size, radius);
  } else ctx.rect(x, y, size, size);
}

function drawPulses(ctx: CanvasRenderingContext2D, m: MatrixModel, L: Layout, f: Frame) {
  if (f.reduced) return;
  ctx.strokeStyle = THEME.accent;
  for (const c of m.cells.values()) {
    const k = (f.t - c.pulseAt) / PULSE_S;
    if (k < 0 || k >= 1) continue;
    const p = cellXY(L, c, f);
    if (!p) continue;
    const grow = L.c * 0.5 * easeCubicInOut(k);
    ctx.globalAlpha = 0.9 * (1 - k);
    ctx.lineWidth = Math.max(f.px * 1.5, L.c * 0.12);
    ctx.strokeRect(p.x - grow * 0.5, p.y - grow * 0.5, L.c + grow, L.c + grow);
  }
  ctx.globalAlpha = 1;
}

interface Counts {
  critico: number;
  aviso: number;
  ok: number;
  inactivo: number;
}

function countsOf(cells: Iterable<Cell>): Counts {
  const n: Counts = { critico: 0, aviso: 0, ok: 0, inactivo: 0 };
  for (const c of cells) if (c.goneAt === null && c.state) n[c.state]++;
  return n;
}

function liveIn(m: MatrixModel, g: Group): Cell[] {
  const out: Cell[] = [];
  for (const k of g.slots) {
    const c = k === null ? undefined : m.cells.get(k);
    if (c?.goneAt === null) out.push(c);
  }
  return out;
}

/** Counts of crítico and aviso, right-aligned in their colours. */
function drawGroupCounts(ctx: CanvasRenderingContext2D, n: Counts, right: number, y: number) {
  ctx.textAlign = "right";
  let x = right;
  for (const st of ["aviso", "critico"] as const) {
    if (!n[st]) continue;
    const text = num(n[st]);
    ctx.fillStyle = stateColor(st);
    ctx.fillText(text, x, y);
    x -= ctx.measureText(text).width + 6;
    ctx.fillRect(x - 6, y - 7, 6, 6);
    x -= 12;
  }
  ctx.textAlign = "left";
  return right - x;
}

function drawLabels(ctx: CanvasRenderingContext2D, m: MatrixModel, L: Layout, f: Frame) {
  if (!L.labelH) return;
  const far = detail(f) === "far";
  ctx.font = font(labelSize(L.labelH), far ? 600 : 550);
  ctx.textBaseline = "alphabetic";
  const right = L.cols * L.c;
  for (const b of L.bands.values()) {
    const y = b.y - L.labelH * 0.28;
    const name = b.group.name === NO_GROUP ? "Sin grupo" : b.group.name;
    if (far) {
      ctx.fillStyle = THEME.muted;
      haloText(ctx, fit(ctx, name, L.bw), b.x, y, 3 * f.px);
      continue;
    }
    const live = liveIn(m, b.group);
    const used = m.stateful ? drawGroupCounts(ctx, countsOf(live), b.x + right, y) : 0;
    ctx.fillStyle = THEME.muted;
    ctx.fillText(fit(ctx, `${name} · ${num(live.length)}`, right - used - 4), b.x, y);
  }
}

function stateItems(m: MatrixModel) {
  const n = countsOf(m.cells.values());
  return (["critico", "aviso", "ok", "inactivo"] as const).filter((s) => n[s] > 0).map((s) => ({ label: `${STATE_LABEL[s]} ${num(n[s])}`, color: colorOf(m, { state: s, value: null }) }));
}

function drawHead(ctx: CanvasRenderingContext2D, m: MatrixModel, s: MatrixSpec, f: Frame) {
  if (detail(f) !== "far") {
    const items = m.stateful ? stateItems(m) : [];
    if (items.length) legend(ctx, items, f.body.x + 12, f.body.y + 8, f.body.w - 24);
    else rangeNote(ctx, m, s, f.body.x + 12, f.body.y + 14, 10.5);
    return;
  }
  const y = farTitle(ctx, kind.title(s), f);
  const size = Math.max(10, Math.min(40, f.h * 0.09)) * 0.82;
  const pad = Math.max(10, f.h * 0.06);
  ctx.font = font(size, 650);
  ctx.textBaseline = "middle";
  let x = pad;
  for (const it of m.stateful ? stateItems(m) : []) {
    ctx.fillStyle = it.color;
    ctx.beginPath();
    ctx.arc(x + size * 0.3, y + size * 0.45, size * 0.3, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = THEME.ink;
    const text = it.label.split(" ").at(-1)!;
    ctx.fillText(text, x + size * 0.8, y + size * 0.48);
    x += size * 1.6 + ctx.measureText(text).width;
  }
}

function rangeNote(ctx: CanvasRenderingContext2D, m: MatrixModel, s: MatrixSpec, x: number, y: number, size: number) {
  if (!s.value || m.lo === m.hi) return;
  ctx.font = font(size, 550);
  ctx.textBaseline = "middle";
  ctx.fillStyle = THEME.muted;
  const lo = withUnit(num(m.lo, m.decimals), s.unit);
  ctx.fillText(lo, x, y);
  const rx = x + ctx.measureText(lo).width + 6;
  for (let i = 0; i < 12; i++) {
    ctx.fillStyle = sequential(0.12 + (0.88 * i) / 11);
    ctx.fillRect(rx + i * 5, y - 4, 5, 8);
  }
  ctx.fillStyle = THEME.muted;
  ctx.fillText(withUnit(num(m.hi, m.decimals), s.unit), rx + 66, y);
}

/** Key and value inside cells large enough to read them. */
function drawCellText(ctx: CanvasRenderingContext2D, m: MatrixModel, s: MatrixSpec, L: Layout, f: Frame) {
  const screen = L.c / f.px;
  if (detail(f) !== "near" || screen < 40) return;
  const size = Math.min(12, L.c * 0.2);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const c of m.cells.values()) {
    const p = cellXY(L, c, f);
    if (!p || c.goneAt !== null) continue;
    const dark = c.state === "critico" || (!m.stateful && c.value !== null && (c.value - m.lo) / (m.hi - m.lo || 1) > 0.55);
    ctx.fillStyle = dark ? THEME.card : THEME.ink;
    ctx.font = font(size, 600);
    const showValue = screen >= 56 && c.value !== null;
    ctx.fillText(fit(ctx, c.key, L.c * 0.86), p.x + L.c / 2, p.y + L.c / 2 - (showValue ? size * 0.6 : 0));
    if (showValue) {
      ctx.font = font(size * 0.92, 500);
      ctx.fillText(fit(ctx, withUnit(num(c.value!, m.decimals), s.unit), L.c * 0.86), p.x + L.c / 2, p.y + L.c / 2 + size * 0.7);
    }
  }
  ctx.textAlign = "left";
}

function cellAt(m: MatrixModel, L: Layout, p: { x: number; y: number }): Cell | null {
  for (const b of L.bands.values()) {
    if (p.y < b.y || p.y >= b.y + b.rows * L.c || p.x < b.x || p.x >= b.x + L.cols * L.c) continue;
    const col = Math.floor((p.x - b.x) / L.c);
    const key = b.group.slots[Math.floor((p.y - b.y) / L.c) * L.cols + col];
    const c = key ? m.cells.get(key) : undefined;
    return c?.goneAt === null ? c : null;
  }
  return null;
}

function tipOf(m: MatrixModel, s: MatrixSpec, c: Cell): Tip {
  const lines = [];
  if (c.value !== null) lines.push({ label: "Valor", value: withUnit(num(c.value, m.decimals), s.unit), color: m.stateful ? undefined : colorOf(m, c) });
  if (c.state) lines.push({ label: "Estado", value: STATE_LABEL[c.state], color: stateColor(c.state) });
  if (c.group !== NO_GROUP) lines.push({ label: "Grupo", value: c.group });
  if (!lines.length) lines.push({ label: "Estado", value: "Sin estado" });
  return { title: c.key, lines, foot: c.t === null ? undefined : full(new Date(c.t)) };
}

function drawHover(ctx: CanvasRenderingContext2D, m: MatrixModel, s: MatrixSpec, L: Layout, f: Frame) {
  if (!f.hover || detail(f) === "far") return;
  const c = cellAt(m, L, f.hover);
  const p = c ? cellXY(L, c, f) : null;
  if (!c || !p) return;
  ctx.strokeStyle = THEME.ink;
  ctx.lineWidth = Math.max(f.px * 1.5, Math.min(2, L.c * 0.08));
  ctx.strokeRect(p.x, p.y, L.c, L.c);
  tooltip(ctx, tipOf(m, s, c), { x: p.x + L.c, y: p.y + L.c / 2 }, f.body);
}

function draw(ctx: CanvasRenderingContext2D, m: MatrixModel, s: MatrixSpec, f: Frame): boolean {
  if (m.missing) {
    missingMessage(ctx, m.missing, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.cells.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const L = layoutOf(m, f);
  drawHead(ctx, m, s, f);
  drawCells(ctx, m, L, f);
  drawPulses(ctx, m, L, f);
  drawCellText(ctx, m, s, L, f);
  drawLabels(ctx, m, L, f);
  if (m.total > MAX_CELLS && detail(f) !== "far") cornerNote(ctx, `${num(MAX_CELLS)} de ${num(m.total)} elementos`, f);
  drawHover(ctx, m, s, L, f);
  return !f.reduced && f.t - m.lastChange < Math.max(PULSE_S, MOVE_S);
}

function valueParts(m: MatrixModel, s: MatrixSpec, live: Cell[], label: (c: Cell) => string): string[] {
  const top = live.filter((c) => c.value !== null).sort((x, y) => y.value! - x.value!).slice(0, 3);
  const out = [`de ${withUnit(num(m.lo, m.decimals), s.unit)} a ${withUnit(num(m.hi, m.decimals), s.unit)}`];
  if (top.length) out.push(`mayores: ${top.map(label).join(", ")}`);
  return out;
}

function summary(m: MatrixModel, s: MatrixSpec): string {
  const name = `Matriz «${kind.title(s)}»`;
  if (m.missing) return `${name}: falta la columna «${m.missing}».`;
  const live = [...m.cells.values()].filter((c) => c.goneAt === null);
  if (!live.length) return `${name}: sin datos.`;
  const groups = m.groups.filter((g) => g.name !== NO_GROUP).length;
  const inGroups = groups ? " en " + groups + " grupos" : "";
  const parts = [`${num(live.length)} elementos${inGroups}`];
  const n = countsOf(live);
  const states = (["critico", "aviso", "ok", "inactivo"] as const).filter((st) => n[st]).map((st) => (st === "inactivo" ? `${num(n[st])} sin señal` : `${num(n[st])} en ${STATE_LABEL[st].toLowerCase()}`));
  if (states.length) parts.push(states.join(", "));
  const rank = (c: Cell) => SEVERITY[c.state ?? "ok"];
  const worst = live.filter((c) => c.state === "critico" || c.state === "aviso").sort((a, b) => rank(b) - rank(a) || (b.value ?? 0) - (a.value ?? 0)).slice(0, 3);
  const label = (c: Cell) => (c.value === null ? c.key : `${c.key} (${withUnit(num(c.value, m.decimals), s.unit)})`);
  if (worst.length) parts.push(`peores: ${worst.map(label).join(", ")}`);
  else if (!m.stateful && s.value) parts.push(...valueParts(m, s, live, label));
  if (m.total > MAX_CELLS) parts.push(`se muestran ${num(MAX_CELLS)} de ${num(m.total)}`);
  return `${name}: ${parts.join("; ")}.`;
}

const ZONES = ["Norte", "Centro", "Sur", "Puerto"];

function sampleRowsAt(step: number) {
  return Array.from({ length: 96 }, (_, u) => {
    const v = 50 + 25 * Math.sin(step * 0.35 + u * 0.7) + 10 * noise(u * 17 + step) + (u % 23 === 5 ? 30 : 0);
    let estado = "normal";
    if (v >= 88) estado = "crítico";
    else if (v >= 74) estado = "aviso";
    return { equipo: `E-${String(u + 1).padStart(3, "0")}`, zona: ZONES[u % ZONES.length], carga: Math.round(v), estado };
  });
}

export const kind: LiveKind<MatrixSpec, MatrixModel> = {
  ...info,
  update,
  draw,
  sample: (step = 0) => ({
    reading: sampleReading(sampleRowsAt(step)),
    spec: { key: "equipo", value: "carga", state: "estado", category: "zona", time: null, label: "Equipos por zona", unit: "%", decimals: null, rules: [], states: [] },
  }),
  hit(m, _s, f, p) {
    if (m.missing || detail(f) === "far") return null;
    return cellAt(m, layoutOf(m, f), p)?.key ?? null;
  },
  summary,
};

export type { MatrixSpec };
