export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface NodeBinding {
  connection: string;
  operation: string;
  params?: Record<string, unknown>;
}

export interface BoardNode extends Rect {
  id: string;
  kind: string;
  z: number;
  spec: Record<string, unknown>;
  binding?: NodeBinding;
}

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
  version: 3;
  id: string;
  title: string;
  nodes: Record<string, BoardNode>;
  edges: Record<string, BoardEdge>;
  frames: Record<string, BoardFrame>;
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
    version: 3,
    id: newId("b"),
    title,
    nodes: {},
    edges: {},
    frames: {},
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

export function parseBoard(text: string): BoardDoc {
  const doc = JSON.parse(text) as Partial<BoardDoc>;
  if (doc.format !== "miot-board" || doc.version !== 3 || !doc.id) {
    throw new Error("El archivo no es una pizarra miot-board v3");
  }
  return {
    ...(doc as BoardDoc),
    nodes: doc.nodes ?? {},
    edges: doc.edges ?? {},
    frames: doc.frames ?? {},
  };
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
