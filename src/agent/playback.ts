import { isFilterNode } from "../board/filter";
import { isLive, isQueryNode, queryText, timeoutOf, type BoardDoc, type BoardNode, type BoardQuery, type Rect } from "../board/document";
import { kindOf } from "../board/kinds";
import { queryTitle } from "../board/query";

export type StepKind = "create" | "delete" | "move" | "resize" | "text" | "query" | "config" | "connect" | "disconnect" | "title";
export type Corner = "nw" | "ne" | "sw" | "se";

/** One beat of an agent's patch as the view plays it back. Times are seconds from the start of the sequence. */
export interface PlayStep {
  kind: StepKind;
  nodeId: string | null;
  edgeId: string | null;
  /** Edges that leave with a deleted node. */
  edges: string[];
  label: string;
  done: string;
  /** The cursor starts moving. */
  start: number;
  /** The change starts to show. */
  act: number;
  end: number;
  from: Rect | null;
  to: Rect | null;
  text: { from: string; to: string } | null;
  /** The control or look changed: the node pulses. */
  pulse: boolean;
  corner: Corner | null;
}

export interface Playback {
  steps: PlayStep[];
  total: number;
  /** Steps shown together at the end because the sequence ran out of time. */
  rushed: number;
}

export const FLY_S = 0.16;
export const CAP_S = 2.5;
export const RUSH_S = 0.3;
const MIN_SCALE = 0.55;
const OVERLAP = 0.7;

const ACT_S: Record<StepKind, number> = {
  create: 0.38,
  delete: 0.28,
  move: 0.36,
  resize: 0.4,
  text: 0.45,
  query: 0.42,
  config: 0.36,
  connect: 0.34,
  disconnect: 0.26,
  title: 0.3,
};

const short = (s: string, max = 28) => (s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s);

/** The name the person reads on a node, for labels like «Serie». */
export function nodeName(doc: BoardDoc, n: BoardNode): string {
  if (isQueryNode(n)) return short(queryTitle(doc.queries[n.queryId]));
  if (isFilterNode(n)) return "Filtro";
  if (isLive(n)) {
    const label = typeof n.view.spec.label === "string" ? n.view.spec.label.trim() : "";
    return short(label || kindOf(n.view.kind)?.label || "Vista");
  }
  const text = typeof n.spec.text === "string" ? n.spec.text.trim().split("\n")[0] : "";
  return short(text || "Nota");
}

const rectOf = (n: BoardNode): Rect => ({ x: n.x, y: n.y, w: n.w, h: n.h });
const sameRect = (a: Rect, b: Rect) => a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function corner(from: Rect, to: Rect): Corner {
  const north = from.y !== to.y && from.y + from.h === to.y + to.h;
  const west = from.x !== to.x && from.x + from.w === to.x + to.w;
  return `${north ? "n" : "s"}${west ? "w" : "e"}` as Corner;
}

interface Draft {
  kind: StepKind;
  nodeId: string | null;
  edgeId: string | null;
  edges: string[];
  label: string;
  done: string;
  from: Rect | null;
  to: Rect | null;
  text: PlayStep["text"];
  pulse: boolean;
  corner: Corner | null;
}

const draft = (kind: StepKind, label: string, done: string, fields: Partial<Draft> = {}): Draft => ({
  kind,
  nodeId: null,
  edgeId: null,
  edges: [],
  label,
  done,
  from: null,
  to: null,
  text: null,
  pulse: false,
  corner: null,
  ...fields,
});

function created(n: BoardNode, name: string): Draft {
  let what = "una nota";
  if (isQueryNode(n)) what = "una consulta";
  else if (isFilterNode(n)) what = "un filtro";
  else if (isLive(n)) what = `«${name}»`;
  return draft("create", `añadiendo ${what}`, `añadió ${what}`, { nodeId: n.id, to: rectOf(n) });
}

function queryChange(a: BoardQuery | undefined, b: BoardQuery | undefined, name: string): Draft | null {
  if (!a || !b || same(a, b)) return null;
  if (queryText(a) !== queryText(b)) return draft("query", "escribiendo consulta", `escribió la consulta «${name}»`, { pulse: true });
  if (a.connectionId !== b.connectionId) return draft("config", "cambiando la conexión", `cambió la conexión de «${name}»`, { pulse: true });
  if (a.refresh.everySeconds !== b.refresh.everySeconds) {
    return draft("config", `cada ${b.refresh.everySeconds} s`, `cambió el intervalo de «${name}»`, { pulse: true });
  }
  if (a.refresh.timeoutSeconds !== b.refresh.timeoutSeconds) {
    return draft("config", `límite de ${timeoutOf(b)} s`, `cambió el límite de tiempo de «${name}»`, { pulse: true });
  }
  if (!!a.paused !== !!b.paused) {
    return b.paused ? draft("config", "pausando", `pausó «${name}»`, { pulse: true }) : draft("config", "reanudando", `reanudó «${name}»`, { pulse: true });
  }
  if (!same(a.parameters, b.parameters)) return draft("config", "ajustando parámetros", `ajustó los parámetros de «${name}»`, { pulse: true });
  return draft("config", "renombrando la consulta", `renombró «${name}»`, { pulse: true });
}

function viewChange(a: BoardNode, b: BoardNode, name: string): Draft | null {
  if (!isLive(a) || !isLive(b) || same(a.view, b.view)) return null;
  if (a.view.kind !== b.view.kind) {
    const label = kindOf(b.view.kind)?.label ?? b.view.kind;
    return draft("config", `cambiando a ${label.toLowerCase()}`, `cambió «${name}» a ${label.toLowerCase()}`, { pulse: true });
  }
  return draft("config", "ajustando columnas", `ajustó «${name}»`, { pulse: true });
}

function geometry(a: BoardNode, b: BoardNode, name: string): Draft | null {
  const from = rectOf(a);
  const to = rectOf(b);
  const open = a.spec.expanded !== b.spec.expanded;
  if (sameRect(from, to) && !open) return null;
  if (open) {
    const verb = b.spec.expanded ? ["abriendo", "abrió"] : ["plegando", "plegó"];
    return draft("resize", `${verb[0]} «${name}»`, `${verb[1]} «${name}»`, { from, to });
  }
  if (from.w === to.w && from.h === to.h) return draft("move", `moviendo «${name}»`, `movió «${name}»`, { from, to });
  return draft("resize", "redimensionando", `redimensionó «${name}»`, { from, to, corner: corner(from, to) });
}

/** What changed on one node that exists before and after, as a single step. */
function changed(before: BoardDoc, after: BoardDoc, a: BoardNode, b: BoardNode): Draft | null {
  const name = nodeName(b.kind === "note" ? before : after, b.kind === "note" ? a : b);
  const geo = geometry(a, b, name);
  const textA = typeof a.spec.text === "string" ? a.spec.text : "";
  const textB = typeof b.spec.text === "string" ? b.spec.text : "";
  let main: Draft | null = null;
  if (b.kind === "note" && textA !== textB) main = draft("text", `escribiendo en «${name}»`, `escribió en «${name}»`, { text: { from: textA, to: textB } });
  else if (isQueryNode(a) && isQueryNode(b)) main = queryChange(before.queries[a.queryId], after.queries[b.queryId], name);
  main ??= viewChange(a, b, name);
  if (!main && isFilterNode(b) && !same(a.spec, b.spec)) main = draft("config", "ajustando el filtro", "ajustó el filtro", { pulse: true });
  if (!main) return geo ? { ...geo, nodeId: b.id } : null;
  return { ...main, nodeId: b.id, from: geo?.from ?? null, to: geo?.to ?? null, corner: geo?.corner ?? null };
}

function nodeDrafts(before: BoardDoc, after: BoardDoc, id: string): Draft | null {
  const a = before.nodes[id];
  const b = after.nodes[id];
  if (!a && b) return created(b, nodeName(after, b));
  if (a && !b) {
    const edges = Object.values(before.edges).filter((e) => (e.from === id || e.to === id) && !after.edges[e.id]).map((e) => e.id);
    const name = nodeName(before, a);
    return draft("delete", `quitando «${name}»`, `quitó «${name}»`, { nodeId: id, from: rectOf(a), edges });
  }
  return a && b ? changed(before, after, a, b) : null;
}

function edgeDraft(before: BoardDoc, after: BoardDoc, id: string, gone: Set<string>): Draft | null {
  const added = after.edges[id];
  const removed = before.edges[id];
  if (added && !removed) {
    const a = after.nodes[added.from];
    const b = after.nodes[added.to];
    const names = a && b ? ` «${nodeName(after, a)}» → «${nodeName(after, b)}»` : "";
    return draft("connect", "conectando", `conectó${names}`, { edgeId: id });
  }
  if (removed && !added && !gone.has(id)) return draft("disconnect", "desconectando", "quitó una conexión", { edgeId: id });
  return null;
}

/** The beats of one patch, in the order its operations named them, with what changed on each. */
export function diffSteps(before: BoardDoc, after: BoardDoc, order: readonly string[] = []): Draft[] {
  const nodes = { ...before.nodes, ...after.nodes };
  const nodeIds = Object.keys(nodes);
  const edgeIds = [...new Set([...Object.keys(before.edges), ...Object.keys(after.edges)])];
  const known = new Set([...nodeIds, ...edgeIds]);
  const named = new Set(order);
  const rest = nodeIds.filter((id) => !named.has(id)).sort((a, b) => nodes[a].y - nodes[b].y || nodes[a].x - nodes[b].x);
  const ids = [...order.filter((id) => known.has(id)), ...rest, ...edgeIds.filter((id) => !named.has(id))];
  const gone = new Set<string>();
  for (const e of Object.values(before.edges)) {
    if (!after.edges[e.id] && (!after.nodes[e.from] || !after.nodes[e.to])) gone.add(e.id);
  }
  const out: Draft[] = [];
  for (const id of ids) {
    const d = id in nodes ? nodeDrafts(before, after, id) : edgeDraft(before, after, id, gone);
    if (d) out.push(d);
  }
  if (before.title !== after.title) out.push(draft("title", "renombrando la pizarra", `renombró la pizarra «${short(after.title)}»`));
  return out;
}

/**
 * Lays the beats out in time: about FLY_S + ACT_S each, one after another. A long patch is
 * sped up and overlapped; what still does not fit in CAP_S plays together in one last beat.
 */
export function planPlayback(before: BoardDoc, after: BoardDoc, order: readonly string[] = [], reduced = false): Playback {
  const drafts = diffSteps(before, after, order);
  if (reduced) {
    return { steps: drafts.map((d) => ({ ...d, start: 0, act: 0, end: 0 })), total: 0, rushed: 0 };
  }
  const plain = drafts.reduce((sum, d) => sum + FLY_S + ACT_S[d.kind], 0);
  const scale = plain > CAP_S ? Math.max(MIN_SCALE, CAP_S / plain) : 1;
  const overlap = plain > CAP_S ? OVERLAP : 1;
  const steps: PlayStep[] = [];
  let t = 0;
  let rushed = 0;
  for (const d of drafts) {
    const fly = FLY_S * scale;
    const act = ACT_S[d.kind] * scale;
    if (steps.length && t + fly + act > CAP_S - RUSH_S) {
      rushed = drafts.length - steps.length;
      break;
    }
    steps.push({ ...d, start: t, act: t + fly, end: t + fly + act });
    t += (fly + act) * overlap;
  }
  if (rushed) {
    const at = Math.max(t, steps.at(-1)!.act);
    for (const d of drafts.slice(steps.length)) steps.push({ ...d, start: at, act: at + FLY_S * scale, end: at + FLY_S * scale + RUSH_S });
  }
  const total = steps.reduce((m, s) => Math.max(m, s.end), 0);
  return { steps, total, rushed };
}

/** The steps of a playback with everything still to come shown at `t`. */
export function fastForward(pb: Playback, t: number): Playback {
  const steps = pb.steps.map((s) => (s.end <= t ? s : { ...s, start: Math.min(s.start, t), act: Math.min(s.act, t), end: t }));
  return { ...pb, steps, total: Math.min(pb.total, t) };
}

const ease = (p: number) => 1 - Math.pow(1 - p, 3);
export const progress = (s: PlayStep, t: number) => {
  if (t >= s.end) return 1;
  if (t <= s.act) return 0;
  return (t - s.act) / (s.end - s.act);
};

/** The rectangle a node keeps until its change starts; null once it shows its document value. */
export const heldRect = (s: PlayStep, t: number): Rect | null => (s.from && s.kind !== "delete" && t < s.act ? s.from : null);

/** The text a note shows while it is being written: the shared start, then the new end typed in. */
export function typedText(s: PlayStep, t: number): string | null {
  if (!s.text || t >= s.end) return null;
  const { from, to } = s.text;
  if (t < s.act) return from;
  let common = 0;
  while (common < from.length && common < to.length && from[common] === to[common]) common++;
  if (to.length <= common) return to;
  return to.slice(0, common + Math.round((to.length - common) * ease(progress(s, t))));
}

/** How much of an edge is drawn: 0 to 1 as it is added, 1 to 0 as it is removed. */
export function edgeShown(s: PlayStep, t: number): number {
  const p = ease(progress(s, t));
  return s.kind === "connect" ? p : 1 - p;
}
