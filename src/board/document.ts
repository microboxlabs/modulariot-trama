export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type ParameterValue = string | number | boolean;

/** A stored operation the board reads, by reference only: no URL, SQL or secret. */
export interface BoardQuery {
  connectionId: string;
  operationId: string;
  parameters: Record<string, ParameterValue>;
  refresh: { everySeconds: number };
}

export interface LiveView {
  kind: string;
  spec: Record<string, unknown>;
}

export interface BoardNode extends Rect {
  id: string;
  /** "note" or "live". */
  kind: string;
  z: number;
  spec: Record<string, unknown>;
  /** Live nodes: the query in `BoardDoc.queries` they show. */
  queryId?: string;
  view?: LiveView;
}

export type LiveNode = BoardNode & { kind: "live"; queryId: string; view: LiveView };

export const isLive = (n: BoardNode | undefined): n is LiveNode =>
  !!n && n.kind === "live" && typeof n.queryId === "string" && !!n.view;

/** Same reference, same key: nodes and boards that read the same rows share one run. */
export function queryKey(q: Pick<BoardQuery, "connectionId" | "operationId" | "parameters">): string {
  const params = Object.keys(q.parameters).sort((a, b) => a.localeCompare(b)).map((k) => [k, q.parameters[k]]);
  return JSON.stringify([q.connectionId, q.operationId, params]);
}

export const MIN_REFRESH_S = 10;
export const MAX_REFRESH_S = 86_400;
export const DEFAULT_REFRESH_S = 30;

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
  version: 4;
  id: string;
  title: string;
  nodes: Record<string, BoardNode>;
  edges: Record<string, BoardEdge>;
  frames: Record<string, BoardFrame>;
  queries: Record<string, BoardQuery>;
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
    version: 4,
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

export const BOARD_VERSION = 4;

type V3Node = BoardNode & { binding?: { connection: string; operation: string; params?: Record<string, unknown> } };

/** v3 had no queries; a node's unused `binding` becomes a query so nothing is lost. */
function fromV3(doc: Omit<BoardDoc, "version" | "queries"> & { nodes?: Record<string, V3Node> }): BoardDoc {
  const queries: Record<string, BoardQuery> = {};
  const nodes: Record<string, BoardNode> = {};
  for (const [id, raw] of Object.entries(doc.nodes ?? {})) {
    const { binding, ...node } = raw;
    nodes[id] = node;
    if (binding && typeof binding.connection === "string" && typeof binding.operation === "string") {
      const parameters = Object.fromEntries(
        Object.entries(binding.params ?? {}).filter((e): e is [string, ParameterValue] => ["string", "number", "boolean"].includes(typeof e[1])),
      );
      queries[`q_${id}`] = { connectionId: binding.connection, operationId: binding.operation, parameters, refresh: { everySeconds: DEFAULT_REFRESH_S } };
    }
  }
  return { ...doc, version: 4, nodes, queries } as BoardDoc;
}

export function parseBoard(text: string): BoardDoc {
  const raw = JSON.parse(text) as Omit<Partial<BoardDoc>, "version"> & { version?: number };
  if (raw.format !== "miot-board" || !raw.id || (raw.version !== 3 && raw.version !== BOARD_VERSION)) {
    throw new Error(`El archivo no es una pizarra miot-board v3 o v${BOARD_VERSION}`);
  }
  const base = { ...raw, nodes: raw.nodes ?? {}, edges: raw.edges ?? {}, frames: raw.frames ?? {} } as BoardDoc;
  return raw.version === 3 ? fromV3(base) : { ...base, queries: raw.queries ?? {} };
}

/** Removes queries no node shows any more. */
export function dropUnusedQueries(draft: BoardDoc) {
  const used = new Set(Object.values(draft.nodes).map((n) => n.queryId));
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
