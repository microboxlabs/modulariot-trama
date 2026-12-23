export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ParameterValue = string | number | boolean;
export type ParameterType = "string" | "number" | "boolean";
export type QueryKind = "SQL" | "HTTP_GET" | "ODATA" | "SOQL" | "ODOO";

/** Every kind but HTTP_GET keeps its text in `statement`. */
export const takesStatement = (kind: QueryKind): boolean => kind !== "HTTP_GET";

/** A declared parameter of a query and the value the board binds to it. */
export interface QueryParameter {
  name: string;
  type: ParameterType;
  required?: boolean;
  value?: ParameterValue;
}

/**
 * HTTP_GET on the ModularIoT connection: one run reads pages `first`, `first + 1`, … with `page` and `size`
 * query parameters until a page has fewer than `pageSize` rows. At most MAX_PAGES pages; the rows and
 * bytes of all pages count against the run's limits.
 */
export interface QueryPaging {
  page: string;
  size: string;
  pageSize: number;
  first?: number;
}

export const MAX_PAGES = 10;

/** A query the board keeps with its own text. The connection is only a reference; no URL, credential or secret. */
export interface BoardQuery {
  connectionId: string;
  kind: QueryKind;
  /** SQL, ODATA, SOQL and ODOO. */
  statement?: string;
  /** HTTP_GET only, relative to the connection URL. */
  path?: string;
  /** HTTP_GET only: dot path to the rows in the answer. */
  rows?: string;
  paging?: QueryPaging;
  parameters: QueryParameter[];
  /** `timeoutSeconds`: the time limit of one run, DEFAULT_TIMEOUT_S when absent. */
  refresh: { everySeconds: number; timeoutSeconds?: number };
  title?: string;
  paused?: boolean;
  /** A v4 query whose stored operation has not been copied in yet. */
  legacy?: { operationId: string };
}

export interface LiveView {
  kind: string;
  spec: Record<string, unknown>;
}

export interface BoardNode extends Rect {
  id: string;
  /** "note", "query" or "live" (a view of a query node). */
  kind: string;
  z: number;
  spec: Record<string, unknown>;
  /** Query nodes: the query in `BoardDoc.queries` they hold. */
  queryId?: string;
  /** Live nodes: how they show the rows of the query node connected to them. */
  view?: LiveView;
}

export type LiveNode = BoardNode & { kind: "live"; view: LiveView };
export type QueryNode = BoardNode & { kind: "query"; queryId: string };

export const isLive = (n: BoardNode | undefined): n is LiveNode => !!n && n.kind === "live" && !!n.view;
export const isQueryNode = (n: BoardNode | undefined): n is QueryNode => !!n && n.kind === "query" && typeof n.queryId === "string";

/** The statement or path. */
export const queryText = (q: Pick<BoardQuery, "kind" | "statement" | "path">): string => (takesStatement(q.kind) ? q.statement : q.path) ?? "";

/** The connection whose queries read the active ModularIoT organisation; their keys name it. */
export const ORGANIZATION_SCOPED = "modulariot";
/** The connection whose queries read the tables of the open project; their keys name it. */
export const PROJECT_SCOPED = "proyecto";

/**
 * Same connection, text and parameters (in binding order), same key: one run serves every node and board that has it.
 * A query on the ModularIoT connection also names `organization`, and one on the project data names `project`.
 */
export function queryKey(q: Pick<BoardQuery, "connectionId" | "kind" | "statement" | "path" | "parameters"> & Partial<BoardQuery>, organization: string | null = null, project: string | null = null): string {
  const params = q.parameters.map((p) => [p.name, p.type, !!p.required, p.value ?? null]);
  const key: unknown[] = [q.connectionId, q.kind, queryText(q).trim(), params];
  if (q.rows) key.push({ rows: q.rows });
  if (q.paging) key.push({ paging: q.paging });
  if (q.connectionId === ORGANIZATION_SCOPED) key.push({ org: organization });
  if (q.connectionId === PROJECT_SCOPED) key.push({ project });
  return JSON.stringify(key);
}

export const MIN_REFRESH_S = 10;
export const MAX_REFRESH_S = 86_400;
export const DEFAULT_REFRESH_S = 30;
export const MIN_TIMEOUT_S = 5;
export const MAX_TIMEOUT_S = 120;
export const DEFAULT_TIMEOUT_S = 20;

export const timeoutOf = (q: Pick<BoardQuery, "refresh">): number => q.refresh.timeoutSeconds ?? DEFAULT_TIMEOUT_S;

export interface BoardEdge {
  id: string;
  from: string;
  to: string;
}

export interface BoardFrame extends Rect {
  id: string;
  title: string;
}

export interface BoardDoc {
  format: "miot-board";
  version: 5;
  id: string;
  title: string;
  nodes: Record<string, BoardNode>;
  edges: Record<string, BoardEdge>;
  frames: Record<string, BoardFrame>;
  queries: Record<string, BoardQuery>;
  /** The colour palette of its views; absent for the project's. A live node's own goes in its `spec.palette`. */
  palette?: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
}

export interface BoardSummary {
  id: string;
  title: string;
  updatedAt: string;
  nodeCount: number;
  archivedAt?: string;
}

export const newId = (prefix: string) =>
  `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

export function emptyBoard(title = "Sin título"): BoardDoc {
  const now = new Date().toISOString();
  return {
    format: "miot-board",
    version: 5,
    id: newId("b"),
    title,
    nodes: {},
    edges: {},
    frames: {},
    queries: {},
    createdAt: now,
    updatedAt: now,
  };
}

export function summarize(doc: BoardDoc): BoardSummary {
  return {
    id: doc.id,
    title: doc.title,
    updatedAt: doc.updatedAt,
    nodeCount: Object.keys(doc.nodes).length,
    ...(doc.archivedAt ? { archivedAt: doc.archivedAt } : {}),
  };
}

export const isActiveBoard = (board: { archivedAt?: string }) => !board.archivedAt;

export const BOARD_VERSION = 5;

type V4Query = { connectionId: string; operationId: string; parameters?: Record<string, unknown>; refresh?: { everySeconds?: number } };
type OldNode = BoardNode & { binding?: { connection: string; operation: string; params?: Record<string, unknown> } };
type OldDoc = Omit<BoardDoc, "version" | "queries"> & { nodes: Record<string, OldNode>; queries?: Record<string, V4Query> };

const isValue = (v: unknown): v is ParameterValue => ["string", "number", "boolean"].includes(typeof v);

/** v3 kept an unused `binding` on a node; v4 made it a query. */
function v3Queries(nodes: Record<string, OldNode>): Record<string, V4Query> {
  const out: Record<string, V4Query> = {};
  for (const [id, n] of Object.entries(nodes)) {
    const b = n.binding;
    delete n.binding;
    if (b && typeof b.connection === "string" && typeof b.operation === "string") {
      out[`q_${id}`] = { connectionId: b.connection, operationId: b.operation, parameters: b.params ?? {} };
    }
  }
  return out;
}

/** A v4 query keeps its values; the operation's text and declarations come in with `resolveLegacy`. */
function fromV4Query(q: V4Query): BoardQuery {
  const parameters = Object.entries(q.parameters ?? {})
    .filter((e): e is [string, ParameterValue] => isValue(e[1]))
    .map(([name, value]) => ({ name, type: typeof value as ParameterType, value }));
  const every = q.refresh?.everySeconds;
  return {
    connectionId: q.connectionId,
    kind: "SQL",
    statement: "",
    parameters,
    refresh: { everySeconds: typeof every === "number" ? every : DEFAULT_REFRESH_S },
    legacy: { operationId: q.operationId },
  };
}

export const PILL = { w: 280, h: 56 };
export const OPEN = { w: 480, h: 540 };
export const VIEW_GAP = 80;

/**
 * v4 live nodes named a query; v5 puts each query in a query node, left of
 * the first node that showed it, with an edge to every node that showed it.
 */
function fromOld(doc: OldDoc, queries: Record<string, V4Query>): BoardDoc {
  const nodes: Record<string, BoardNode> = {};
  const edges = { ...doc.edges };
  const users = new Map<string, BoardNode[]>();
  for (const [id, raw] of Object.entries(doc.nodes)) {
    const { queryId, ...node } = raw;
    nodes[id] = node;
    if (typeof queryId === "string" && raw.kind === "live") users.set(queryId, [...(users.get(queryId) ?? []), node]);
  }
  let z = Object.values(nodes).reduce((m, n) => Math.max(m, n.z), 0);
  const out: Record<string, BoardQuery> = {};
  for (const [qid, q] of Object.entries(queries)) {
    if (typeof q?.connectionId !== "string" || typeof q.operationId !== "string") continue;
    out[qid] = fromV4Query(q);
    const shown = users.get(qid) ?? [];
    const anchor = shown[0] ?? nodes[qid.slice(2)];
    const id = `n_${qid}`;
    nodes[id] = {
      id,
      kind: "query",
      x: Math.round((anchor?.x ?? 0) - PILL.w - VIEW_GAP),
      y: Math.round(anchor ? anchor.y + Math.min(anchor.h, 120) / 2 - PILL.h / 2 : 0),
      w: PILL.w,
      h: PILL.h,
      z: ++z,
      spec: { expanded: false },
      queryId: qid,
    };
    for (const v of shown) {
      const eid = `e_${qid}_${v.id}`;
      edges[eid] = { id: eid, from: id, to: v.id };
    }
  }
  return { ...doc, version: BOARD_VERSION, nodes, edges, queries: out };
}

export function parseBoard(text: string): BoardDoc {
  const raw = JSON.parse(text) as Omit<Partial<BoardDoc>, "version"> & { version?: number };
  if (raw.format !== "miot-board" || !raw.id || ![3, 4, BOARD_VERSION].includes(raw.version ?? 0)) {
    throw new Error(`El archivo no es una pizarra miot-board v3 a v${BOARD_VERSION}`);
  }
  const base = { ...raw, nodes: raw.nodes ?? {}, edges: raw.edges ?? {}, frames: raw.frames ?? {} };
  if (raw.version === BOARD_VERSION) return { ...base, queries: raw.queries ?? {} } as BoardDoc;
  const old = base as unknown as OldDoc;
  const queries = raw.version === 3 ? v3Queries(old.nodes) : (old.queries ?? {});
  return fromOld(old, queries);
}

/** Removes queries no query node holds any more. */
export function dropUnusedQueries(draft: BoardDoc) {
  const used = new Set(Object.values(draft.nodes).filter(isQueryNode).map((n) => n.queryId));
  for (const id of Object.keys(draft.queries)) if (!used.has(id)) delete draft.queries[id];
}

export function topZ(doc: BoardDoc): number {
  let z = 0;
  for (const n of Object.values(doc.nodes)) if (n.z > z) z = n.z;
  return z;
}

export function noteNode(cx: number, cy: number, z: number): BoardNode {
  const w = 220;
  const h = 140;
  return {
    id: newId("n"),
    kind: "note",
    x: Math.round(cx - w / 2),
    y: Math.round(cy - h / 2),
    w,
    h,
    z,
    spec: { text: "" },
  };
}
