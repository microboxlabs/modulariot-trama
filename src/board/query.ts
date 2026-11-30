import { isFilterNode, type FilterNode } from "./filter";
import {
  DEFAULT_REFRESH_S,
  isLive,
  isQueryNode,
  newId,
  OPEN,
  PILL,
  queryText,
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
export function queryBody(q: Pick<BoardQuery, "kind" | "statement" | "path" | "rows" | "parameters" | "title">) {
  return {
    kind: q.kind,
    ...(q.kind === "SQL" ? { statement: q.statement ?? "" } : { path: q.path ?? "", ...(q.rows ? { rows: q.rows } : {}) }),
    parameters: q.parameters.map((p) => ({ name: p.name, type: p.type, ...(p.required ? { required: true } : {}) })),
    ...(q.title?.trim() ? { title: q.title.trim() } : {}),
  };
}

const bindings = new WeakMap<BoardDoc, Map<string, string>>();

const isSource = (n: BoardNode | undefined) => isQueryNode(n) || isFilterNode(n);
const takesInput = (n: BoardNode | undefined) => isLive(n) || isFilterNode(n);

/**
 * For an edge between `a` (from) and `b` (to): [upstream, downstream] when it carries rows. A query
 * node feeds a filter or a view in either direction; a filter feeds a view in either direction and
 * another filter in the edge's direction.
 */
function flowOf(a: BoardNode | undefined, b: BoardNode | undefined): [BoardNode, BoardNode] | null {
  if (!a || !b) return null;
  if (isQueryNode(a) && takesInput(b)) return [a, b];
  if (isQueryNode(b) && takesInput(a)) return [b, a];
  if (isFilterNode(a) && takesInput(b)) return [a, b];
  if (isFilterNode(b) && isLive(a)) return [b, a];
  return null;
}

/** Node id -> id of the query or filter node that feeds it. */
function bindingsOf(doc: BoardDoc): Map<string, string> {
  let m = bindings.get(doc);
  if (m) return m;
  m = new Map();
  for (const e of Object.values(doc.edges)) {
    const f = flowOf(doc.nodes[e.from], doc.nodes[e.to]);
    if (f) m.set(f[1].id, f[0].id);
  }
  bindings.set(doc, m);
  return m;
}

/** The upstream and downstream ends of an edge that carries rows, or null. */
export function edgeFlow(doc: BoardDoc, edgeId: string): { from: BoardNode; to: BoardNode } | null {
  const e = doc.edges[edgeId];
  const f = e ? flowOf(doc.nodes[e.from], doc.nodes[e.to]) : null;
  return f && bindingsOf(doc).get(f[1].id) === f[0].id ? { from: f[0], to: f[1] } : null;
}

/** The query or filter node that feeds a view or filter node directly. */
export function inputOf(doc: BoardDoc, id: string): QueryNode | FilterNode | undefined {
  const up = bindingsOf(doc).get(id);
  const n = up ? doc.nodes[up] : undefined;
  return isQueryNode(n) || isFilterNode(n) ? n : undefined;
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

/** Nodes fed directly by a query or filter node. */
export function outputsOf(doc: BoardDoc, id: string): BoardNode[] {
  const out: BoardNode[] = [];
  for (const [down, up] of bindingsOf(doc)) if (up === id && doc.nodes[down]) out.push(doc.nodes[down]);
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
 * After an edge was added: when it carries rows into a view or a filter, that node keeps it as its
 * only input.
 */
export function keepOneSource(draft: BoardDoc, edgeId: string) {
  const e = draft.edges[edgeId];
  const f = e ? flowOf(draft.nodes[e.from], draft.nodes[e.to]) : null;
  if (!f) return;
  const down = f[1].id;
  for (const [id, other] of Object.entries(draft.edges)) {
    if (id === edgeId || (other.from !== down && other.to !== down)) continue;
    const g = flowOf(draft.nodes[other.from], draft.nodes[other.to]);
    if (g && g[1].id === down && isSource(g[0])) delete draft.edges[id];
  }
}

export const isExpanded = (n: BoardNode) => n.kind === "query" && n.spec.expanded === true;

/** Opens or folds a query node, keeping the size it had open. */
export function setExpanded(n: BoardNode, open: boolean) {
  if (isExpanded(n) === open) return;
  if (open) {
    const size = n.spec.openSize as { w?: number; h?: number } | undefined;
    n.w = typeof size?.w === "number" ? size.w : OPEN.w;
    n.h = typeof size?.h === "number" ? size.h : OPEN.h;
  } else {
    n.spec.openSize = { w: n.w, h: n.h };
    n.w = PILL.w;
    n.h = PILL.h;
  }
  n.spec.expanded = open;
}

export function emptyQuery(connectionId: string, kind: QueryKind): BoardQuery {
  return { connectionId, kind, ...(kind === "SQL" ? { statement: "" } : { path: "" }), parameters: [], refresh: { everySeconds: DEFAULT_REFRESH_S } };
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
    ...(op.kind === "SQL" ? { statement: op.statement ?? "" } : { path: op.path ?? "" }),
    parameters: op.parameters.map((p) => {
      const value = p.const ?? values[p.name];
      return { name: p.name, type: p.type, ...(p.required || p.const !== undefined ? { required: true } : {}), ...(value === undefined ? {} : { value }) };
    }),
    title: op.name,
  };
}

function withKind(q: BoardQuery, kind: QueryKind): BoardQuery {
  const { statement: _s, path: _p, ...rest } = q;
  return { ...rest, kind, ...(kind === "SQL" ? { statement: "" } : { path: "" }) };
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
