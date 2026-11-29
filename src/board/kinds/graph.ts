import { forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type Simulation, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
import { z } from "zod";
import { cellText, toNumber, type Reading, type Row } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, withAlpha } from "./color";
import { cornerNote, farTitle, fit, font, haloText, message, noise, sampleReading, tooltip, type Tip, type TipLine } from "./draw";
import { compact, num, withUnit } from "./format";
import { detail, Glide, progress } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  source: z.string().min(1),
  target: z.string().min(1),
  value: z.string().min(1).nullable().default(null),
  category: z.string().min(1).nullable().default(null),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  labels: z.enum(["auto", "none"]).default("auto"),
});

export type GraphSpec = z.output<typeof spec>;

export interface GNode extends SimulationNodeDatum {
  id: string;
  /** Sum of the values of its links (the count of links without a value column). */
  weight: number;
  links: number;
  group: string | null;
  /** Radius in model units. */
  r: number;
  born: number;
  gone: number;
}

export interface GLink extends SimulationLinkDatum<GNode> {
  key: string;
  source: GNode;
  target: GNode;
  value: number;
  born: number;
  gone: number;
}

export interface GraphModel {
  sim: Simulation<GNode, GLink>;
  nodes: Map<string, GNode>;
  links: Map<string, GLink>;
  leavingNodes: GNode[];
  leavingLinks: GLink[];
  gx: Glide;
  gy: Glide;
  fitted: boolean;
  /** Width over height of the box the forces were last shaped for. */
  aspect: number;
  colors: KeyColors;
  selected: string | null;
  maxLink: number;
  total: number;
  decimals: number;
  /** Links and nodes of the reading before the caps. */
  rawLinks: number;
  rawNodes: number;
  missing: string | null;
}

export const MAX_NODES = 400;
export const MAX_LINKS = 1500;
const ENTER_S = 0.6;
const EXIT_S = 0.6;
const REHEAT = 0.3;
const R_MIN = 3;
const R_MAX = 16;
const LINK_DISTANCE = 34;

function newSim(): Simulation<GNode, GLink> {
  return forceSimulation<GNode, GLink>([])
    .force("link", forceLink<GNode, GLink>([]).distance((l) => LINK_DISTANCE + l.source.r + l.target.r).strength(0.5))
    .force("charge", forceManyBody<GNode>().strength(-60).distanceMax(400))
    .force("collide", forceCollide<GNode>((d) => d.r + 3).iterations(2))
    .force("x", forceX<GNode>(0).strength(0.05))
    .force("y", forceY<GNode>(0).strength(0.05))
    .alphaDecay(0.03)
    .stop();
}

function empty(missing: string | null): GraphModel {
  return {
    sim: newSim(),
    nodes: new Map(),
    links: new Map(),
    leavingNodes: [],
    leavingLinks: [],
    gx: new Glide(-1, 1),
    gy: new Glide(-1, 1),
    fitted: false,
    aspect: 1,
    colors: new KeyColors(),
    selected: null,
    maxLink: 1,
    total: 0,
    decimals: 0,
    rawLinks: 0,
    rawNodes: 0,
    missing,
  };
}

interface Edge {
  key: string;
  source: string;
  target: string;
  value: number;
}

/** Links summed by source and target; self-links are left out. */
function aggregate(rows: readonly Row[], s: GraphSpec): { edges: Edge[]; groups: Map<string, string> } {
  const edges = new Map<string, Edge>();
  const groups = new Map<string, string>();
  for (const row of rows) {
    const source = keyText(row[s.source]);
    const target = keyText(row[s.target]);
    if (source === target) continue;
    const key = `${source}\u0000${target}`;
    const v = s.value ? (toNumber(row[s.value]) ?? 0) : 1;
    const e = edges.get(key);
    if (e) e.value += v;
    else edges.set(key, { key, source, target, value: v });
    const g = s.category ? cellText(row[s.category]).trim() : "";
    if (g && !groups.has(source)) groups.set(source, g);
  }
  return { edges: [...edges.values()], groups };
}

/** The heaviest links, then the heaviest nodes of those links, within the caps. */
function capped(edges: Edge[]): { edges: Edge[]; nodes: Map<string, { weight: number; links: number }>; rawNodes: number } {
  const all = new Set(edges.flatMap((e) => [e.source, e.target]));
  let kept = [...edges].sort((a, b) => Math.abs(b.value) - Math.abs(a.value)).slice(0, MAX_LINKS);
  let nodes = degrees(kept);
  if (nodes.size > MAX_NODES) {
    const top = new Set([...nodes].sort((a, b) => b[1].weight - a[1].weight).slice(0, MAX_NODES).map(([id]) => id));
    kept = kept.filter((e) => top.has(e.source) && top.has(e.target));
    nodes = degrees(kept);
  }
  return { edges: kept, nodes, rawNodes: all.size };
}

function degrees(edges: readonly Edge[]): Map<string, { weight: number; links: number }> {
  const out = new Map<string, { weight: number; links: number }>();
  for (const e of edges) {
    for (const id of [e.source, e.target]) {
      const d = out.get(id) ?? { weight: 0, links: 0 };
      d.weight += Math.abs(e.value);
      d.links++;
      out.set(id, d);
    }
  }
  return out;
}

/** A node's own group, else the group most of its neighbours have, else none. */
function groupOf(id: string, groups: Map<string, string>, edges: readonly Edge[]): string | null {
  const own = groups.get(id);
  if (own) return own;
  const votes = new Map<string, number>();
  for (const e of edges) {
    let other: string | null = null;
    if (e.source === id) other = e.target;
    else if (e.target === id) other = e.source;
    const g = other ? groups.get(other) : undefined;
    if (g) votes.set(g, (votes.get(g) ?? 0) + 1);
  }
  let best: string | null = null;
  let most = 0;
  for (const [g, n] of votes) {
    if (n > most) {
      best = g;
      most = n;
    }
  }
  return best;
}

/** Where a new node starts: beside its first neighbour already placed, else near the centre. */
function placeNew(n: GNode, edges: readonly Edge[], known: (id: string) => GNode | undefined, i: number) {
  const placed = (id: string) => known(id)?.x !== undefined;
  const link = edges.find((e) => (e.source === n.id && placed(e.target)) || (e.target === n.id && placed(e.source)));
  let other: GNode | undefined;
  if (link) other = known(link.source === n.id ? link.target : link.source);
  const angle = (noise(i + n.id.length) + 1) * Math.PI;
  const d = other ? other.r + LINK_DISTANCE * 0.6 : 20 * Math.sqrt(i + 1);
  n.x = (other?.x ?? 0) + Math.cos(angle) * d;
  n.y = (other?.y ?? 0) + Math.sin(angle) * d;
}

function radiusOf(weight: number, maxWeight: number): number {
  return R_MIN + (R_MAX - R_MIN) * Math.sqrt(maxWeight > 0 ? weight / maxWeight : 0);
}

function syncNodes(m: GraphModel, c: ReturnType<typeof capped>, edges: readonly Edge[], groups: Map<string, string>, t: number) {
  const maxWeight = Math.max(0, ...[...c.nodes.values()].map((d) => d.weight));
  const next = new Map<string, GNode>();
  let i = 0;
  for (const [id, d] of c.nodes) {
    const old = m.nodes.get(id);
    const n: GNode = old ?? { id, weight: 0, links: 0, group: null, r: 0, born: t, gone: Infinity };
    n.weight = d.weight;
    n.links = d.links;
    n.group = groupOf(id, groups, edges);
    n.r = radiusOf(d.weight, maxWeight);
    next.set(id, n);
    if (!old) placeNew(n, edges, (k) => next.get(k) ?? m.nodes.get(k), i);
    i++;
  }
  for (const [id, n] of m.nodes) {
    if (next.has(id) || !Number.isFinite(t)) continue;
    n.gone = t;
    n.fx = n.x;
    n.fy = n.y;
    m.leavingNodes.push(n);
  }
  m.nodes = next;
}

function syncLinks(m: GraphModel, edges: readonly Edge[], t: number) {
  const next = new Map<string, GLink>();
  for (const e of edges) {
    const old = m.links.get(e.key);
    const source = m.nodes.get(e.source)!;
    const target = m.nodes.get(e.target)!;
    next.set(e.key, old ? Object.assign(old, { source, target, value: e.value }) : { key: e.key, source, target, value: e.value, born: t, gone: Infinity });
  }
  for (const [key, l] of m.links) {
    if (next.has(key) || !Number.isFinite(t)) continue;
    l.gone = t;
    m.leavingLinks.push(l);
  }
  m.links = next;
  m.maxLink = Math.max(1e-9, ...edges.map((e) => Math.abs(e.value)));
}

/** Ticks run at once on the first reading: fewer for big graphs, so the first frame stays short. */
const warmTicks = (n: number) => Math.min(80, Math.max(15, Math.round(12_000 / Math.max(1, n))));

function update(prev: GraphModel | null, r: Reading, s: GraphSpec, t: number): GraphModel {
  const missing = missingColumn(r, [s.source, s.target, s.value, s.category]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const { edges: raw, groups } = aggregate(r.rows, s);
  const c = capped(raw);
  syncNodes(m, c, c.edges, groups, t);
  syncLinks(m, c.edges, t);
  m.sim.nodes([...m.nodes.values()]);
  m.sim.force<ReturnType<typeof forceLink<GNode, GLink>>>("link")!.links([...m.links.values()]);
  const first = !prev || !!prev.missing;
  if (Number.isFinite(t)) {
    m.sim.alpha(first ? 1 : Math.max(m.sim.alpha(), REHEAT));
    if (first) m.sim.tick(warmTicks(m.nodes.size));
  } else {
    m.sim.alpha(1);
    m.sim.tick(300);
    m.sim.alpha(0);
  }
  if (m.selected && !m.nodes.has(m.selected)) m.selected = null;
  m.total = c.edges.reduce((a, e) => a + e.value, 0);
  m.decimals = s.decimals ?? (s.value ? decimalsIn(r.rows, s.value) : 0);
  m.rawLinks = raw.length;
  m.rawNodes = c.rawNodes;
  return m;
}

interface View {
  k: number;
  ox: number;
  oy: number;
  box: { x: number; y: number; w: number; h: number };
}

const PAD = 14;

function boxOf(f: Frame, top: number) {
  const pad = f.lod === "far" ? Math.max(10, f.h * 0.06) : PAD;
  return { x: f.body.x + pad, y: top, w: Math.max(10, f.body.w - pad * 2), h: Math.max(10, f.body.y + f.body.h - top - pad) };
}

function viewOf(m: GraphModel, box: View["box"]): View {
  const sw = Math.max(1e-6, m.gx.hi - m.gx.lo);
  const sh = Math.max(1e-6, m.gy.hi - m.gy.lo);
  const k = Math.min(box.w / sw, box.h / sh, 3);
  return { k, ox: box.x + box.w / 2 - ((m.gx.lo + m.gx.hi) / 2) * k, oy: box.y + box.h / 2 - ((m.gy.lo + m.gy.hi) / 2) * k, box };
}

const topOf = (f: Frame) => f.body.y + (f.lod === "far" ? 0 : 8);

/** Points the forces at the box shape and moves the fit toward the nodes' extent. */
function stepFit(m: GraphModel, f: Frame, box: View["box"]): boolean {
  const aspect = box.w / box.h;
  if (Math.abs(aspect / m.aspect - 1) > 0.1) {
    m.aspect = aspect;
    m.sim.force<ReturnType<typeof forceY<GNode>>>("y")!.strength(0.05 * Math.min(3, Math.max(1, aspect)));
    m.sim.force<ReturnType<typeof forceX<GNode>>>("x")!.strength(0.05 * Math.min(3, Math.max(1, 1 / aspect)));
    if (m.nodes.size) m.sim.alpha(Math.max(m.sim.alpha(), 0.15));
  }
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const n of m.nodes.values()) {
    x0 = Math.min(x0, n.x! - n.r);
    x1 = Math.max(x1, n.x! + n.r);
    y0 = Math.min(y0, n.y! - n.r);
    y1 = Math.max(y1, n.y! + n.r);
  }
  if (!Number.isFinite(x0)) return false;
  const margin = 4;
  m.gx.to(x0 - margin, x1 + margin, !m.fitted);
  m.gy.to(y0 - margin, y1 + margin, !m.fitted);
  m.fitted = true;
  const a = m.gx.step(f, 4);
  return m.gy.step(f, 4) || a;
}

function stepSim(m: GraphModel, f: Frame): boolean {
  if (m.sim.alpha() <= m.sim.alphaMin()) return false;
  if (f.reduced) {
    while (m.sim.alpha() > m.sim.alphaMin()) m.sim.tick();
    return false;
  }
  m.sim.tick(Math.max(1, Math.min(3, Math.round(f.dt * 60))));
  return m.sim.alpha() > m.sim.alphaMin();
}

/** Drops leaving marks whose exit is over; returns true while any is still leaving. */
function stepLeaving(m: GraphModel, f: Frame): boolean {
  const live = (x: { gone: number }) => progress(f, x.gone, EXIT_S) < 1;
  m.leavingNodes = m.leavingNodes.filter(live);
  m.leavingLinks = m.leavingLinks.filter(live);
  return m.leavingNodes.length > 0 || m.leavingLinks.length > 0;
}

function presence(x: { born: number; gone: number }, f: Frame): number {
  if (Number.isFinite(x.gone)) return 1 - progress(f, x.gone, EXIT_S);
  return progress(f, x.born, ENTER_S);
}

function entering(m: GraphModel, f: Frame): boolean {
  if (f.reduced) return false;
  for (const n of m.nodes.values()) if (f.t - n.born < ENTER_S) return true;
  return false;
}

function nodeColor(m: GraphModel, n: GNode): string {
  return n.group ? m.colors.color(n.group) : THEME.brandInk;
}

interface Focus {
  id: string;
  /** The node and its neighbours. */
  near: Set<string>;
}

function focusOf(m: GraphModel, id: string | null): Focus | null {
  if (!id) return null;
  const near = new Set([id]);
  for (const l of m.links.values()) {
    if (l.source.id === id) near.add(l.target.id);
    if (l.target.id === id) near.add(l.source.id);
  }
  return { id, near };
}

const WIDTHS = [0.75, 1.25, 2, 3];

function widthBucket(m: GraphModel, l: GLink): number {
  const share = Math.sqrt(Math.abs(l.value) / m.maxLink);
  return Math.min(WIDTHS.length - 1, Math.floor(share * WIDTHS.length));
}

function drawLinks(ctx: CanvasRenderingContext2D, m: GraphModel, v: View, f: Frame, focus: Focus | null) {
  const buckets: GLink[][] = WIDTHS.map(() => []);
  const strong: GLink[] = [];
  const fading: GLink[] = [...m.leavingLinks];
  for (const l of m.links.values()) {
    if (focus && (l.source.id === focus.id || l.target.id === focus.id)) strong.push(l);
    else if (f.t - l.born < ENTER_S && !f.reduced) fading.push(l);
    else buckets[widthBucket(m, l)].push(l);
  }
  const px = Math.max(f.px, 0.5);
  ctx.lineCap = "round";
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},${focus ? 0.07 : 0.2})`;
  buckets.forEach((list, i) => {
    if (!list.length) return;
    ctx.lineWidth = WIDTHS[i] * px;
    ctx.beginPath();
    for (const l of list) segment(ctx, l, v);
    ctx.stroke();
  });
  for (const l of fading) {
    ctx.globalAlpha = presence(l, f) * (focus ? 0.35 : 1);
    ctx.lineWidth = WIDTHS[widthBucket(m, l)] * px;
    ctx.beginPath();
    segment(ctx, l, v);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.strokeStyle = withAlpha(THEME.accent, 0.85);
  for (const l of strong) {
    ctx.lineWidth = (WIDTHS[widthBucket(m, l)] + 0.5) * px;
    ctx.beginPath();
    segment(ctx, l, v);
    ctx.stroke();
  }
}

function segment(ctx: CanvasRenderingContext2D, l: GLink, v: View) {
  ctx.moveTo(v.ox + l.source.x! * v.k, v.oy + l.source.y! * v.k);
  ctx.lineTo(v.ox + l.target.x! * v.k, v.oy + l.target.y! * v.k);
}

function screenR(n: GNode, v: View, f: Frame): number {
  return Math.max(1.5 * f.px, n.r * v.k);
}

function drawNode(ctx: CanvasRenderingContext2D, m: GraphModel, n: GNode, v: View, f: Frame, focus: Focus | null) {
  const a = presence(n, f);
  if (a <= 0) return;
  const r = screenR(n, v, f) * (0.3 + 0.7 * a);
  const x = v.ox + n.x! * v.k;
  const y = v.oy + n.y! * v.k;
  const dim = focus && !focus.near.has(n.id);
  ctx.globalAlpha = a * (dim ? 0.25 : 1);
  ctx.fillStyle = withAlpha(nodeColor(m, n), n.group ? 0.9 : 0.8);
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.lineWidth = Math.max(1, 1.5 * f.px);
  ctx.strokeStyle = THEME.card;
  ctx.stroke();
  if (n.id === m.selected || n.id === focus?.id) {
    ctx.strokeStyle = THEME.accent;
    ctx.lineWidth = Math.max(1.5, 2 * f.px);
    ctx.beginPath();
    ctx.arc(x, y, r + 2.5 * f.px, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

/** Names beside the largest nodes, skipping any that would overlap a name already drawn. */
function drawLabels(ctx: CanvasRenderingContext2D, m: GraphModel, v: View, f: Frame, focus: Focus | null, limit: number) {
  const size = 10.5 * Math.min(1.6, Math.max(1, f.px));
  ctx.font = font(size, 550);
  ctx.textBaseline = "middle";
  const taken: { x0: number; y0: number; x1: number; y1: number }[] = [];
  const order = [...m.nodes.values()].filter((n) => !focus || focus.near.has(n.id)).sort((a, b) => b.weight - a.weight);
  let drawn = 0;
  for (const n of order) {
    if (drawn >= limit) break;
    const x = v.ox + n.x! * v.k + screenR(n, v, f) + 3 * f.px;
    const y = v.oy + n.y! * v.k;
    const text = fit(ctx, n.id, 140 * f.px);
    const w = ctx.measureText(text).width;
    const box = { x0: x, y0: y - size * 0.6, x1: x + w, y1: y + size * 0.6 };
    if (box.x1 > v.box.x + v.box.w + PAD || taken.some((b) => b.x0 < box.x1 && box.x0 < b.x1 && b.y0 < box.y1 && box.y0 < b.y1)) continue;
    taken.push(box);
    ctx.globalAlpha = presence(n, f);
    ctx.fillStyle = THEME.ink;
    haloText(ctx, text, x, y, 3 * f.px);
    drawn++;
  }
  ctx.globalAlpha = 1;
}

function hitNode(m: GraphModel, v: View, f: Frame, p: { x: number; y: number } | null): GNode | null {
  if (!p) return null;
  let best: GNode | null = null;
  let bestD = Infinity;
  for (const n of m.nodes.values()) {
    const d = Math.hypot(v.ox + n.x! * v.k - p.x, v.oy + n.y! * v.k - p.y);
    if (d <= screenR(n, v, f) + 4 * f.px && d < bestD) {
      best = n;
      bestD = d;
    }
  }
  return best;
}

function tipOf(m: GraphModel, s: GraphSpec, n: GNode): Tip {
  const lines: TipLine[] = [];
  if (n.group) lines.push({ label: "Grupo", value: n.group, color: nodeColor(m, n) });
  lines.push({ label: "Enlaces", value: num(n.links) }, { label: s.value ? "Total" : "Filas", value: withUnit(num(n.weight, m.decimals), s.value ? s.unit : "") });
  return { title: n.id, lines };
}

function labelLimit(s: GraphSpec, f: Frame): number {
  if (s.labels === "none") return 0;
  return detail(f) === "near" ? MAX_NODES : 8;
}

function drawGraph(ctx: CanvasRenderingContext2D, m: GraphModel, s: GraphSpec, f: Frame, v: View) {
  const far = detail(f) === "far";
  const hover = far ? null : hitNode(m, v, f, f.hover);
  const focus = focusOf(m, hover?.id ?? m.selected);
  drawLinks(ctx, m, v, f, focus);
  drawNodes(ctx, m, v, f, focus);
  if (!far) drawLabels(ctx, m, v, f, focus, focus ? MAX_NODES : labelLimit(s, f));
  if (hover) {
    const at = { x: v.ox + hover.x! * v.k + screenR(hover, v, f), y: v.oy + hover.y! * v.k };
    tooltip(ctx, tipOf(m, s, hover), at, f.body);
  }
}

function drawNodes(ctx: CanvasRenderingContext2D, m: GraphModel, v: View, f: Frame, focus: Focus | null) {
  for (const n of m.leavingNodes) drawNode(ctx, m, n, v, f, focus);
  for (const n of m.nodes.values()) drawNode(ctx, m, n, v, f, focus);
}

function capNote(m: GraphModel): string | null {
  if (m.rawLinks <= m.links.size && m.rawNodes <= m.nodes.size) return null;
  return `${num(m.nodes.size)} de ${num(m.rawNodes)} nodos · ${num(m.links.size)} de ${num(m.rawLinks)} enlaces`;
}

function draw(ctx: CanvasRenderingContext2D, m: GraphModel, s: GraphSpec, f: Frame): boolean {
  if (m.missing) {
    message(ctx, `Falta la columna «${m.missing}»`, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.nodes.size && !m.leavingNodes.length) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const top = f.lod === "far" ? farTitle(ctx, kind.title(s), f) : topOf(f);
  const box = boxOf(f, top);
  let busy = stepSim(m, f);
  busy = stepFit(m, f, box) || busy;
  busy = stepLeaving(m, f) || busy;
  busy = entering(m, f) || busy;
  const v = viewOf(m, box);
  ctx.save();
  drawGraph(ctx, m, s, f, v);
  ctx.restore();
  const note = capNote(m);
  if (note && f.lod !== "far") cornerNote(ctx, note, f);
  return busy;
}

function nearView(m: GraphModel, f: Frame): View {
  return viewOf(m, boxOf(f, topOf(f)));
}

const GATEWAYS = ["GW-A", "GW-B", "GW-C", "GW-D"];
const KINDS_OF = ["Frío", "Energía", "Acceso"];

function sampleRowsAt(step: number): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = GATEWAYS.map((g, i) => ({ origen: g, destino: i < 2 ? "Servidor 1" : "Servidor 2", mensajes: 260 + Math.round(80 * Math.sin(step * 0.4 + i)), grupo: "Pasarela" }));
  rows.push({ origen: "Servidor 1", destino: "Servidor 2", mensajes: 90, grupo: "Servidor" });
  for (let i = 0; i < 18; i++) {
    if ((i * 5 + step) % 11 === 0) continue;
    const roam = i % 7 === 3 && step % 4 >= 2 ? 1 : 0;
    rows.push({ origen: `S-${String(i + 1).padStart(2, "0")}`, destino: GATEWAYS[(i + roam) % GATEWAYS.length], mensajes: Math.round(24 + 16 * Math.sin(step * 0.5 + i) + 5 * noise(i + step)), grupo: KINDS_OF[i % 3] });
  }
  return rows;
}

export const kind: LiveKind<GraphSpec, GraphModel> = {
  id: "graph",
  label: "Red",
  category: "Flujos y relaciones",
  description: "Entidades y sus relaciones: los nodos llegan, se enlazan y se acomodan",
  sample: (step = 0) => ({
    reading: sampleReading(sampleRowsAt(step)),
    spec: { source: "origen", target: "destino", value: "mensajes", category: "grupo", label: "Red de sensores", unit: "msj", decimals: null, labels: "auto" },
  }),
  icon: "M4 4.5a1.5 1.5 0 1 0 0-.01M12 3a1.5 1.5 0 1 0 0-.01M8.5 12.5a1.5 1.5 0 1 0 0-.01M5.3 5.3l2.4 5.6M10.6 4.2 5.5 4.4M11.5 4.5l-2.3 6.6",
  roles: [
    { id: "source", label: "Origen", type: "text", required: true },
    { id: "target", label: "Destino", type: "text", required: true },
    { id: "value", label: "Peso", type: "number", required: false },
    { id: "category", label: "Grupo del origen", type: "text", required: false },
  ],
  options: [{ id: "labels", label: "Nombres", type: "choice", choices: [{ value: "auto", label: "Los que caben" }, { value: "none", label: "Ninguno" }] }],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 520, h: 400 },
  title: (s) => s.label || `${s.source} → ${s.target}`,
  update,
  draw,
  hit(m, _s, f, p) {
    if (m.missing || detail(f) === "far") return null;
    return hitNode(m, nearView(m, f), f, p)?.id ?? null;
  },
  click(m, _s, f, p) {
    if (m.missing) return false;
    const n = hitNode(m, nearView(m, f), f, p);
    const next = n && n.id !== m.selected ? n.id : null;
    if (next === m.selected) return false;
    m.selected = next;
    return true;
  },
  summary(m, s) {
    const name = `Red «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.nodes.size) return `${name}: sin datos.`;
    const top = [...m.nodes.values()]
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 3)
      .map((n) => `${n.id} (${n.links} ${n.links === 1 ? "enlace" : "enlaces"}, ${withUnit(compact(n.weight, m.decimals), s.value ? s.unit : "filas")})`);
    const total = s.value ? `, peso total ${withUnit(num(m.total, m.decimals), s.unit)}` : "";
    const cap = capNote(m);
    const shown = cap ? ` (se muestran ${cap})` : "";
    return `${name}: ${num(m.nodes.size)} nodos, ${num(m.links.size)} enlaces${total}; más conectados: ${top.join(", ")}${shown}.`;
  },
};
