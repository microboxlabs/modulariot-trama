import { hierarchy, partition, type HierarchyNode, type HierarchyRectangularNode } from "d3-hierarchy";
import { arc } from "d3-shape";
import { z } from "zod";
import type { Reading } from "../../live/data";
import { THEME } from "../../theme";
import { blend, KeyColors, OTHERS } from "./color";
import { placeCallouts, type Callout } from "./donut.labels";
import { blank, cornerNote, farTitle, farTitleH, fit, font, noise, sampleReading, tooltip } from "./draw";
import { compact, num, pct, withUnit } from "./format";
import { detail, Glide, Marks, type Detail } from "./marks";
import { choice } from "./options";
import { decimalsIn, missingColumn } from "./rows";
import { fold, MAX_SERIES } from "./stream";
import { capLeaves, leavesOf, nodeTip, pathText, SEP, treeOf, type Datum, type Leaf } from "./tree";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  parent: z.string().min(1).nullable().default(null),
  category: z.string().min(1),
  key: z.string().min(1).nullable().default(null),
  value: z.string().min(1),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  shape: z.enum(["donut", "pie"]).default("donut"),
  labels: z.enum(["around", "list", "none"]).default("around"),
  figure: z.enum(["share", "value"]).default("share"),
  perspective: z.enum(["flat", "tilted"]).default("flat"),
  pull: z.string().max(80).nullable().default(null),
});

export type DonutSpec = z.output<typeof spec>;

/** Angles in radians from twelve o'clock, radii as a share of the outer radius, `s` the fill strength. */
type ArcV = { a0: number; a1: number; r0: number; r1: number; s: number };
type Node = HierarchyRectangularNode<Datum>;

export interface DonutModel {
  root: Node | null;
  nodes: Map<string, Node>;
  arcs: Marks<ArcV>;
  /** Fill strength of each path: near 1 is the group's colour, lower values go toward the card. */
  strength: Map<string, number>;
  colors: KeyColors;
  /** Path of the group shown as the whole circle; "" for everything. */
  zoom: string;
  /** How far out each hovered or pulled path is, 0 to 1. */
  lift: Map<string, number>;
  /** `lo` is 0 when flat and 1 when tilted. */
  tilt: Glide;
  total: number;
  /** Top-level categories before folding into "Otros". */
  count: number;
  leaves: number;
  shown: number;
  decimals: number;
  missing: string | null;
  loaded: boolean;
  version: number;
  /** Width of the widest label beside the chart, and what it was measured for. */
  side: { key: string; w: number };
}

export const LEAF_CAP = 240;
const TAU = Math.PI * 2;
/** Radius of the hole for one, two and three rings. */
const HOLES = [0.58, 0.4, 0.3];
/** Fill strength of the group in the centre of a zoomed view. */
const CORE = 0.14;
const LIFT = 7;
const GAP = 2;
/** How much a tilted view loses of its height, and the height of its wall, as shares of the radius. */
const SQUASH = 0.42;
const WALL = 0.2;
const ROW = 20;
const COLUMNS = ["parent", "category", "key", "value"] as const;

const tiltOf = (s: DonutSpec) => (s.perspective === "tilted" ? 1 : 0);
const topOf = (path: string) => path.split(SEP)[0];
const related = (a: string, b: string) => a === b || a.startsWith(b + SEP) || b.startsWith(a + SEP);
/** Whether `path` is inside the zoomed group; arcs outside it are closing and take no label. */
const within = (m: DonutModel, path: string) => !m.zoom || path.startsWith(m.zoom + SEP);

function empty(missing: string | null, s: DonutSpec): DonutModel {
  const tilt = tiltOf(s);
  const m: DonutModel = {
    root: null,
    nodes: new Map(),
    // The first reading opens from twelve o'clock; later parts grow from where they start.
    arcs: new Marks<ArcV>({ enter: (to) => (m.loaded ? { ...to, a1: to.a0 } : { ...to, a0: 0, a1: 0 }), exit: (v) => ({ ...v, a1: v.a0 }) }),
    strength: new Map(),
    colors: new KeyColors(),
    zoom: "",
    lift: new Map(),
    tilt: new Glide(tilt, tilt + 1),
    total: 0,
    count: 0,
    leaves: 0,
    shown: 0,
    decimals: 0,
    missing,
    loaded: false,
    version: 0,
    side: { key: "", w: 0 },
  };
  return m;
}

/** Top-level names past the palette become "Otros"; their leaves keep the lower levels and add up. */
function foldTop(leaves: Map<string, Leaf>): { leaves: Map<string, Leaf>; count: number } {
  const tops = new Map<string, number>();
  for (const l of leaves.values()) tops.set(l.levels[0], (tops.get(l.levels[0]) ?? 0) + l.value);
  const { kept, count } = fold(new Map([[0, tops]]));
  if (tops.size <= kept.length) return { leaves, count };
  const named = new Set(kept.slice(0, -1));
  const out = new Map<string, Leaf>();
  for (const l of leaves.values()) {
    const levels = named.has(l.levels[0]) ? l.levels : [OTHERS, ...l.levels.slice(1)];
    const path = levels.join(SEP);
    const old = out.get(path);
    if (old) old.value += l.value;
    else out.set(path, { ...l, levels });
  }
  return { leaves: out, count };
}

const bySize = (a: HierarchyNode<Datum>, b: HierarchyNode<Datum>) =>
  Number(a.data.name === OTHERS) - Number(b.data.name === OTHERS) || (b.value ?? 0) - (a.value ?? 0) || a.data.name.localeCompare(b.data.name, "es");

/** The first ring wears the group's colour; lower rings are tints of it that fade from the biggest part to the smallest. */
function strengths(root: Node): Map<string, number> {
  const out = new Map<string, number>();
  root.each((n) => {
    const base = [0.94, 0.68, 0.46][Math.min(n.depth, 2)];
    const last = Math.max(1, (n.children?.length ?? 1) - 1);
    n.children?.forEach((c, i) => out.set(c.data.path, n.depth === 0 ? base : base * (1 - 0.5 * (i / last))));
  });
  return out;
}

/** Radii of the edges of `rings` rings from `hole` out; inner rings are wider. */
function ringEdges(rings: number, hole: number): number[] {
  const weights = Array.from({ length: rings }, (_, i) => 1 + 0.6 * (rings - 1 - i));
  const sum = weights.reduce((a, w) => a + w, 0);
  const edges = [hole];
  let at = hole;
  for (const w of weights) {
    at += ((1 - hole) * w) / sum;
    edges.push(at);
  }
  edges[rings] = 1;
  return edges;
}

function holeOf(s: DonutSpec, focus: Node): number {
  if (s.shape === "pie" && focus.depth === 0) return 0;
  return HOLES[Math.min(Math.max(focus.height, 1), HOLES.length) - 1];
}

const focusOf = (m: DonutModel): Node | null => m.root && (m.nodes.get(m.zoom) ?? m.root);

/** The figure a label gives of a part: its value, or its share of `whole`. */
function figureText(s: DonutSpec, m: DonutModel, v: number, whole: number): string {
  return s.figure === "value" ? withUnit(compact(v, m.decimals), s.unit) : pct(v / whole);
}

/** Points every arc at its place for the zoomed group: the group fills the circle and sits in the centre, its ancestors close. */
function retarget(m: DonutModel, s: DonutSpec, t: number) {
  const focus = focusOf(m);
  if (!focus || !m.root) {
    m.arcs.set([], t);
    return;
  }
  const span = focus.x1 - focus.x0 || 1;
  const edges = ringEdges(Math.max(focus.height, 1), holeOf(s, focus));
  const turn = (x: number) => Math.max(0, Math.min(1, (x - focus.x0) / span)) * TAU;
  const edge = (ring: number) => (ring < 0 ? 0 : edges[Math.min(ring, edges.length - 1)]);
  const targets = m.root
    .descendants()
    .filter((n) => n.depth > 0)
    .map((n) => {
      const ring = n.depth - focus.depth;
      const v: ArcV = { a0: turn(n.x0), a1: turn(n.x1), r0: edge(ring - 1), r1: edge(ring), s: ring <= 0 ? CORE : (m.strength.get(n.data.path) ?? 0.5) };
      return [n.data.path, v] as const;
    });
  m.arcs.set(targets, t);
}

function update(prev: DonutModel | null, r: Reading, s: DonutSpec, t: number): DonutModel {
  const missing = missingColumn(r, [s.parent, s.category, s.key, s.value]);
  if (missing) return empty(missing, s);
  const m = prev && !prev.missing ? prev : empty(null, s);
  const folded = foldTop(leavesOf(r.rows, [s.parent, s.category, s.key], s.value));
  const capped = capLeaves(folded.leaves, LEAF_CAP);
  const tree = hierarchy(treeOf(new Map(), capped))
    .sum((d) => (d.children ? 0 : d.value))
    .sort(bySize);
  const root = partition<Datum>().size([TAU, 1])(tree);
  m.root = capped.length ? root : null;
  m.nodes = new Map(root.descendants().map((n) => [n.data.path, n]));
  m.strength = strengths(root);
  for (const n of root.children ?? []) m.colors.slot(n.data.name);
  m.total = root.value ?? 0;
  m.count = folded.count;
  m.leaves = folded.leaves.size;
  m.shown = capped.length;
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  if (!m.nodes.get(m.zoom)?.children) m.zoom = "";
  const tilt = tiltOf(s);
  m.tilt.to(tilt, tilt + 1);
  retarget(m, s, t);
  m.loaded = true;
  m.version++;
  return m;
}

/** Parts that get a label beside the chart on each side, at most. */
const SIDE_LABELS = 8;

/** Measures the widest label beside the chart once per reading, zoom and figure: the names and figures of the biggest outer parts. */
function measureSide(ctx: CanvasRenderingContext2D, m: DonutModel, s: DonutSpec) {
  const focus = focusOf(m);
  const key = `${m.version}|${m.zoom}|${s.figure}|${s.unit}`;
  if (!focus || m.side.key === key) return;
  const whole = focus.value || 1;
  const leaves = focus
    .leaves()
    .sort((a, b) => (b.value ?? 0) - (a.value ?? 0))
    .slice(0, SIDE_LABELS * 2);
  let w = 0;
  for (const n of leaves) {
    ctx.font = font(10.5, 500);
    const figure = ctx.measureText(figureText(s, m, n.value ?? 0, whole)).width;
    ctx.font = font(10.5, 600);
    w = Math.max(w, ctx.measureText(n.data.name).width + 5 + figure);
  }
  m.side = { key, w };
}

interface Geo {
  level: Detail;
  cx: number;
  cy: number;
  /** Outer radius, share of the height a tilted view keeps, height of its wall and radius of the hole. */
  R: number;
  k: number;
  depth: number;
  hole: number;
  top: number;
  bottom: number;
  /** Labels beside the chart have room. */
  around: boolean;
  /** The list of parts, when it is asked for and has room. */
  list: { x: number; y: number; w: number; rows: Node[] } | null;
}

function geometry(m: DonutModel, s: DonutSpec, f: Frame): Geo {
  const level = detail(f);
  const far = level === "far";
  const pad = far ? Math.max(10, f.h * 0.06) : 12;
  const top = (far ? farTitleH(f.h) : f.body.y) + pad;
  const w = f.body.w - pad * 2;
  const h = Math.max(10, f.body.y + f.body.h - pad - top);
  const tau = m.tilt.lo;
  const k = 1 - SQUASH * tau;
  const focus = focusOf(m);
  const parts = focus?.children ?? [];
  const tall = (h - LIFT * 2) / (2 * k + WALL * tau);
  const need = m.side.w + 10;
  const side = Math.min(need, w * 0.34);
  const around = !far && s.labels === "around" && side >= Math.min(need, 80) && Math.min(tall, w / 2 - side - LIFT) >= 36;
  const listed = !far && s.labels === "list" && w >= 300 && h >= Math.min(parts.length, 3) * ROW;
  const beside = around ? side : 0;
  const wide = listed ? w * 0.23 : w / 2 - LIFT - beside;
  const R = Math.max(10, Math.min(tall, wide));
  const depth = WALL * tau * R;
  const cx = f.body.x + pad + (listed ? R + LIFT : w / 2);
  const rows = parts.slice(0, Math.floor(h / ROW));
  const listX = cx + R + LIFT + 20;
  return {
    level,
    cx,
    cy: top + (h - depth) / 2,
    R,
    k,
    depth,
    hole: focus ? holeOf(s, focus) * R : 0,
    top,
    bottom: top + h,
    around,
    list: listed ? { x: listX, y: top + Math.max(0, (h - rows.length * ROW) / 2), w: f.body.x + f.body.w - pad - listX, rows } : null,
  };
}

/** Distance from the centre and angle from twelve o'clock of a point of the frame, in the chart's own plane. */
function planeAt(g: Geo, p: { x: number; y: number }): { r: number; a: number } {
  const x = p.x - g.cx;
  const y = (p.y - g.cy) / g.k;
  return { r: Math.hypot(x, y), a: (Math.atan2(x, -y) + TAU) % TAU };
}

/**
 * Path of the part under `p`: a row of the list or an arc where it rests, so a lifted part does not slip
 * from under the pointer. Arcs overlap while they change places: the one drawn last is on top.
 */
function pathAt(m: DonutModel, g: Geo, p: { x: number; y: number } | null): string | null {
  if (!p) return null;
  if (g.list && p.x >= g.list.x && p.x <= g.list.x + g.list.w) return g.list.rows[Math.floor((p.y - g.list.y) / ROW)]?.data.path ?? null;
  const q = planeAt(g, p);
  let top: string | null = null;
  for (const a of m.arcs.all()) {
    if (a.key === m.zoom || a.phase === "exit") continue;
    if (q.a >= a.v.a0 && q.a < a.v.a1 && q.r >= a.v.r0 * g.R && q.r <= a.v.r1 * g.R) top = a.key;
  }
  return top;
}

/** `v` a step closer to `to`, or `to` once it is near. */
const toward = (v: number, to: number, k: number) => (Math.abs(to - v) < 0.01 ? to : v + (to - v) * k);

/** Moves the hovered part and the pulled one out, and the rest back; true while any is moving. */
function stepLift(m: DonutModel, s: DonutSpec, hover: string | null, f: Frame): boolean {
  const out = new Set([hover, s.pull].filter((path): path is string => !!path && m.nodes.has(path)));
  for (const path of out) m.lift.set(path, m.lift.get(path) ?? 0);
  const k = f.reduced ? 1 : 1 - Math.exp(-14 * f.dt);
  let busy = false;
  for (const [path, v] of m.lift) {
    const to = Number(out.has(path));
    const next = toward(v, to, k);
    busy = busy || next !== to;
    if (next === 0 && to === 0) m.lift.delete(path);
    else m.lift.set(path, next);
  }
  return busy;
}

interface Paint {
  m: DonutModel;
  s: DonutSpec;
  f: Frame;
  g: Geo;
  focus: Node | null;
  hover: string | null;
}

/** One arc as drawn: radii in frame units, `x` and `y` the offset of a lifted part in the chart's plane. */
interface Shape {
  key: string;
  node: Node | undefined;
  a0: number;
  a1: number;
  r0: number;
  r1: number;
  pad: number;
  x: number;
  y: number;
  alpha: number;
  strength: number;
  fill: string;
  wall: string;
}

function liftsOf(m: DonutModel): { path: string; x: number; y: number }[] {
  const out: { path: string; x: number; y: number }[] = [];
  for (const [path, v] of m.lift) {
    const a = m.arcs.get(path)?.v;
    if (!a || a.a1 - a.a0 > TAU - 0.01) continue;
    const mid = (a.a0 + a.a1) / 2;
    out.push({ path, x: Math.sin(mid) * LIFT * v, y: -Math.cos(mid) * LIFT * v });
  }
  return out;
}

function shapesOf(p: Paint): Shape[] {
  const { m, g } = p;
  const inset = (m.root?.height ?? 1) > 1 ? GAP / 2 : 0;
  const lifts = liftsOf(m);
  const out: Shape[] = [];
  for (const a of m.arcs.all()) {
    const r1 = a.v.r1 * g.R - inset;
    const r0 = a.v.r0 > 0 ? a.v.r0 * g.R + inset : 0;
    const turn = a.v.a1 - a.v.a0;
    if (turn < 1e-4 || r1 - r0 < 0.5) continue;
    const lit = !p.hover || related(p.hover, a.key);
    const strength = a.v.s * a.alpha * (lit ? 1 : 0.5);
    const fill = blend(THEME.card, m.colors.color(topOf(a.key)), strength);
    const moved = lifts.filter((l) => a.key === l.path || a.key.startsWith(l.path + SEP));
    out.push({
      key: a.key,
      node: m.nodes.get(a.key),
      a0: a.v.a0,
      a1: a.v.a1,
      r0,
      r1,
      pad: Math.min(GAP / r1, turn * 0.3),
      x: moved.reduce((sum, l) => sum + l.x, 0),
      y: moved.reduce((sum, l) => sum + l.y, 0),
      alpha: a.alpha,
      strength,
      fill,
      wall: blend(fill, "#000000", 0.26),
    });
  }
  return out;
}

/** Copies of the chart a tilted view stacks under its top face to draw the wall; fewer when there are many arcs. */
function layersOf(g: Geo, f: Frame, arcs: number): number {
  if (g.depth < 0.5) return 0;
  const step = Math.max(0.6, Math.min(2, f.px));
  return Math.max(3, Math.min(Math.ceil(g.depth / step), Math.floor(6000 / Math.max(1, arcs))));
}

function drawShadow(ctx: CanvasRenderingContext2D, p: Paint) {
  const { g, f, m } = p;
  const device = (typeof devicePixelRatio === "number" ? devicePixelRatio : 1) / f.px;
  ctx.save();
  ctx.shadowColor = `rgba(${THEME.shadowRgb}, ${Math.min(1, 0.3 * m.tilt.lo * Number(THEME.shadowK))})`;
  ctx.shadowBlur = 14 * device;
  ctx.shadowOffsetY = 5 * device;
  ctx.fillStyle = THEME.card;
  ctx.beginPath();
  ctx.ellipse(g.cx, g.cy + g.depth, g.R * 0.96, g.R * g.k * 0.96, 0, 0, TAU);
  ctx.fill();
  ctx.restore();
}

/**
 * Draws the arcs. A tilted view draws the chart again and again from the bottom of its wall up, in a
 * darker shade, and the top face last: each copy covers what is behind it, so the wall, the hole and
 * the sides of a lifted part come out right without sorting.
 */
function drawBody(ctx: CanvasRenderingContext2D, p: Paint, shapes: Shape[]) {
  const { g, f } = p;
  const path = arc<Shape>()
    .startAngle((d) => d.a0)
    .endAngle((d) => d.a1)
    .innerRadius((d) => d.r0)
    .outerRadius((d) => d.r1)
    .padAngle((d) => d.pad)
    .padRadius((d) => d.r1)
    .context(ctx);
  const layer = (dy: number, wall: boolean) => {
    ctx.save();
    ctx.translate(g.cx, g.cy + dy);
    ctx.scale(1, g.k);
    for (const sh of shapes) {
      ctx.fillStyle = wall ? sh.wall : sh.fill;
      ctx.beginPath();
      ctx.translate(sh.x, sh.y);
      path(sh);
      ctx.translate(-sh.x, -sh.y);
      ctx.fill();
    }
    ctx.restore();
  };
  const layers = layersOf(g, f, shapes.length);
  if (layers) drawShadow(ctx, p);
  for (let i = layers; i >= 1; i--) layer((g.depth * i) / layers, true);
  layer(0, false);
}

const figureOf = (p: Paint, n: Node) => figureText(p.s, p.m, n.value ?? 0, p.focus?.value || 1);

function underOf(p: Paint, over: Node | undefined): string {
  if (over) return `${over.data.name} · ${pct((over.value ?? 0) / (p.focus?.value || 1))}`;
  if (p.m.zoom && p.focus) return `${p.focus.data.name}  ↑`;
  return p.s.unit || "Total";
}

const centreFits = (g: Geo) => g.hole >= 22 && g.hole * g.k - g.depth / 2 >= 12;

/** The total in the hole, or the part `over` and its share. */
function drawCenter(ctx: CanvasRenderingContext2D, p: Paint, over: Node | undefined) {
  const { g, m, focus } = p;
  if (!focus || !centreFits(g)) return;
  const size = Math.max(10, Math.min(26, g.hole * 0.42, (g.hole * g.k - g.depth / 2) * 0.6));
  const y = g.cy + g.depth / 2;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = font(size, 650);
  ctx.fillStyle = THEME.ink;
  ctx.fillText(fit(ctx, compact((over ?? focus).value ?? 0, m.decimals), g.hole * 1.7), g.cx, y - size * 0.3);
  ctx.font = font(Math.max(9, size * 0.45), 500);
  ctx.fillStyle = THEME.muted;
  ctx.fillText(fit(ctx, underOf(p, over), g.hole * 1.6), g.cx, y + size * 0.55);
  ctx.textAlign = "left";
}

/** A point of the frame at radius `r` on the middle of the arc. */
function onArc(g: Geo, sh: Shape, r: number): { x: number; y: number } {
  const mid = (sh.a0 + sh.a1) / 2;
  return { x: g.cx + sh.x + r * Math.sin(mid), y: g.cy + (sh.y - r * Math.cos(mid)) * g.k };
}

const PROBES = [[-1, -1], [1, -1], [1, 1], [-1, 1], [0, -1], [0, 1], [-1, 0], [1, 0]] as const;

/** Whether a box `w` by `h` centred on the arc and turned by `turn` stays inside it: its corners and the middles of its sides are tested. */
function roomFor(g: Geo, sh: Shape, w: number, h: number, turn = 0): boolean {
  const c = onArc(g, sh, (sh.r0 + sh.r1) / 2);
  const whole = sh.a1 - sh.a0 > TAU - 0.01;
  const cos = Math.cos(turn);
  const sin = Math.sin(turn);
  return PROBES.every(([dx, dy]) => {
    const x = (dx * w) / 2;
    const y = (dy * h) / 2;
    const q = planeAt(g, { x: c.x - sh.x + x * cos - y * sin, y: c.y - sh.y * g.k + x * sin + y * cos });
    if (q.r < sh.r0 + 2 || q.r > sh.r1 - 2) return false;
    return whole || (q.a >= sh.a0 + sh.pad && q.a <= sh.a1 - sh.pad);
  });
}

/** Angle of a text that runs along the arc at its middle, the right way up. */
function alongOf(sh: Shape): number {
  const mid = (sh.a0 + sh.a1) / 2;
  return Math.cos(mid) < 0 ? mid + Math.PI : mid;
}

/**
 * What an arc says inside itself: its name and figure when both fit, the name alone when only it fits,
 * and in a flat view the name along the arc when it fits no other way.
 */
function insideLines(ctx: CanvasRenderingContext2D, p: Paint, sh: Shape, n: Node): { lines: string[]; turn: number } {
  const figure = figureOf(p, n);
  ctx.font = font(10, 500);
  const wide = ctx.measureText(figure).width;
  ctx.font = font(10.5, 600);
  const name = ctx.measureText(n.data.name).width;
  if (roomFor(p.g, sh, Math.max(name, wide) + 8, 28)) return { lines: [n.data.name, figure], turn: 0 };
  if (roomFor(p.g, sh, name + 8, 15)) return { lines: [n.data.name], turn: 0 };
  const along = alongOf(sh);
  if (p.g.k > 0.999 && roomFor(p.g, sh, name + 8, 15, along)) return { lines: [n.data.name], turn: along };
  return { lines: [], turn: 0 };
}

/** Names inside the arcs that have room for them; returns the paths it named. */
function drawInside(ctx: CanvasRenderingContext2D, p: Paint, shapes: Shape[]): Set<string> {
  const done = new Set<string>();
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const sh of shapes) {
    if (!sh.node || !within(p.m, sh.key) || sh.r1 - sh.r0 < 15) continue;
    const { lines, turn } = insideLines(ctx, p, sh, sh.node);
    if (!lines.length) continue;
    done.add(sh.key);
    const c = onArc(p.g, sh, (sh.r0 + sh.r1) / 2);
    ctx.save();
    ctx.translate(c.x, c.y);
    ctx.rotate(turn);
    ctx.globalAlpha = sh.alpha;
    ctx.fillStyle = sh.strength > 0.75 ? THEME.card : THEME.ink;
    ctx.fillText(lines[0], 0, -(lines.length - 1) * 6.5);
    if (lines.length > 1) {
      ctx.font = font(10, 500);
      ctx.globalAlpha = sh.alpha * 0.85;
      ctx.fillText(lines[1], 0, 6.5);
    }
    ctx.restore();
  }
  ctx.textAlign = "left";
  return done;
}

const noteOf = (m: DonutModel): string | null => {
  if (m.shown < m.leaves) return `${num(m.shown)} de ${num(m.leaves)} elementos; el resto en «${OTHERS}»`;
  return m.count > MAX_SERIES + 1 ? `${m.count - MAX_SERIES} partes en «${OTHERS}»` : null;
};

/** Labels beside the chart for the outer parts that carry no name inside. */
function calloutsOf(p: Paint, shapes: Shape[], inside: Set<string>): Callout[] {
  const { g } = p;
  const items = shapes
    .filter((sh) => sh.node && !sh.node.children && within(p.m, sh.key) && !inside.has(sh.key) && (sh.a1 - sh.a0) * sh.r1 >= 8)
    .map((sh): Callout => {
      const a = onArc(g, sh, sh.r1 + 1.5);
      const b = onArc(g, sh, sh.r1 + 9);
      return { key: sh.key, side: Math.sin((sh.a0 + sh.a1) / 2) >= 0 ? 1 : -1, ax: a.x, ay: a.y, bx: b.x, want: b.y, y: b.y, weight: sh.node?.value ?? 0 };
    });
  return placeCallouts(items, g.top + 7, g.bottom - 7 - (noteOf(p.m) ? 12 : 0), SIDE_LABELS);
}

/** The name and the figure of a label, read left to right on both sides: they start at `x` on the right and end at it on the left. */
function calloutText(ctx: CanvasRenderingContext2D, p: Paint, n: Node, x: number, y: number, right: boolean) {
  const { f } = p;
  const figure = figureOf(p, n);
  ctx.font = font(10.5, 500);
  const wide = ctx.measureText(figure).width + 5;
  const edge = right ? f.body.x + f.body.w - 8 - x : x - f.body.x - 8;
  ctx.font = font(10.5, 600);
  const name = fit(ctx, n.data.name, Math.max(0, edge - wide));
  const named = ctx.measureText(name).width + 5;
  ctx.textAlign = right ? "left" : "right";
  ctx.fillStyle = THEME.ink;
  ctx.fillText(name, right ? x : x - wide, y);
  ctx.font = font(10.5, 500);
  ctx.fillStyle = THEME.muted;
  ctx.fillText(figure, right ? x + named : x, y);
}

function drawCallouts(ctx: CanvasRenderingContext2D, p: Paint, list: Callout[]) {
  const { g, f } = p;
  ctx.textBaseline = "middle";
  ctx.lineWidth = Math.max(1, f.px) * 0.9;
  ctx.strokeStyle = THEME.lineStrong;
  for (const c of list) {
    const n = p.m.nodes.get(c.key);
    if (!n) continue;
    const lit = !p.hover || related(p.hover, c.key);
    ctx.globalAlpha = (p.m.arcs.get(c.key)?.alpha ?? 1) * (lit ? 1 : 0.35);
    const x = g.cx + c.side * (g.R + LIFT + 13);
    ctx.beginPath();
    ctx.moveTo(c.ax, c.ay);
    ctx.lineTo(c.bx, c.y);
    ctx.lineTo(x - c.side * 3, c.y);
    ctx.stroke();
    calloutText(ctx, p, n, x, c.y, c.side > 0);
  }
  ctx.globalAlpha = 1;
  ctx.textAlign = "left";
}

function drawLabels(ctx: CanvasRenderingContext2D, p: Paint, shapes: Shape[]) {
  if (p.g.level === "far" || p.s.labels === "none" || !p.focus) return;
  const inside = p.focus.height > 1 ? drawInside(ctx, p, shapes) : new Set<string>();
  if (p.g.around) drawCallouts(ctx, p, calloutsOf(p, shapes, inside));
}

/** The figure asked for in the last column of the list, and the other one before it when the list is wide. */
function listFigures(ctx: CanvasRenderingContext2D, p: Paint, rows: Node[], w: number) {
  const whole = p.focus?.value || 1;
  const texts = rows.map((n) => {
    const share = pct((n.value ?? 0) / whole);
    return p.s.figure === "value" ? [figureOf(p, n), share] : [share, withUnit(num(n.value ?? 0, p.m.decimals), p.s.unit)];
  });
  const widest = (col: number, weight: number) => {
    ctx.font = font(11, weight);
    return texts.reduce((max, t) => Math.max(max, ctx.measureText(t[col]).width), 0);
  };
  return { texts, firstW: widest(0, 600) + 10, secondW: w >= 220 ? widest(1, 500) + 12 : 0 };
}

function drawList(ctx: CanvasRenderingContext2D, p: Paint) {
  const { m, g } = p;
  if (!g.list) return;
  const { x, y, w, rows } = g.list;
  const { texts, firstW, secondW } = listFigures(ctx, p, rows, w);
  ctx.textBaseline = "middle";
  rows.forEach((n, i) => {
    const at = y + i * ROW + ROW / 2;
    ctx.globalAlpha = p.hover && !related(p.hover, n.data.path) ? 0.45 : 1;
    ctx.fillStyle = blend(THEME.card, m.colors.color(topOf(n.data.path)), m.strength.get(n.data.path) ?? 1);
    ctx.beginPath();
    ctx.roundRect(x, at - 4, 8, 8, 2);
    ctx.fill();
    ctx.font = font(11, 600);
    ctx.fillStyle = THEME.muted;
    ctx.textAlign = "right";
    ctx.fillText(texts[i][0], x + w, at);
    ctx.font = font(11, 500);
    if (secondW) ctx.fillText(texts[i][1], x + w - firstW, at);
    ctx.textAlign = "left";
    ctx.fillStyle = THEME.ink;
    ctx.fillText(fit(ctx, n.data.name, w - 14 - firstW - secondW), x + 14, at);
  });
  ctx.globalAlpha = 1;
}

/** What the hole says and the hover card. One ring says all there is of a part in its hole; more rings, or no hole, need the card. */
function drawHover(ctx: CanvasRenderingContext2D, p: Paint) {
  const { m, s, f, g } = p;
  const over = p.hover ? m.nodes.get(p.hover) : undefined;
  const card = !!over && ((m.root?.height ?? 1) > 1 || !centreFits(g));
  drawCenter(ctx, p, card ? undefined : over);
  if (!over || !card || !f.hover) return;
  tooltip(ctx, nodeTip(over, { total: m.total, unit: s.unit, decimals: m.decimals, color: m.colors.color(topOf(over.data.path)) }), f.hover, f.body);
}

function draw(ctx: CanvasRenderingContext2D, m: DonutModel, s: DonutSpec, f: Frame): boolean {
  let busy = m.arcs.step(f.t, f.reduced);
  if (blank(ctx, m.missing, m.arcs.size, f)) return false;
  busy = m.tilt.step(f) || busy;
  measureSide(ctx, m, s);
  const g = geometry(m, s, f);
  if (g.level === "far") farTitle(ctx, kind.title(s), f);
  const hover = g.level === "far" ? null : pathAt(m, g, f.hover);
  busy = stepLift(m, s, hover, f) || busy;
  const p: Paint = { m, s, f, g, focus: focusOf(m), hover };
  const shapes = shapesOf(p);
  drawBody(ctx, p, shapes);
  drawLabels(ctx, p, shapes);
  drawList(ctx, p);
  const note = g.level === "near" ? noteOf(m) : null;
  if (note) cornerNote(ctx, note, f);
  drawHover(ctx, p);
  return busy;
}

/** A click on a group makes it the whole circle; a click on the centre goes back one level. */
function click(m: DonutModel, s: DonutSpec, f: Frame, p: { x: number; y: number }): boolean {
  const focus = focusOf(m);
  if (!focus) return false;
  const g = geometry(m, s, f);
  const path = pathAt(m, g, p);
  let target: string | null = null;
  if (path === null) {
    if (m.zoom && planeAt(g, p).r <= g.hole) target = m.zoom.split(SEP).slice(0, -1).join(SEP);
  } else {
    const n = m.nodes.get(path);
    const group = n?.children ? n : n?.parent;
    if (group && group !== focus && group.depth > 0) target = group.data.path;
  }
  if (target === null || target === m.zoom) return false;
  m.zoom = target;
  retarget(m, s, f.t);
  return true;
}

const ZONES = ["Norte", "Centro", "Sur"];
const CAUSES = ["Tráfico", "Carga", "Documentos", "Clima"];

function sampleRows(step: number) {
  return ZONES.flatMap((zona, z) =>
    CAUSES.map((causa, c) => ({ zona, causa, atrasos: Math.round(Math.max(3, [44, 30, 18, 9][c] * [1.3, 1, 0.7][z] * (1 + 0.3 * Math.sin(step * 0.5 + z * 2 + c)) + 3 * noise(z * 7 + c + step))) })),
  );
}

export const kind: LiveKind<DonutSpec, DonutModel> = {
  id: "donut",
  label: "Dona",
  category: "Composición",
  description: "Qué parte del total es cada categoría, en uno a tres anillos; clic en un grupo para acercar",
  sample: (step = 0) => ({
    reading: sampleReading(sampleRows(step)),
    spec: { parent: "zona", category: "causa", key: null, value: "atrasos", label: "Atrasos por zona y causa", unit: "", decimals: null, shape: "donut", labels: "around", figure: "share", perspective: "flat", pull: null },
  }),
  icon: "M8 2a6 6 0 1 0 6 6h-3.2a2.8 2.8 0 1 1-2.8-2.8zM9.5 1.7v3.4a3 3 0 0 1 1.9 1.9h3.4a6.2 6.2 0 0 0-5.3-5.3z",
  roles: [
    { id: "category", label: "Categoría", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "parent", label: "Grupo (anillo interior)", type: "text", required: false },
    { id: "key", label: "Detalle (anillo exterior)", type: "text", required: false },
  ],
  options: [
    choice("shape", "Forma", [["donut", "Dona"], ["pie", "Torta"]]),
    choice("labels", "Etiquetas", [["around", "Alrededor"], ["list", "Lista"], ["none", "Ninguna"]]),
    choice("figure", "Cifra", [["share", "Porcentaje"], ["value", "Valor"]]),
    choice("perspective", "Perspectiva", [["flat", "Plana"], ["tilted", "Inclinada"]]),
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 420, h: 260 },
  title: (s) => s.label || s.value,
  update,
  carry: (m, prev, next) => (m.missing || COLUMNS.some((c) => prev[c] !== next[c]) ? null : m),
  draw,
  hit(m, s, f, p) {
    if (m.missing || !m.root || detail(f) === "far") return null;
    return pathAt(m, geometry(m, s, f), p);
  },
  click,
  summary(m, s) {
    const name = `Dona «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.root) return `${name}: sin datos.`;
    const total = m.total || 1;
    const top = [...(m.root.children ?? [])]
      .sort((a, b) => (b.value ?? 0) - (a.value ?? 0))
      .slice(0, 3)
      .map((n) => `${n.data.name} ${pct((n.value ?? 0) / total)}`);
    const whole = `total ${withUnit(num(m.total, m.decimals), s.unit)}`;
    if (m.root.height <= 1) return `${name}: ${m.count} categorías, ${whole}; ${top.join(", ")}.`;
    const leaves = m.root.leaves();
    const biggest = leaves.reduce((a, n) => ((n.value ?? 0) > (a.value ?? 0) ? n : a), leaves[0]);
    const zoom = m.zoom ? `; acercada a ${pathText(m.zoom)}` : "";
    return `${name}: ${whole} en ${m.count} grupos y ${m.leaves} elementos; mayores ${top.join(", ")}; parte mayor ${pathText(biggest.data.path)} ${pct((biggest.value ?? 0) / total)}${zoom}.`;
  },
};
