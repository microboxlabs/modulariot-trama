// Bands: the edges between prep nodes drawn as wide strokes whose width is the rows they carry.
import type { NodeState } from "../prep/types";
import { THEME } from "../theme";
import type { Rect } from "./document";
import { bezier, type Route } from "./edges";
import type { Side } from "./geometry";
import { hatch } from "./hatch";
import { withAlpha } from "./kinds/color";
import { font } from "./kinds/draw";
import { num } from "./kinds/format";
import { clamp } from "./motion";

export const BAND_MIN = 3;
export const BAND_MAX = 28;
/** Width of a band whose rows are not counted yet; it is dashed. */
export const BAND_DASHED = 1.5;
/** A hatched band is at least this wide, so the hatch does not read as a dashed line. */
export const BAND_HATCH_MIN = 4;
const BAND_GAP = 4;
export const STUB_LEN = 40;
/** The stub leaves the card's bottom edge this far from its left edge. */
export const STUB_X = 64;
const STUB_PILL_GAP = 9;
/** Zoom at or above which a band shows its row count. */
export const LABEL_K = 0.6;
/** Seconds a width change takes. */
export const WIDTH_S = 0.42;

/** `3 + 25 × sqrt(rows / max)` world units, between 3 and 28; `max` is the largest count on the board. */
export function bandWidth(rows: number, max: number): number {
  if (Number.isNaN(max) || max <= 0) return BAND_MIN;
  return clamp(BAND_MIN + 25 * Math.sqrt(Math.max(0, rows) / max), BAND_MIN, BAND_MAX);
}

export interface Band {
  /** Rows the band carries; null before the node it leaves has a count. */
  rows: number | null;
  hatched: boolean;
  w: number;
}

const partial = (s: NodeState | undefined) => s?.quality === "example" || s?.quality === "sample";

/** The band that leaves a node in state `from`, on a board whose largest count is `max`. */
export function bandOf(from: NodeState | undefined, max: number): Band {
  const rows = from?.rowsOut;
  if (rows === undefined || from?.status === "waiting_file") return { rows: null, hatched: false, w: BAND_DASHED };
  const hatched = partial(from);
  const w = bandWidth(rows, max);
  return { rows, hatched, w: hatched ? Math.max(BAND_HATCH_MIN, w) : w };
}

/** The stub under a step that has a key and left rows out; null otherwise. */
export function stubOf(state: NodeState | undefined, keyed: boolean, max: number): { rows: number; w: number } | null {
  const rows = state?.rowsLeftOut;
  if (!keyed || !rows || rows <= 0) return null;
  return { rows, w: Math.max(BAND_HATCH_MIN, bandWidth(rows, max)) };
}

/** The largest row count among `states`, the one scale of a board's bands and stubs. */
export function maxRows(states: Iterable<NodeState | undefined>): number {
  let max = 0;
  for (const s of states) max = Math.max(max, s?.rowsOut ?? 0, s?.rowsLeftOut ?? 0);
  return max;
}

/** Rows in compact form: "20", "9,2 mil", "1,4 M". */
export function rowsShort(n: number): string {
  const short = (v: number) => {
    const s = num(v, 1);
    return s.endsWith(",0") ? s.slice(0, -2) : s;
  };
  if (n < 1000) return num(n);
  if (n < 1e6) return `${short(n / 1000)} mil`;
  return `${short(n / 1e6)} M`;
}

/** The standard ease, cubic-bezier(0.2, 0, 0, 1). */
export function easeStandard(x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  let lo = 0, hi = 1, s = x;
  for (let i = 0; i < 24; i++) {
    s = (lo + hi) / 2;
    const u = 1 - s;
    const bx = 3 * u * u * s * 0.2 + s * s * s;
    if (bx < x) lo = s;
    else hi = s;
  }
  const u = 1 - s;
  return 3 * u * s * s + s * s * s;
}

/** Widths that ease to a new value over WIDTH_S when it changes; the first value is taken at once. */
export class EasedWidths {
  private readonly m = new Map<string, { from: number; to: number; at: number }>();

  /** The width of `id` at `t` seconds; `moving` while it eases. */
  at(id: string, target: number, t: number, instant: boolean): { w: number; moving: boolean } {
    const e = this.m.get(id);
    if (!e || instant) {
      this.m.set(id, { from: target, to: target, at: -Infinity });
      return { w: target, moving: false };
    }
    const k = (t - e.at) / WIDTH_S;
    const now = k >= 1 ? e.to : e.from + (e.to - e.from) * easeStandard(k);
    if (e.to !== target) {
      this.m.set(id, { from: now, to: target, at: t });
      return { w: now, moving: true };
    }
    return { w: now, moving: k < 1 };
  }

  prune(keep: ReadonlySet<string>) {
    for (const id of this.m.keys()) if (!keep.has(id)) this.m.delete(id);
  }
}

export interface BandEnd {
  id: string;
  from: string;
  to: string;
  r: Route;
  w: number;
}

const center = (r: Rect) => ({ x: r.x + r.w / 2, y: r.y + r.h / 2 });

type BandAtSide = { band: BandEnd; start: boolean; other: { x: number; y: number }; side: Side };

/**
 * Bands that leave or reach the same side of a node lie side by side, ordered by where their other
 * end is, instead of on top of each other at the side's midpoint. Returns the shifted routes by id.
 */
export function stackBands(bands: readonly BandEnd[], rectOf: (id: string) => Rect | undefined): Map<string, Route> {
  const out = new Map<string, Route>();
  const groups = new Map<string, BandAtSide[]>();
  for (const b of bands) {
    out.set(b.id, b.r);
    const a = rectOf(b.from), z = rectOf(b.to);
    if (!a || !z || !b.r.to) continue;
    const add = (key: string, start: boolean, other: Rect, side: Side) => {
      const list = groups.get(key) ?? [];
      list.push({ band: b, start, other: center(other), side });
      groups.set(key, list);
    };
    add(`${b.from}:${b.r.from}`, true, z, b.r.from);
    add(`${b.to}:${b.r.to}`, false, a, b.r.to);
  }
  for (const list of groups.values()) if (list.length >= 2) spreadGroup(list, out);
  return out;
}

function spreadGroup(list: BandAtSide[], out: Map<string, Route>) {
  const vertical = list[0].side === "left" || list[0].side === "right";
  list.sort((p, q) => (vertical ? p.other.y - q.other.y : p.other.x - q.other.x));
  const total = list.reduce((s, e) => s + e.band.w, 0) + BAND_GAP * (list.length - 1);
  let at = -total / 2;
  for (const e of list) {
    const d = at + e.band.w / 2;
    at += e.band.w + BAND_GAP;
    const r = out.get(e.band.id)!;
    const dx = vertical ? 0 : d, dy = vertical ? d : 0;
    out.set(
      e.band.id,
      e.start
        ? { ...r, p0: { x: r.p0.x + dx, y: r.p0.y + dy }, c0: { x: r.c0.x + dx, y: r.c0.y + dy } }
        : { ...r, p1: { x: r.p1.x + dx, y: r.p1.y + dy }, c1: { x: r.c1.x + dx, y: r.c1.y + dy } },
    );
  }
}

export interface BandLook {
  px: number;
  night: boolean;
  selected: boolean;
  hovered: boolean;
}

function curve(ctx: CanvasRenderingContext2D, r: Route) {
  ctx.beginPath();
  ctx.moveTo(r.p0.x, r.p0.y);
  ctx.bezierCurveTo(r.c0.x, r.c0.y, r.c1.x, r.c1.y, r.p1.x, r.p1.y);
}

/** The colour of a solid band. */
export function bandInk(o: Pick<BandLook, "night" | "selected" | "hovered">): string {
  if (o.selected) return withAlpha(THEME.accent, 0.35);
  const a = (o.night ? 0.26 : 0.2) + (o.hovered ? 0.12 : 0);
  return `rgba(${THEME.edgeRgb}, ${a})`;
}

/** Strokes band `b` along `r` at width `w` (eased): solid, hatched, or thin and dashed before it has a count. */
export function strokeBand(ctx: CanvasRenderingContext2D, r: Route, b: Band, w: number, o: BandLook) {
  ctx.save();
  ctx.lineCap = "butt";
  curve(ctx, r);
  if (b.rows === null) {
    ctx.lineWidth = Math.max(BAND_DASHED, o.px);
    const alpha = o.hovered ? 0.6 : 0.34;
    ctx.strokeStyle = o.selected ? THEME.accent : `rgba(${THEME.edgeRgb}, ${alpha})`;
    ctx.setLineDash([4, 4]);
  } else {
    ctx.lineWidth = w;
    ctx.strokeStyle = b.hatched && !o.selected ? hatch(ctx) : bandInk(o);
  }
  ctx.stroke();
  ctx.restore();
}

/** A small text on a pill of card colour, centred at (x, y). */
function pill(
  ctx: CanvasRenderingContext2D,
  text: string,
  { x, y, size }: { x: number; y: number; size: number },
  { color, ring }: { color: string; ring: string | null },
  px: number,
) {
  ctx.font = font(size, 500);
  const tw = ctx.measureText(text).width;
  const padX = ring ? size * 0.58 : 4;
  const h = size * (ring ? 1.62 : 1.43);
  ctx.beginPath();
  ctx.roundRect(x - tw / 2 - padX, y - h / 2, tw + padX * 2, h, ring ? h / 2 : 4);
  ctx.fillStyle = THEME.card;
  ctx.fill();
  if (ring) {
    ctx.strokeStyle = ring;
    ctx.lineWidth = Math.max(px, 1);
    ctx.stroke();
  }
  ctx.fillStyle = color;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(text, x, y + 0.5);
  ctx.textAlign = "left";
}

/** The row count at the middle of a band. */
export function bandLabel(ctx: CanvasRenderingContext2D, r: Route, rows: number, px: number) {
  const m = bezier(r, 0.5);
  pill(ctx, rowsShort(rows), { x: m.x, y: m.y, size: 10.5 }, { color: THEME.muted, ring: null }, px);
}

export interface Stub {
  x: number;
  y0: number;
  y1: number;
  w: number;
  pill: { x: number; y: number; size: number };
}

/** Where the stub of node `n` hangs; `far` draws its pill larger so it stays readable. */
export function stubAt(n: Rect, w: number, far: boolean): Stub {
  const x = n.x + STUB_X;
  const y0 = n.y + n.h;
  const size = far ? 18 : 10.5;
  return { x, y0, y1: y0 + STUB_LEN, w, pill: { x, y: y0 + STUB_LEN + STUB_PILL_GAP * (far ? 1.6 : 1), size } };
}

export const stubText = (rows: number) => `${num(rows)} fuera`;

/** The hatched stub and, unless `bare`, its pill "N fuera". */
export function drawStub(ctx: CanvasRenderingContext2D, s: Stub, rows: number, px: number, bare: boolean) {
  ctx.save();
  ctx.lineCap = "butt";
  ctx.beginPath();
  ctx.moveTo(s.x, s.y0);
  ctx.lineTo(s.x, s.y1);
  ctx.lineWidth = s.w;
  ctx.strokeStyle = hatch(ctx);
  ctx.stroke();
  if (!bare) pill(ctx, stubText(rows), s.pill, { color: THEME.accentText, ring: withAlpha(THEME.accent, 0.35) }, px);
  ctx.restore();
}

/** Whether `p` is on the stub or its pill; `tol` in board units. */
export function hitStub(s: Stub, rows: number, p: { x: number; y: number }, tol: number): boolean {
  const half = Math.max(s.w / 2, tol);
  if (Math.abs(p.x - s.x) <= half && p.y >= s.y0 && p.y <= s.y1) return true;
  const pw = (stubText(rows).length * s.pill.size * 0.6) / 2 + s.pill.size;
  return Math.abs(p.x - s.pill.x) <= pw && Math.abs(p.y - s.pill.y) <= s.pill.size;
}
