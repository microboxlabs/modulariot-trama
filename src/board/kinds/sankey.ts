import { sankey as d3Sankey, sankeyJustify, sankeyLeft, type SankeyGraph } from "d3-sankey";
import { z } from "zod";
import { toNumber, type Reading } from "../../live/data";
import { THEME } from "../../theme";
import { KeyColors, withAlpha } from "./color";
import { cornerNote, farTitle, fit, font, haloText, measureCtx, message, noise, sampleReading, tooltip, type Tip, type TipLine } from "./draw";
import { compact, num, pct, withUnit } from "./format";
import { detail, Marks, type Mark } from "./marks";
import { decimalsIn, keyText, missingColumn } from "./rows";
import type { Frame, LiveKind } from "./types";

const spec = z.strictObject({
  source: z.string().min(1),
  target: z.string().min(1),
  value: z.string().min(1),
  label: z.string().max(80).default(""),
  unit: z.string().max(16).default(""),
  decimals: z.number().int().min(0).max(6).nullable().default(null),
  particles: z.boolean().default(true),
  align: z.enum(["justify", "left"]).default("justify"),
});

export type SankeySpec = z.output<typeof spec>;

export interface Flow {
  source: string;
  target: string;
  value: number;
}

interface NodeInfo {
  name: string;
  inflow: number;
  outflow: number;
  root: boolean;
  last: boolean;
}

type NodeV = { x0: number; y0: number; x1: number; y1: number; v: number };
type LinkV = { sx: number; tx: number; y0: number; y1: number; w: number; v: number };

export interface SankeyModel {
  flows: Flow[];
  nodes: Map<string, NodeInfo>;
  /** Node names in the order they first appeared, so the layout input keeps its order. */
  order: string[];
  nodeMarks: Marks<NodeV>;
  linkMarks: Marks<LinkV>;
  colors: KeyColors;
  /** Bumped when the flows change; the layout is redone when it or the box changes. */
  version: number;
  laid: string;
  signature: string;
  changedAt: number;
  total: number;
  cycles: number;
  dropped: number;
  links: number;
  decimals: number;
  missing: string | null;
}

export const MAX_LINKS = 150;
const PARTICLE_S = 8;
const PARTICLE_FADE_S = 1;

const linkKey = (f: Pick<Flow, "source" | "target">) => `${f.source}→${f.target}`;

function empty(missing: string | null): SankeyModel {
  return {
    flows: [],
    nodes: new Map(),
    order: [],
    nodeMarks: new Marks<NodeV>({ enter: (to) => ({ ...to, y0: (to.y0 + to.y1) / 2, y1: (to.y0 + to.y1) / 2, v: 0 }), exit: (v) => ({ ...v, y0: (v.y0 + v.y1) / 2, y1: (v.y0 + v.y1) / 2 }) }),
    linkMarks: new Marks<LinkV>({ enter: (to) => ({ ...to, w: 0, v: 0 }), exit: (v) => ({ ...v, w: 0 }) }),
    colors: new KeyColors(),
    version: 0,
    laid: "",
    signature: "",
    changedAt: -Infinity,
    total: 0,
    cycles: 0,
    dropped: 0,
    links: 0,
    decimals: 0,
    missing,
  };
}

/** Sums the value of each (source, target) pair; self-links and non-positive totals are left out. */
export function aggregate(r: Reading, s: SankeySpec): Flow[] {
  const sums = new Map<string, Flow>();
  for (const row of r.rows) {
    const v = toNumber(row[s.value]);
    if (v === null) continue;
    const source = keyText(row[s.source]);
    const target = keyText(row[s.target]);
    if (source === target) continue;
    const key = linkKey({ source, target });
    const f = sums.get(key);
    if (f) f.value += v;
    else sums.set(key, { source, target, value: v });
  }
  return [...sums.values()].filter((f) => f.value > 0);
}

function reaches(out: Map<string, string[]>, from: string, to: string): boolean {
  const seen = new Set<string>();
  const stack = [from];
  while (stack.length) {
    const n = stack.pop()!;
    if (n === to) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    for (const next of out.get(n) ?? []) stack.push(next);
  }
  return false;
}

/** The largest flows up to `max`, without the ones that would close a cycle. */
export function acyclic(flows: Flow[], max = MAX_LINKS): { kept: Flow[]; cycles: number; dropped: number } {
  const sorted = [...flows].sort((a, b) => b.value - a.value);
  const out = new Map<string, string[]>();
  const kept: Flow[] = [];
  let cycles = 0;
  for (const f of sorted) {
    if (kept.length >= max) break;
    if (reaches(out, f.target, f.source)) {
      cycles++;
      continue;
    }
    kept.push(f);
    const list = out.get(f.source) ?? [];
    list.push(f.target);
    out.set(f.source, list);
  }
  return { kept, cycles, dropped: Math.max(0, sorted.length - kept.length - cycles) };
}

function nodesOf(flows: Flow[]): Map<string, NodeInfo> {
  const nodes = new Map<string, NodeInfo>();
  const get = (name: string) => {
    let n = nodes.get(name);
    if (!n) {
      n = { name, inflow: 0, outflow: 0, root: false, last: false };
      nodes.set(name, n);
    }
    return n;
  };
  for (const f of flows) {
    get(f.source).outflow += f.value;
    get(f.target).inflow += f.value;
  }
  for (const n of nodes.values()) {
    n.root = n.inflow === 0;
    n.last = n.outflow === 0;
  }
  return nodes;
}

function update(prev: SankeyModel | null, r: Reading, s: SankeySpec, t: number): SankeyModel {
  const missing = missingColumn(r, [s.source, s.target, s.value]);
  if (missing) return empty(missing);
  const m = prev && !prev.missing ? prev : empty(null);
  const all = aggregate(r, s);
  const { kept, cycles, dropped } = acyclic(all);
  const keptKeys = new Set(kept.map(linkKey));
  const used = new Set(kept.flatMap((f) => [f.source, f.target]));
  const order = m.order.filter((n) => used.has(n));
  const known = new Set(order);
  for (const f of all.filter((x) => keptKeys.has(linkKey(x)))) {
    for (const n of [f.source, f.target]) {
      if (!known.has(n)) {
        known.add(n);
        order.push(n);
      }
    }
  }
  const byOrder = new Map(order.map((n, i) => [n, i]));
  const flows = kept.toSorted((a, b) => byOrder.get(a.source)! - byOrder.get(b.source)! || byOrder.get(a.target)! - byOrder.get(b.target)!);
  const signature = flows.map((f) => `${linkKey(f)}=${f.value}`).join("|");
  if (signature !== m.signature) {
    m.version++;
    m.changedAt = t;
    m.signature = signature;
  }
  m.flows = flows;
  m.order = order;
  m.nodes = nodesOf(flows);
  for (const n of m.nodes.values()) if (n.root) m.colors.slot(n.name);
  m.total = [...m.nodes.values()].filter((n) => n.root).reduce((a, n) => a + n.outflow, 0);
  m.cycles = cycles;
  m.dropped = dropped;
  m.links = all.length;
  m.decimals = s.decimals ?? decimalsIn(r.rows, s.value);
  return m;
}

interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

function boxOf(ctx: CanvasRenderingContext2D, s: SankeySpec, f: Frame): Box {
  if (f.lod === "far") {
    const top = farTitle(ctx, kind.title(s), f);
    const pad = Math.max(10, f.h * 0.06);
    return { x: pad, y: top, w: f.w - pad * 2, h: Math.max(10, f.h - top - pad) };
  }
  const b = f.body;
  return { x: b.x + 12, y: b.y + 10, w: Math.max(10, b.w - 24), h: Math.max(10, b.h - 24) };
}

type LayoutNode = { name: string };
type LayoutLink = { source: string; target: string; value: number };

/** Runs d3-sankey in `box` and gives the marks their new targets; animated after a reading, instant after a resize. */
function layout(m: SankeyModel, s: SankeySpec, box: Box) {
  const key = `${m.version}|${s.align}|${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.w)},${Math.round(box.h)}`;
  if (key === m.laid) return;
  const fresh = !m.laid.startsWith(`${m.version}|`);
  m.laid = key;
  const at = fresh ? m.changedAt : -Infinity;
  if (!m.flows.length) {
    m.nodeMarks.set([], at);
    m.linkMarks.set([], at);
    return;
  }
  const gen = d3Sankey<LayoutNode, LayoutLink>()
    .nodeId((n) => n.name)
    .nodeWidth(Math.max(4, Math.min(12, box.w * 0.02)))
    .nodePadding(Math.max(3, Math.min(14, box.h * 0.05)))
    .nodeAlign(s.align === "left" ? sankeyLeft : sankeyJustify)
    .extent([[box.x, box.y], [box.x + box.w, box.y + box.h]]);
  const graph: SankeyGraph<LayoutNode, LayoutLink> = gen({
    nodes: m.order.map((name) => ({ name })),
    links: m.flows.map((f) => ({ ...f })),
  });
  m.nodeMarks.set(graph.nodes.map((n) => [n.name, { x0: n.x0 ?? 0, y0: n.y0 ?? 0, x1: n.x1 ?? 0, y1: n.y1 ?? 0, v: n.value ?? 0 }] as const), at);
  m.linkMarks.set(
    graph.links.map((l) => {
      const src = l.source as LayoutNode & { x1?: number };
      const tgt = l.target as LayoutNode & { x0?: number };
      return [linkKey({ source: src.name, target: tgt.name }), { sx: src.x1 ?? 0, tx: tgt.x0 ?? 0, y0: l.y0 ?? 0, y1: l.y1 ?? 0, w: l.width ?? 0, v: l.value }] as const;
    }),
    at,
  );
}

const ends = (key: string): [string, string] => {
  const i = key.indexOf("→");
  return [key.slice(0, i), key.slice(i + 1)];
};

function nodeColor(m: SankeyModel, name: string): string {
  const n = m.nodes.get(name);
  return n?.root ? m.colors.color(name) : THEME.muted;
}

/** Whether a link or node is part of what the pointer is on. */
function lit(hover: string | null, linkOrNode: { link?: string; node?: string }): boolean {
  if (!hover) return true;
  if (hover.startsWith("n:")) {
    const name = hover.slice(2);
    if (linkOrNode.node) return linkOrNode.node === name;
    const [a, b] = ends(linkOrNode.link!);
    return a === name || b === name;
  }
  const link = hover.slice(2);
  if (linkOrNode.link) return linkOrNode.link === link;
  const [a, b] = ends(link);
  return linkOrNode.node === a || linkOrNode.node === b;
}

function ribbon(ctx: CanvasRenderingContext2D, v: LinkV) {
  const mx = (v.sx + v.tx) / 2;
  ctx.beginPath();
  ctx.moveTo(v.sx, v.y0);
  ctx.bezierCurveTo(mx, v.y0, mx, v.y1, v.tx, v.y1);
}

function drawLinks(ctx: CanvasRenderingContext2D, m: SankeyModel, hover: string | null) {
  ctx.lineCap = "butt";
  for (const l of m.linkMarks.all()) {
    if (l.v.w < 0.05) continue;
    const on = lit(hover, { link: l.key });
    const [src] = ends(l.key);
    const root = m.nodes.get(src)?.root;
    const base = root ? m.colors.color(src) : THEME.faint;
    ctx.strokeStyle = withAlpha(base, on && hover ? 0.55 : 0.28);
    ctx.globalAlpha = l.alpha * (on ? 1 : 0.35);
    ctx.lineWidth = Math.max(0.6, l.v.w);
    ribbon(ctx, l.v);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function drawNodes(ctx: CanvasRenderingContext2D, m: SankeyModel, hover: string | null) {
  for (const n of m.nodeMarks.all()) {
    const h = n.v.y1 - n.v.y0;
    if (h <= 0) continue;
    ctx.globalAlpha = n.alpha * (lit(hover, { node: n.key }) ? 1 : 0.35);
    ctx.fillStyle = nodeColor(m, n.key);
    ctx.beginPath();
    ctx.roundRect(n.v.x0, n.v.y0, n.v.x1 - n.v.x0, Math.max(1, h), Math.min(2, h / 2));
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

function drawLabel(ctx: CanvasRenderingContext2D, m: SankeyModel, s: SankeySpec, box: Box, near: boolean, n: Mark<NodeV>) {
  const h = n.v.y1 - n.v.y0;
  const left = !!m.nodes.get(n.key)?.last && n.v.x0 > box.x + box.w / 2;
  const x = left ? n.v.x0 - 6 : n.v.x1 + 6;
  const cy = (n.v.y0 + n.v.y1) / 2;
  const room = left ? x - box.x : box.x + box.w - x;
  const showValue = near && h >= 6;
  ctx.textAlign = left ? "right" : "left";
  ctx.font = font(11, 600);
  ctx.fillStyle = THEME.ink;
  haloText(ctx, fit(ctx, n.key, Math.min(room, box.w * 0.3)), x, showValue ? cy - 6 : cy);
  if (showValue) {
    ctx.font = font(10, 500);
    ctx.fillStyle = THEME.muted;
    haloText(ctx, withUnit(num(n.v.v, m.decimals), s.unit), x, cy + 7);
  }
}

function drawLabels(ctx: CanvasRenderingContext2D, m: SankeyModel, s: SankeySpec, box: Box, near: boolean, hover: string | null) {
  ctx.textBaseline = "middle";
  for (const n of m.nodeMarks.all()) {
    if (!near && n.v.y1 - n.v.y0 < 12) continue;
    ctx.globalAlpha = n.alpha * (lit(hover, { node: n.key }) ? 1 : 0.35);
    drawLabel(ctx, m, s, box, near, n);
  }
  ctx.globalAlpha = 1;
  ctx.textAlign = "left";
}

function bezierAt(v: LinkV, u: number): [number, number] {
  const mx = (v.sx + v.tx) / 2;
  const a = (1 - u) * (1 - u) * (1 - u);
  const b = 3 * (1 - u) * (1 - u) * u;
  const c = 3 * (1 - u) * u * u;
  const d = u * u * u;
  return [a * v.sx + (b + c) * mx + d * v.tx, a * v.y0 + b * v.y0 + c * v.y1 + d * v.y1];
}

/** Opacity of the particles: they fade in after a change, run a few seconds and fade out; 0 when idle. */
function particleLevel(m: SankeyModel, f: Frame): number {
  const age = f.t - m.changedAt;
  if (f.reduced || Number.isNaN(age) || age < 0 || age > PARTICLE_S) return 0;
  return Math.min(1, age / PARTICLE_FADE_S, (PARTICLE_S - age) / PARTICLE_FADE_S);
}

function drawParticles(ctx: CanvasRenderingContext2D, m: SankeyModel, f: Frame, level: number) {
  const r = Math.max(1.2, 1.6 * Math.min(f.px, 1.5));
  let i = 0;
  for (const l of m.linkMarks.all()) {
    i++;
    if (l.phase === "exit" || l.v.w < 1) continue;
    const share = m.total > 0 ? l.v.v / m.total : 0;
    const count = Math.max(1, Math.min(10, Math.round(share * 40)));
    const [src] = ends(l.key);
    ctx.fillStyle = m.nodes.get(src)?.root ? m.colors.color(src) : THEME.accent;
    for (let k = 0; k < count; k++) {
      const u = (f.t * 0.22 + k / count + i * 0.173) % 1;
      const [x, y] = bezierAt(l.v, u);
      const off = (((k * 0.618 + i * 0.31) % 1) - 0.5) * l.v.w * 0.7;
      ctx.globalAlpha = level * 0.85 * Math.sin(u * Math.PI);
      ctx.beginPath();
      ctx.arc(x, y + off, r, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

function nodeAt(m: SankeyModel, p: { x: number; y: number }): string | null {
  for (const n of m.nodeMarks.all()) {
    if (n.phase === "exit") continue;
    const { x0, x1, y0, y1 } = n.v;
    if (p.x >= x0 - 3 && p.x <= x1 + 3 && p.y >= y0 - 2 && p.y <= y1 + 2) return n.key;
  }
  return null;
}

/** The curve parameter whose x is `x`; the curve's x grows with it. */
function paramAt(v: LinkV, x: number): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 14; i++) {
    const mid = (lo + hi) / 2;
    if (bezierAt(v, mid)[0] < x) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

function linkAt(m: SankeyModel, p: { x: number; y: number }): string | null {
  let best: string | null = null;
  let bestW = Infinity;
  for (const l of m.linkMarks.all()) {
    const v = l.v;
    if (l.phase === "exit" || p.x < v.sx || p.x > v.tx) continue;
    const y = bezierAt(v, paramAt(v, p.x))[1];
    if (Math.abs(p.y - y) <= v.w / 2 + 2 && v.w < bestW) {
      best = l.key;
      bestW = v.w;
    }
  }
  return best;
}

function hoverAt(m: SankeyModel, p: { x: number; y: number } | null): string | null {
  if (!p) return null;
  const n = nodeAt(m, p);
  if (n) return `n:${n}`;
  const l = linkAt(m, p);
  return l ? `l:${l}` : null;
}

function tipOf(m: SankeyModel, s: SankeySpec, hover: string): { tip: Tip; at: { x: number; y: number } } | null {
  const value = (v: number) => withUnit(num(v, m.decimals), s.unit);
  if (hover.startsWith("n:")) {
    const name = hover.slice(2);
    const info = m.nodes.get(name);
    const mark = m.nodeMarks.get(name);
    if (!info || !mark) return null;
    const lines: TipLine[] = [];
    if (!info.root) lines.push({ label: "Entra", value: value(info.inflow) });
    if (!info.last) lines.push({ label: "Sale", value: value(info.outflow) });
    if (m.total > 0) lines.push({ label: "Del total", value: pct(Math.max(info.inflow, info.outflow) / m.total) });
    return { tip: { title: name, lines }, at: { x: mark.v.x1, y: (mark.v.y0 + mark.v.y1) / 2 } };
  }
  const key = hover.slice(2);
  const mark = m.linkMarks.get(key);
  const [src, tgt] = ends(key);
  const flow = m.flows.find((f) => f.source === src && f.target === tgt);
  if (!mark || !flow) return null;
  const out = m.nodes.get(src)?.outflow ?? 0;
  const lines: TipLine[] = [{ label: "Valor", value: value(flow.value), color: nodeColor(m, src) }];
  if (out > 0) lines.push({ label: `De lo que sale de ${src}`, value: pct(flow.value / out) });
  if (m.total > 0) lines.push({ label: "Del total", value: pct(flow.value / m.total) });
  const at = bezierAt(mark.v, 0.5);
  return { tip: { title: `${src} → ${tgt}`, lines }, at: { x: at[0], y: at[1] } };
}

function omittedNote(m: SankeyModel): string | null {
  const parts: string[] = [];
  if (m.dropped > 0) parts.push(`${MAX_LINKS} de ${m.links} enlaces`);
  if (m.cycles > 0) parts.push(`${m.cycles} ${m.cycles === 1 ? "enlace circular omitido" : "enlaces circulares omitidos"}`);
  return parts.length ? parts.join(" · ") : null;
}

function draw(ctx: CanvasRenderingContext2D, m: SankeyModel, s: SankeySpec, f: Frame): boolean {
  if (m.missing) {
    message(ctx, `Falta la columna «${m.missing}»`, f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  if (!m.flows.length && !m.nodeMarks.size) {
    message(ctx, "Sin datos", f.body.x, f.body.y, f.body.w, f.body.h);
    return false;
  }
  const box = boxOf(ctx, s, f);
  layout(m, s, box);
  const moving = m.nodeMarks.step(f.t, f.reduced);
  const busy = m.linkMarks.step(f.t, f.reduced) || moving;
  const level = detail(f);
  const hover = level === "far" ? null : hoverAt(m, f.hover);
  drawLinks(ctx, m, hover);
  const particles = s.particles && level !== "far" ? particleLevel(m, f) : 0;
  if (particles > 0) drawParticles(ctx, m, f, particles);
  drawNodes(ctx, m, hover);
  if (level !== "far") drawLabels(ctx, m, s, box, level === "near", hover);
  const note = level === "far" ? null : omittedNote(m);
  if (note) cornerNote(ctx, note, f);
  const tip = hover ? tipOf(m, s, hover) : null;
  if (tip) tooltip(ctx, tip.tip, tip.at, f.body);
  return busy || particles > 0;
}

const CHANNELS = ["Web", "Tienda", "Teléfono"];
const DEPOTS = ["Bodega Norte", "Bodega Sur"];
const OUTCOMES = ["Entregado", "En ruta", "Retrasado"];

function sampleRowsAt(step: number) {
  const rows: Record<string, unknown>[] = [];
  const w = (a: number, b: number) => Math.max(4, Math.round(40 + 28 * Math.sin(step * 0.5 + a * 1.9 + b * 0.8) + 6 * noise(step + a * 7 + b)));
  CHANNELS.forEach((c, a) => DEPOTS.forEach((d, b) => rows.push({ origen: c, destino: d, pedidos: w(a, b) })));
  DEPOTS.forEach((d, a) => OUTCOMES.forEach((o, b) => rows.push({ origen: d, destino: o, pedidos: Math.round(w(a + 4, b) * (o === "Entregado" ? 2.2 : 0.8)) })));
  return rows;
}

export const kind: LiveKind<SankeySpec, SankeyModel> = {
  id: "sankey",
  label: "Flujo",
  category: "Flujos y relaciones",
  description: "Volúmenes que pasan entre etapas; los enlaces engrosan y los nodos se reordenan con cada lectura",
  sample: (step = 0) => ({
    reading: sampleReading(sampleRowsAt(step)),
    spec: { source: "origen", target: "destino", value: "pedidos", label: "Pedidos por canal y bodega", unit: "", decimals: null, particles: true, align: "justify" },
  }),
  icon: "M2 4h2.5c4 0 4 8 8 8H14M2 4h2.5c4 0 4-1 8-1H14M1.5 2.5v3M14.5 1.5v3M14.5 10.5v3",
  roles: [
    { id: "source", label: "Origen", type: "text", required: true },
    { id: "target", label: "Destino", type: "text", required: true },
    { id: "value", label: "Valor", type: "number", required: true },
  ],
  options: [
    { id: "particles", label: "Partículas al llegar cada lectura", type: "boolean" },
    { id: "align", label: "Alineación", type: "choice", choices: [{ value: "justify", label: "Finales a la derecha" }, { value: "left", label: "Por etapa desde la izquierda" }] },
  ],
  schema: spec,
  migrate: (raw) => raw,
  size: { w: 560, h: 340 },
  title: (s) => s.label || `${s.source} → ${s.target}`,
  update,
  draw,
  hit(m, s, f, p) {
    const ctx = measureCtx();
    if (ctx && !m.missing) layout(m, s, boxOf(ctx, s, f));
    return hoverAt(m, p);
  },
  summary(m, s) {
    const name = `Flujo «${kind.title(s)}»`;
    if (m.missing) return `${name}: falta la columna «${m.missing}».`;
    if (!m.flows.length) return `${name}: sin datos.`;
    const top = [...m.flows].sort((a, b) => b.value - a.value).slice(0, 3).map((f) => `${f.source} → ${f.target} ${compact(f.value, m.decimals)}`);
    const note = omittedNote(m);
    const total = withUnit(num(m.total, m.decimals), s.unit);
    const omitted = note ? ` (${note})` : "";
    return `${name}: ${m.nodes.size} nodos, ${m.flows.length} enlaces, total ${total}; mayores: ${top.join(", ")}${omitted}.`;
  },
};
