import { hierarchy, treemap, treemapSquarify, type HierarchyNode, type HierarchyRectangularNode } from "d3-hierarchy";
import { z } from "zod";
import { toNumber, type Reading, type Row } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, OTHERS, rulesSchema, STATE_LABEL, stateColor, stateOfText, stateOfValue, withAlpha, type State } from "./color";
import { cornerNote, farTitle, fit, font, message, noise, sampleReading, tooltip, type Tip, type TipLine } from "./draw";
import { compact, num, pct, withUnit } from "./format";
import { detail, Glide, Marks, type Detail } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  parent: z.string().min(1).nullable().default(null),
  category: z.string().min(1),
  key: z.string().min(1),
  value: z.string().min(1),
  state: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  rules: rulesSchema,
});

export type TreemapSpec = z.output<typeof spec>;

/** One tile: a group or a leaf, keyed by its path of names joined with "›". */
export interface Datum {
  name: string;
  path: string;
  value: number;
  state: State | null;
  children?: Datum[];
}

type Rect = { x0: number; y0: number; x1: number; y1: number };
type Box = { x: number; y: number; w: number; h: number };
type TileNode = HierarchyRectangularNode<Datum>;

export interface TreemapModel {
  root: HierarchyNode<Datum> | null;
  tiles: Marks<Rect>;
  /** Paths in the order they first appeared, so tiles keep their place between readings. */
  order: Map<string, number>;
  colors: KeyColors;
  /** Path of the group shown full size; "" for everything. */
  zoom: string;
  vx: Glide;
  vy: Glide;
  /** Reading version and frame the tiles were laid out for. */
  version: number;
  laidOut: string;
  changedAt: number;
  leaves: number;
  shown: number;
  total: number;
  states: boolean;
  decimals: number;
  missing: string | null;
}

export const LEAF_CAP = 600;
const SEP = "›";
const CRUMB_H = 20;

function empty(missing: string | null): TreemapModel {
  const grow = (r: Rect): Rect => {
    const cx = (r.x0 + r.x1) / 2;
    const cy = (r.y0 + r.y1) / 2;
    return { x0: cx, x1: cx, y0: cy, y1: cy };
  };
  return {
    root: null,
    tiles: new Marks<Rect>({ enter: grow, exit: grow }),
    order: new Map(),
    colors: new KeyColors(),
    zoom: "",
    vx: new Glide(0, 1),
    vy: new Glide(0, 1),
    version: 0,
    laidOut: "",
    changedAt: -Infinity,
    leaves: 0,
    shown: 0,
    total: 0,
    states: false,
    decimals: 0,
    missing,
  };
}

interface Leaf {
  levels: string[];
  value: number;
  state: State | null;
}

function stateOfRow(row: Row, v: number, s: TreemapSpec): State | null {
  return (s.state ? stateOfText(row[s.state]) : null) ?? stateOfValue(v, s.rules);
}

/** Leaves by path, with values of repeated paths added up; non-positive values are left out. */
function leavesOf(rows: readonly Row[], s: TreemapSpec): Map<string, Leaf> {
  const out = new Map<string, Leaf>();
  for (const row of rows) {
    const v = toNumber(row[s.value]);
    if (v === null || v <= 0) continue;
    const levels = [s.parent ? keyText(row[s.parent]) : null, keyText(row[s.category]), keyText(row[s.key])].filter((x): x is string => x !== null);
    const path = levels.join(SEP);
    const old = out.get(path);
    const state = stateOfRow(row, v, s);
    if (old) {
      old.value += v;
      old.state = old.state ?? state;
    } else out.set(path, { levels, value: v, state });
  }
  return out;
}

/** Keeps the largest leaves up to the cap; the rest of each group becomes one "Otros" leaf. */
function capLeaves(leaves: Map<string, Leaf>): Leaf[] {
  const all = [...leaves.values()];
  if (all.length <= LEAF_CAP) return all;
  const groups = new Set(all.map((l) => l.levels.slice(0, -1).join(SEP)));
  const keep = Math.max(1, LEAF_CAP - groups.size);
  const sorted = [...all].sort((a, b) => b.value - a.value);
  const kept = sorted.slice(0, keep);
  const others = new Map<string, Leaf>();
  for (const l of sorted.slice(keep)) {
    const group = l.levels.slice(0, -1);
    const path = [...group, OTHERS].join(SEP);
    const o = others.get(path) ?? { levels: [...group, OTHERS], value: 0, state: null };
    o.value += l.value;
    others.set(path, o);
  }
  return [...kept, ...others.values()];
}

function orderOf(m: TreemapModel, path: string): number {
  let i = m.order.get(path);
  if (i === undefined) {
    i = m.order.size;
    m.order.set(path, i);
  }
  return i;
}

function treeOf(m: TreemapModel, leaves: Leaf[]): Datum {
  const root: Datum = { name: "Todo", path: "", value: 0, state: null, children: [] };
  const groups = new Map<string, Datum>([["", root]]);
  for (const l of leaves) {
    let parent = root;
    l.levels.forEach((name, depth) => {
      const path = l.levels.slice(0, depth + 1).join(SEP);
      orderOf(m, path);
      if (depth === l.levels.length - 1) {
        parent.children!.push({ name, path, value: l.value, state: l.state });
        return;
      }
      let g = groups.get(path);
      if (!g) {
        g = { name, path, value: 0, state: null, children: [] };
        groups.set(path, g);
        parent.children!.push(g);
      }
      parent = g;
    });
  }
  return root;
}

function update(prev: TreemapModel | null, r: Reading, s: TreemapSpec, t: number): TreemapModel {
  const missing = missingColumn(r, [s.parent, s.category, s.key, s.value, s.state]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const leaves = leavesOf(r.rows, s);
  const capped = capLeaves(leaves);
  const root = hierarchy(treeOf(m, capped))
    .sum((d) => (d.children ? 0 : d.value))
    .sort((a, b) => (m.order.get(a.data.path) ?? 0) - (m.order.get(b.data.path) ?? 0));
  m.root = capped.length ? root : null;
  m.leaves = leaves.size;
  m.shown = capped.length;
  m.total = root.value ?? 0;
  m.states = capped.some((l) => l.state !== null);
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  m.version++;
  m.changedAt = t;
  return m;
}

function headerOf(depth: number, d: Detail, leafDepth: number): number {
  if (depth === 0 || depth >= leafDepth) return 0;
  if (d === "far") return 2;
  if (depth === 1) return d === "near" ? 17 : 15;
  return d === "near" ? 15 : 3;
}

function farTop(f: Frame): number {
  const pad = Math.max(10, f.h * 0.06);
  return pad + Math.min(40, Math.max(10, f.h * 0.09)) * 1.45;
}

function boxOf(f: Frame, d: Detail): Box {
  if (d === "far") {
    const pad = Math.max(10, f.h * 0.06);
    const top = farTop(f);
    return { x: pad, y: top, w: Math.max(10, f.w - pad * 2), h: Math.max(10, f.h - top - pad) };
  }
  const top = f.body.y + 6 + CRUMB_H;
  return { x: f.body.x + 10, y: top, w: Math.max(10, f.body.w - 20), h: Math.max(10, f.body.y + f.body.h - top - 10) };
}

function findNode(root: HierarchyNode<Datum>, path: string): HierarchyNode<Datum> | undefined {
  return path ? root.descendants().find((n) => n.data.path === path) : root;
}

/** Lays the tiles out for this box when the reading or the box changed, and points the view at the zoomed group. */
function layout(m: TreemapModel, box: Box, d: Detail) {
  if (!m.root) return;
  const key = `${m.version}:${Math.round(box.w)}:${Math.round(box.h)}:${d}`;
  if (key === m.laidOut) return;
  const sameData = m.laidOut.startsWith(`${m.version}:`);
  const first = m.laidOut === "";
  m.laidOut = key;
  const leafDepth = m.root.height;
  treemap<Datum>()
    .tile(treemapSquarify.ratio(1.2))
    .size([box.w, box.h])
    .paddingInner(2)
    .paddingOuter(2)
    .paddingTop((n) => Math.max(2, headerOf(n.depth, d, leafDepth)))
    .round(false)(m.root);
  const nodes = (m.root as TileNode).descendants().filter((n) => n.depth > 0);
  m.tiles.set(nodes.map((n) => [n.data.path, { x0: n.x0, y0: n.y0, x1: n.x1, y1: n.y1 }] as const), sameData ? -Infinity : m.changedAt);
  if (!findNode(m.root, m.zoom)) m.zoom = "";
  aim(m, first || sameData);
}

function aim(m: TreemapModel, snap: boolean) {
  const n = m.root && (findNode(m.root, m.zoom) as TileNode | undefined);
  if (!n) return;
  m.vx.to(n.x0, n.x1, snap);
  m.vy.to(n.y0, n.y1, snap);
}

interface View {
  box: Box;
  sx: (x: number) => number;
  sy: (y: number) => number;
  ix: (x: number) => number;
  iy: (y: number) => number;
  /** Screen units per layout unit vertically. */
  ky: number;
}

function viewOf(m: TreemapModel, box: Box): View {
  const kx = box.w / (m.vx.hi - m.vx.lo || 1);
  const ky = box.h / (m.vy.hi - m.vy.lo || 1);
  return {
    box,
    sx: (x) => box.x + (x - m.vx.lo) * kx,
    sy: (y) => box.y + (y - m.vy.lo) * ky,
    ix: (x) => m.vx.lo + (x - box.x) / kx,
    iy: (y) => m.vy.lo + (y - box.y) / ky,
    ky,
  };
}

const depthOf = (path: string) => path.split(SEP).length;
const topOf = (path: string) => path.split(SEP)[0];

interface Paint {
  m: TreemapModel;
  s: TreemapSpec;
  f: Frame;
  d: Detail;
  v: View;
  hover: string | null;
  leafDepth: number;
  info: Map<string, HierarchyNode<Datum>>;
}

const lit = (p: Paint, path: string) => !p.hover || p.hover === path || p.hover.startsWith(path + SEP);

function leafColor(p: Paint, n: HierarchyNode<Datum>): { color: string; alpha: number } {
  if (n.data.state) return { color: stateColor(n.data.state), alpha: 0.85 };
  if (p.m.states) return { color: THEME.faint, alpha: 0.28 };
  const siblings = n.parent?.children ?? [n];
  let max = 0;
  for (const c of siblings) max = Math.max(max, c.value ?? 0);
  const share = max > 0 ? (n.value ?? 0) / max : 1;
  return { color: p.m.colors.color(topOf(n.data.path)), alpha: 0.28 + 0.57 * share };
}

function drawGroup(ctx: CanvasRenderingContext2D, p: Paint, n: HierarchyNode<Datum>, r: { x: number; y: number; w: number; h: number }) {
  const depth = n.depth;
  const color = p.m.colors.color(topOf(n.data.path));
  ctx.fillStyle = depth === 1 ? withAlpha(color, 0.08) : `rgba(${THEME.strokeRgb},0.035)`;
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, depth === 1 ? 5 : 4);
  ctx.fill();
  const showName = p.d === "near" || (p.d === "mid" && depth === 1);
  const header = headerOf(depth, p.d, p.leafDepth) * p.v.ky;
  if (!showName || r.w < 36 || header < 10) return;
  const size = depth === 1 ? 11 : 10;
  ctx.font = font(size, depth === 1 ? 650 : 600);
  ctx.fillStyle = depth === 1 ? color : THEME.muted;
  ctx.textBaseline = "middle";
  const text = p.d === "near" ? `${n.data.name} · ${compact(n.value ?? 0, p.m.decimals)}` : n.data.name;
  ctx.fillText(fit(ctx, text, r.w - 10), r.x + 5, r.y + Math.min(header, 17) / 2 + 1);
}

function drawLeaf(ctx: CanvasRenderingContext2D, p: Paint, n: HierarchyNode<Datum>, r: { x: number; y: number; w: number; h: number }) {
  const { color, alpha } = leafColor(p, n);
  ctx.fillStyle = withAlpha(color, alpha);
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.w, r.h, Math.min(3, r.w / 3, r.h / 3));
  ctx.fill();
  if (p.hover === n.data.path) {
    ctx.strokeStyle = THEME.ink;
    ctx.lineWidth = 1.5 * Math.max(1, p.f.px);
    ctx.stroke();
  }
  if (p.d !== "near" || r.w < 38 || r.h < 18) return;
  ctx.fillStyle = alpha > 0.55 ? THEME.card : THEME.ink;
  ctx.textBaseline = "top";
  ctx.font = font(10.5, 600);
  ctx.fillText(fit(ctx, n.data.name, r.w - 8), r.x + 5, r.y + 4);
  if (r.h < 32) return;
  ctx.font = font(10, 500);
  ctx.globalAlpha *= 0.8;
  ctx.fillText(fit(ctx, withUnit(num(n.value ?? 0, p.m.decimals), p.s.unit), r.w - 8), r.x + 5, r.y + 17);
}

function drawTiles(ctx: CanvasRenderingContext2D, p: Paint) {
  const { box } = p.v;
  for (const t of p.m.tiles.all()) {
    const n = p.info.get(t.key);
    const x = p.v.sx(t.v.x0);
    const y = p.v.sy(t.v.y0);
    const w = p.v.sx(t.v.x1) - x;
    const h = p.v.sy(t.v.y1) - y;
    if (w < 0.5 || h < 0.5 || x > box.x + box.w || y > box.y + box.h || x + w < box.x || y + h < box.y) continue;
    ctx.save();
    ctx.globalAlpha *= t.alpha * (lit(p, t.key) ? 1 : 0.55);
    if (!n) {
      ctx.fillStyle = `rgba(${THEME.strokeRgb},0.06)`;
      ctx.fillRect(x, y, w, h);
    } else if (n.children) drawGroup(ctx, p, n, { x, y, w, h });
    else drawLeaf(ctx, p, n, { x, y, w, h });
    ctx.restore();
  }
}

function drawCrumb(ctx: CanvasRenderingContext2D, m: TreemapModel, box: Box) {
  const parts = ["Todo", ...(m.zoom ? m.zoom.split(SEP) : [])];
  ctx.font = font(10.5, 550);
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";
  ctx.fillStyle = m.zoom ? THEME.ink : THEME.faint;
  const text = fit(ctx, parts.join(" › ") + (m.zoom ? "  ↑" : ""), box.w * 0.7);
  ctx.fillText(text, box.x + box.w, box.y - CRUMB_H / 2 - 1);
  ctx.textAlign = "left";
  ctx.font = font(10.5, 500);
  ctx.fillStyle = THEME.faint;
  ctx.fillText(fit(ctx, `Total ${compact(m.total, m.decimals)}`, box.w * 0.3 - 8), box.x, box.y - CRUMB_H / 2 - 1);
}

function infoOf(m: TreemapModel): Map<string, HierarchyNode<Datum>> {
  return new Map((m.root?.descendants() ?? []).map((n) => [n.data.path, n]));
}

/** Path of the leaf under `p`, else of the deepest group under it. */
function pathAt(m: TreemapModel, v: View, p: { x: number; y: number }): string | null {
  const { box } = v;
  if (!m.root || p.x < box.x || p.x > box.x + box.w || p.y < box.y || p.y > box.y + box.h) return null;
  const x = v.ix(p.x);
  const y = v.iy(p.y);
  let best: TileNode | null = null;
  for (const n of (m.root as TileNode).descendants()) {
    if (n.depth === 0 || n.x0 === undefined) continue;
    if (x >= n.x0 && x <= n.x1 && y >= n.y0 && y <= n.y1 && (!best || n.depth > best.depth)) best = n;
  }
  return best?.data.path ?? null;
}

function tipOf(m: TreemapModel, s: TreemapSpec, n: HierarchyNode<Datum>): Tip {
  const value = n.value ?? 0;
  const lines: TipLine[] = [{ label: "Valor", value: withUnit(num(value, m.decimals), s.unit), color: n.data.state ? stateColor(n.data.state) : m.colors.color(topOf(n.data.path)) }];
  if (n.parent && n.parent.depth > 0) lines.push({ label: `De ${n.parent.data.name}`, value: pct(value / (n.parent.value || 1)) });
  lines.push({ label: "Del total", value: pct(value / (m.total || 1)) });
  if (n.data.state) lines.push({ label: "Estado", value: STATE_LABEL[n.data.state] });
  if (n.children) lines.push({ label: "Elementos", value: num(n.leaves().length) });
  return { title: n.data.path.split(SEP).join(" › "), lines, foot: n.children && !n.data.path.endsWith(OTHERS) ? "Clic para acercar" : undefined };
}

function drawTip(ctx: CanvasRenderingContext2D, p: Paint) {
  const n = p.hover ? p.info.get(p.hover) : undefined;
  const t = p.hover ? p.m.tiles.get(p.hover) : undefined;
  if (!n || !t) return;
  const at = { x: p.v.sx((t.v.x0 + t.v.x1) / 2), y: p.v.sy((t.v.y0 + t.v.y1) / 2) };
  tooltip(ctx, tipOf(p.m, p.s, n), at, p.f.body);
}

function draw(ctx: CanvasRenderingContext2D, m: TreemapModel, s: TreemapSpec, f: Frame): boolean {
  if (m.missing) {
    message(ctx, `Falta la columna «${m.missing}»`, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const d = detail(f);
  if (d === "far") farTitle(ctx, kind.title(s), f);
  if (!m.root && !m.tiles.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const box = boxOf(f, d);
  layout(m, box, d);
  let busy = m.tiles.step(f.t, f.reduced);
  busy = m.vx.step(f) || busy;
  busy = m.vy.step(f) || busy;
  const v = viewOf(m, box);
  const hover = d === "far" || !f.hover ? null : pathAt(m, v, f.hover);
  const p: Paint = { m, s, f, d, v, hover, leafDepth: m.root?.height ?? 2, info: infoOf(m) };
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.x, box.y, box.w, box.h);
  ctx.clip();
  drawTiles(ctx, p);
  ctx.restore();
  if (d !== "far") drawCrumb(ctx, m, box);
  if (d === "near" && m.shown < m.leaves) cornerNote(ctx, `${num(m.shown)} de ${num(m.leaves)} elementos; el resto en «${OTHERS}»`, f);
  drawTip(ctx, p);
  return busy;
}

function click(m: TreemapModel, _s: TreemapSpec, f: Frame, p: { x: number; y: number }): boolean {
  if (!m.root) return false;
  const box = boxOf(f, detail(f));
  const out = () => {
    if (!m.zoom) return false;
    m.zoom = m.zoom.split(SEP).slice(0, -1).join(SEP);
    aim(m, f.reduced);
    return true;
  };
  if (p.y < box.y && p.y >= box.y - CRUMB_H - 6 && p.x >= box.x && p.x <= box.x + box.w) return out();
  const path = pathAt(m, viewOf(m, box), p);
  if (!path) return false;
  const depth = m.zoom ? depthOf(m.zoom) : 0;
  const target = path.split(SEP).slice(0, depth + 1).join(SEP);
  const n = findNode(m.root, target);
  if (!n || target === m.zoom || !n.children || depthOf(target) <= depth) return out();
  m.zoom = target;
  aim(m, f.reduced);
  return true;
}

const DEPOTS = ["Bodega Norte", "Bodega Central", "Bodega Sur"];
const GOODS: Record<string, string[]> = {
  Lácteos: ["Leche", "Yogur", "Queso"],
  Bebidas: ["Agua", "Jugo", "Té frío", "Café frío"],
  Congelados: ["Helado", "Verduras"],
  Panadería: ["Pan", "Galletas", "Queque"],
};

function sampleRowsAt(step: number) {
  const rows: Record<string, unknown>[] = [];
  DEPOTS.forEach((bodega, b) => {
    Object.entries(GOODS).forEach(([categoria, items], c) => {
      items.forEach((producto, p) => {
        const k = b * 17 + c * 5 + p;
        rows.push({ bodega, categoria, producto, unidades: Math.round(260 + 200 * Math.sin(step * 0.5 + k * 1.3) + 40 * noise(k + step)) });
      });
    });
  });
  return rows;
}

export const kind: LiveKind<TreemapSpec, TreemapModel> = {
  id: "treemap",
  label: "Jerarquía",
  category: "Composición",
  description: "Partes de un todo en rectángulos que crecen y se reacomodan; clic en un grupo para acercar",
  sample: (step = 0) => ({
    reading: sampleReading(sampleRowsAt(step)),
    spec: { parent: "bodega", category: "categoria", key: "producto", value: "unidades", state: null, label: "Inventario por bodega", unit: "u", decimals: null, rules: [] },
  }),
  icon: "M2 2.5h12v11H2zM8.5 2.5v11M2 8h6.5M8.5 9.5H14M11 9.5v4",
  roles: [
    { id: "parent", label: "Nivel superior", type: "text", required: false, auto: true },
    { id: "category", label: "Grupo", type: "text", required: true },
    { id: "key", label: "Elemento", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
    { id: "state", label: "Estado", type: "text", required: false, auto: true },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 480, h: 360 },
  title: (s) => s.label || s.value,
  update,
  draw,
  hit(m, _s, f, p) {
    const d = detail(f);
    if (d === "far" || !m.root) return null;
    return pathAt(m, viewOf(m, boxOf(f, d)), p);
  },
  click,
  summary(m, s) {
    const name = `Jerarquía «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.root) return `${name}: sin datos.`;
    const total = m.total || 1;
    const groups = (m.root.children ?? []).slice().sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
    const top = groups.slice(0, 3).map((g) => `${g.data.name} ${withUnit(num(g.value ?? 0, m.decimals), s.unit)} (${pct((g.value ?? 0) / total)})`);
    const leaves = m.root.leaves().sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
    const biggest = leaves[0] ? `; elemento mayor ${leaves[0].data.path.split(SEP).join(" › ")} ${num(leaves[0].value ?? 0, m.decimals)}` : "";
    const states = (["critico", "aviso"] as const).map((st) => [st, leaves.filter((l) => l.data.state === st).length] as const).filter(([, c]) => c > 0);
    const counts = states.map(([st, c]) => `${c} en ${STATE_LABEL[st].toLowerCase()}`).join(", ");
    const stateText = states.length ? `; ${counts}` : "";
    const zoom = m.zoom ? `; acercada a ${m.zoom.split(SEP).join(" › ")}` : "";
    return `${name}: total ${withUnit(num(m.total, m.decimals), s.unit)} en ${groups.length} grupos y ${m.leaves} elementos; mayores ${top.join(", ")}${biggest}${stateText}${zoom}.`;
  },
};
