import { isFilterNode, type FilterNode } from "./filter";
import { MAX_LAYERS } from "./kinds/map.info";
import { isPrepNode, isSourceNode, isStepNode, isTableNode, PREP_SIZE, SHEET } from "./prep";
import {
  DEFAULT_REFRESH_S,
  isLive,
  isQueryNode,
  newId,
  OPEN,
  PILL,
  queryText,
  takesStatement,
  VIEW_GAP,
  type BoardDoc,
  type BoardNode,
  type BoardQuery,
  type LiveNode,
  type LiveView,
  type ParameterValue,
  type QueryKind,
  type QueryNode,
} from "./document";

export const isDefined = (q: BoardQuery | undefined): q is BoardQuery => !!q && !q.legacy && queryText(q).trim() !== "";

export function queryTitle(q: BoardQuery | undefined): string {
  if (!q) return "Consulta";
  if (q.title?.trim()) return q.title.trim();
  const first = queryText(q).trim().split("\n")[0] ?? "";
  return first ? first.slice(0, 60) : "Nueva consulta";
}

/** The declared values as the engine takes them. */
export function valuesOf(q: Pick<BoardQuery, "parameters">): Record<string, ParameterValue> {
  return Object.fromEntries(q.parameters.flatMap((p) => (p.value === undefined ? [] : [[p.name, p.value]])));
}

/** The query body of dashboard-core's `run_query`: no connection, no values. */
export function queryBody(q: Pick<BoardQuery, "kind" | "statement" | "path" | "rows" | "paging" | "parameters" | "title">) {
  return {
    kind: q.kind,
    ...(takesStatement(q.kind) ? { statement: q.statement ?? "" } : { path: q.path ?? "", ...(q.rows ? { rows: q.rows } : {}), ...(q.paging ? { paging: q.paging } : {}) }),
    parameters: q.parameters.map((p) => ({ name: p.name, type: p.type, ...(p.required ? { required: true } : {}) })),
    ...(q.title?.trim() ? { title: q.title.trim() } : {}),
  };
}

const bindings = new WeakMap<BoardDoc, Map<string, string[]>>();

const isSource = (n: BoardNode | undefined) => isQueryNode(n) || isFilterNode(n);
const takesInput = (n: BoardNode | undefined) => isLive(n) || isFilterNode(n);

/** A map view: the one kind that takes several inputs, each after the first a layer. */
export const isMapNode = (n: BoardNode | undefined): n is LiveNode => isLive(n) && n.view.kind === "map";

/** Nodes whose every input carries rows: a map (first input and layers) and a step. */
const takesMany = (n: BoardNode | undefined) => isMapNode(n) || isStepNode(n);

/** Prep flows, in the edge's direction only: query node -> source, source or step -> step or table. */
function prepFlow(a: BoardNode, b: BoardNode): boolean {
  if (isQueryNode(a)) return isSourceNode(b);
  return (isSourceNode(a) || isStepNode(a)) && (isStepNode(b) || isTableNode(b));
}

/**
 * For an edge between `a` (from) and `b` (to): [upstream, downstream] when it carries rows. A query
 * node feeds a filter or a view in either direction; a filter feeds a view in either direction and
 * another filter in the edge's direction; prep nodes as `prepFlow` says.
 */
function flowOf(a: BoardNode | undefined, b: BoardNode | undefined): [BoardNode, BoardNode] | null {
  if (!a || !b) return null;
  if (isPrepNode(b)) return prepFlow(a, b) ? [a, b] : null;
  if (isQueryNode(a) && takesInput(b)) return [a, b];
  if (isQueryNode(b) && takesInput(a)) return [b, a];
  if (isFilterNode(a) && takesInput(b)) return [a, b];
  if (isFilterNode(b) && isLive(a)) return [b, a];
  return null;
}

/** Node id -> ids of the query or filter nodes with an edge into it, in edge order. */
function upstreamOf(doc: BoardDoc): Map<string, string[]> {
  let m = bindings.get(doc);
  if (m) return m;
  m = new Map();
  for (const e of Object.values(doc.edges)) {
    const f = flowOf(doc.nodes[e.from], doc.nodes[e.to]);
    if (!f) continue;
    const list = m.get(f[1].id);
    if (!list) m.set(f[1].id, [f[0].id]);
    else if (!list.includes(f[0].id)) list.push(f[0].id);
  }
  bindings.set(doc, m);
  return m;
}

/** Source node ids a map's spec keeps a layer config for. */
export function layerSources(n: BoardNode | undefined): Set<string> {
  const layers = isMapNode(n) ? (n.view.spec as { layers?: unknown }).layers : undefined;
  if (!Array.isArray(layers)) return new Set();
  return new Set(layers.flatMap((l) => (l && typeof l === "object" && typeof (l as { source?: unknown }).source === "string" ? [(l as { source: string }).source] : [])));
}

/** The input a node shows: for a map, its first input without a layer config; for other nodes, the newest. */
function primaryOf(doc: BoardDoc, id: string, ups: readonly string[]): string | undefined {
  const n = doc.nodes[id];
  if (!isMapNode(n)) return ups.at(-1);
  const layers = layerSources(n);
  return ups.find((u) => !layers.has(u));
}

/** The upstream and downstream ends of an edge that carries rows, or null. */
export function edgeFlow(doc: BoardDoc, edgeId: string): { from: BoardNode; to: BoardNode } | null {
  const e = doc.edges[edgeId];
  const f = e ? flowOf(doc.nodes[e.from], doc.nodes[e.to]) : null;
  if (!f) return null;
  const ups = upstreamOf(doc).get(f[1].id) ?? [];
  const live = takesMany(f[1]) ? ups.includes(f[0].id) : primaryOf(doc, f[1].id, ups) === f[0].id;
  return live ? { from: f[0], to: f[1] } : null;
}

/** The query or filter node that feeds a view or filter node directly; a map's first input. */
export function inputOf(doc: BoardDoc, id: string): QueryNode | FilterNode | undefined {
  const ups = upstreamOf(doc).get(id);
  const up = ups ? primaryOf(doc, id, ups) : undefined;
  const n = up ? doc.nodes[up] : undefined;
  return isQueryNode(n) || isFilterNode(n) ? n : undefined;
}

/** The inputs of map `id` after its first, each a data layer, in edge order. */
export function layerInputsOf(doc: BoardDoc, id: string): (QueryNode | FilterNode)[] {
  const n = doc.nodes[id];
  if (!isMapNode(n)) return [];
  const ups = upstreamOf(doc).get(id) ?? [];
  const primary = primaryOf(doc, id, ups);
  return ups.filter((u) => u !== primary).map((u) => doc.nodes[u]).filter((u): u is QueryNode | FilterNode => isQueryNode(u) || isFilterNode(u));
}

/** Filter nodes between a node and its query node, nearest the query first; the node itself when it is a filter. */
export function filtersAbove(doc: BoardDoc, id: string): FilterNode[] {
  const out: FilterNode[] = [];
  const seen = new Set<string>();
  let n: BoardNode | undefined = doc.nodes[id];
  while (n && !seen.has(n.id)) {
    seen.add(n.id);
    if (isFilterNode(n)) out.unshift(n);
    if (isQueryNode(n)) return out;
    n = inputOf(doc, n.id);
  }
  return out;
}

/** The query node that feeds a view or filter node, through any filters. */
export function sourceOf(doc: BoardDoc, viewId: string): QueryNode | undefined {
  const seen = new Set<string>([viewId]);
  let n = inputOf(doc, viewId);
  while (isFilterNode(n) && !seen.has(n.id)) {
    seen.add(n.id);
    n = inputOf(doc, n.id);
  }
  return isQueryNode(n) ? n : undefined;
}

/** The query a node shows, through its query node and filters. */
export function queryIdOf(doc: BoardDoc, n: BoardNode): string | undefined {
  if (isQueryNode(n)) return n.queryId;
  return takesInput(n) ? sourceOf(doc, n.id)?.queryId : undefined;
}

/** Every query a node shows: a map's layers' too. */
export function queryIdsOf(doc: BoardDoc, n: BoardNode): string[] {
  const first = queryIdOf(doc, n);
  const out = first ? [first] : [];
  for (const l of layerInputsOf(doc, n.id)) {
    const q = queryIdOf(doc, l);
    if (q && !out.includes(q)) out.push(q);
  }
  return out;
}

/** Nodes fed directly by a query or filter node, maps it feeds as a layer included. */
export function outputsOf(doc: BoardDoc, id: string): BoardNode[] {
  const out: BoardNode[] = [];
  for (const [down, ups] of upstreamOf(doc)) {
    const node = doc.nodes[down];
    if (!node || !ups.includes(id)) continue;
    if (takesMany(node) || primaryOf(doc, down, ups) === id) out.push(node);
  }
  return out;
}

/** Views a query or filter node feeds, directly or through filters. */
export function viewsOf(doc: BoardDoc, nodeId: string): LiveNode[] {
  const out: LiveNode[] = [];
  const seen = new Set<string>([nodeId]);
  const walk = (id: string) => {
    for (const n of outputsOf(doc, id)) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      if (isLive(n)) out.push(n);
      else walk(n.id);
    }
  };
  walk(nodeId);
  return out;
}

export function queryNodeOf(doc: BoardDoc, queryId: string): QueryNode | undefined {
  return Object.values(doc.nodes).find((n): n is QueryNode => isQueryNode(n) && n.queryId === queryId);
}

/**
 * After an edge was added: when it carries rows into a view, a filter or a source, that node keeps it as
 * its only input. A map keeps its other inputs; the new one becomes a layer when the map has a first input.
 * Steps keep all their inputs; a table with two inputs is left for validation to report.
 */
export function keepOneSource(draft: BoardDoc, edgeId: string) {
  const e = draft.edges[edgeId];
  const f = e ? flowOf(draft.nodes[e.from], draft.nodes[e.to]) : null;
  if (!f) return;
  const down = f[1].id;
  if (takesMany(f[1]) || isTableNode(f[1])) return;
  for (const [id, other] of Object.entries(draft.edges)) {
    if (id === edgeId || (other.from !== down && other.to !== down)) continue;
    const g = flowOf(draft.nodes[other.from], draft.nodes[other.to]);
    if (g?.[1].id === down && isSource(g[0])) delete draft.edges[id];
  }
}

/** After an edge into a map was added: a config for its source when the map already had a first input, so it stays a layer. */
export function adoptLayer(draft: BoardDoc, edgeId: string) {
  const e = draft.edges[edgeId];
  const f = e ? flowOf(draft.nodes[e.from], draft.nodes[e.to]) : null;
  if (!f || !isMapNode(f[1])) return;
  const map = f[1];
  const source = f[0].id;
  const layers = layerSources(map);
  if (layers.has(source)) return;
  const others = Object.values(draft.edges).some((o) => {
    if (o.id === edgeId) return false;
    const g = flowOf(draft.nodes[o.from], draft.nodes[o.to]);
    return !!g && g[1].id === map.id && g[0].id !== source && !layers.has(g[0].id);
  });
  if (!others) return;
  const spec = map.view.spec as { layers?: unknown[] };
  if ((spec.layers?.length ?? 0) >= MAX_LAYERS) return;
  map.view = { ...map.view, spec: { ...spec, layers: [...(spec.layers ?? []), { source }] } };
}

/** Drops layer configs of maps whose source no longer feeds them; returns how many maps changed. */
export function pruneLayers(draft: BoardDoc): number {
  let maps: LiveNode[] | null = null;
  for (const n of Object.values(draft.nodes)) {
    if (!isMapNode(n)) continue;
    const layers = (n.view.spec as { layers?: unknown }).layers;
    if (!Array.isArray(layers) || !layers.length) continue;
    maps ??= [];
    maps.push(n);
  }
  if (!maps) return 0;
  const ups = new Map<string, Set<string>>();
  for (const e of Object.values(draft.edges)) {
    const f = flowOf(draft.nodes[e.from], draft.nodes[e.to]);
    if (!f || !isMapNode(f[1])) continue;
    const set = ups.get(f[1].id) ?? new Set();
    set.add(f[0].id);
    ups.set(f[1].id, set);
  }
  let changed = 0;
  for (const n of maps) {
    const layers = (n.view.spec as { layers: { source?: unknown }[] }).layers;
    const kept = layers.filter((l) => typeof l?.source === "string" && ups.get(n.id)?.has(l.source));
    if (kept.length === layers.length) continue;
    n.view = { ...n.view, spec: { ...n.view.spec, layers: kept } };
    changed++;
  }
  return changed;
}

/** Moves map layer configs keyed by `from` to `to`, when a node takes its place as the input. */
export function renameLayerSource(draft: BoardDoc, mapId: string, from: string, to: string) {
  const n = draft.nodes[mapId];
  if (!isMapNode(n)) return;
  const layers = (n.view.spec as { layers?: { source?: unknown }[] }).layers;
  if (!Array.isArray(layers) || !layers.some((l) => l?.source === from)) return;
  n.view = { ...n.view, spec: { ...n.view.spec, layers: layers.map((l) => (l?.source === from ? { ...l, source: to } : l)) } };
}

/** Query and prep nodes open and fold; folded they keep a fixed size. */
export const isFoldable = (n: BoardNode | undefined): boolean => n?.kind === "query" || isPrepNode(n);

export const isExpanded = (n: BoardNode) => isFoldable(n) && n.spec.expanded === true;

/** The fixed size of a folded node and the default size of an open one. */
export function foldSizes(n: BoardNode): { folded: { w: number; h: number }; open: { w: number; h: number } } {
  return isPrepNode(n) ? { folded: PREP_SIZE[n.kind], open: SHEET } : { folded: PILL, open: OPEN };
}

/** Opens or folds a query or prep node, keeping the size it had open. */
export function setExpanded(n: BoardNode, open: boolean) {
  if (isExpanded(n) === open) return;
  const sizes = foldSizes(n);
  if (open) {
    const size = n.spec.openSize as { w?: number; h?: number } | undefined;
    n.w = typeof size?.w === "number" ? size.w : sizes.open.w;
    n.h = typeof size?.h === "number" ? size.h : sizes.open.h;
  } else {
    n.spec.openSize = { w: n.w, h: n.h };
    n.w = sizes.folded.w;
    n.h = sizes.folded.h;
  }
  n.spec.expanded = open;
}

export function emptyQuery(connectionId: string, kind: QueryKind): BoardQuery {
  return { connectionId, kind, ...(takesStatement(kind) ? { statement: "" } : { path: "" }), parameters: [], refresh: { everySeconds: DEFAULT_REFRESH_S } };
}

export function queryNode(queryId: string, x: number, y: number, z: number, expanded: boolean): QueryNode {
  const size = expanded ? OPEN : PILL;
  return { id: newId("n"), kind: "query", x: Math.round(x), y: Math.round(y), w: size.w, h: size.h, z, spec: { expanded }, queryId };
}

export function viewNode(view: LiveView, x: number, y: number, w: number, h: number, z: number): LiveNode {
  return { id: newId("n"), kind: "live", x: Math.round(x), y: Math.round(y), w, h, z, spec: {}, view };
}

/** Where a new view of `source` goes: right of it, below its other views. */
export function nextViewSpot(doc: BoardDoc, source: BoardNode, size: { w: number; h: number }) {
  const views = viewsOf(doc, source.id);
  const x = source.x + source.w + VIEW_GAP;
  const y = views.length ? Math.max(...views.map((v) => v.y + v.h)) + 40 : source.y;
  return { x, y, ...size };
}

/** Connection ids the board's queries use, with how many queries use each. */
export function connectionUse(doc: BoardDoc): Map<string, number> {
  const out = new Map<string, number>();
  for (const q of Object.values(doc.queries)) out.set(q.connectionId, (out.get(q.connectionId) ?? 0) + 1);
  return out;
}

/** Points every query on `from` to `to`; returns how many changed. */
export function remapConnection(draft: BoardDoc, from: string, to: string): number {
  let n = 0;
  for (const q of Object.values(draft.queries)) {
    if (q.connectionId === from && from !== to) {
      q.connectionId = to;
      n++;
    }
  }
  return n;
}

export interface StoredOperation {
  id: string;
  kind: QueryKind;
  name: string;
  statement?: string;
  path?: string;
  parameters: { name: string; type: BoardQuery["parameters"][number]["type"]; required?: boolean; const?: ParameterValue }[];
}

/** A stored operation as a query's text and parameters; consts become fixed values. */
export function fromOperation(op: StoredOperation, values: Record<string, ParameterValue> = {}): Pick<BoardQuery, "kind" | "statement" | "path" | "parameters" | "title"> {
  return {
    kind: op.kind,
    ...(takesStatement(op.kind) ? { statement: op.statement ?? "" } : { path: op.path ?? "" }),
    parameters: op.parameters.map((p) => {
      const value = p.const ?? values[p.name];
      return { name: p.name, type: p.type, ...(p.required || p.const !== undefined ? { required: true } : {}), ...(value === undefined ? {} : { value }) };
    }),
    title: op.name,
  };
}

function withKind(q: BoardQuery, kind: QueryKind): BoardQuery {
  const { statement: _s, path: _p, ...rest } = q;
  return { ...rest, kind, ...(takesStatement(kind) ? { statement: "" } : { path: "" }) };
}

export interface Catalog {
  /** `kind` is the operation kind of the connection's type. */
  connections(): Promise<{ id: string; kind?: QueryKind }[]>;
  operations(connectionId: string): Promise<StoredOperation[]>;
}

/**
 * Copies the stored operation of each v4 query into it. A query whose
 * connection or operation does not exist here stays undefined; one whose
 * operations could not be read keeps `legacy` and is tried on the next open.
 */
export async function resolveLegacy(doc: BoardDoc, catalog: Catalog): Promise<BoardDoc> {
  const pending = Object.entries(doc.queries).filter(([, q]) => q.legacy);
  if (!pending.length) return doc;
  let known: Map<string, QueryKind | undefined>;
  try {
    known = new Map((await catalog.connections()).map((c) => [c.id, c.kind]));
  } catch {
    return doc;
  }
  const lists = new Map<string, Promise<StoredOperation[] | null>>();
  const opsOf = (connectionId: string) => {
    let list = lists.get(connectionId);
    if (!list) {
      list = catalog.operations(connectionId).catch(() => null);
      lists.set(connectionId, list);
    }
    return list;
  };
  // Each query reads only its own connection's list, so the reads run together.
  const resolved = await Promise.all(
    pending.map(async ([id, q]): Promise<[string, BoardQuery | null]> => {
      const { legacy, ...rest } = q;
      if (!known.has(q.connectionId)) return [id, rest];
      const ops = await opsOf(q.connectionId);
      if (!ops) return [id, null];
      const op = ops.find((o) => o.id === legacy!.operationId);
      return [id, op ? { ...rest, ...fromOperation(op, valuesOf(q)) } : withKind(rest, known.get(q.connectionId) ?? rest.kind)];
    }),
  );
  const queries = { ...doc.queries };
  for (const [id, q] of resolved) if (q) queries[id] = q;
  return { ...doc, queries };
}
