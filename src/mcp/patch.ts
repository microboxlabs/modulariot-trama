import { newId as defaultNewId, topZ, type BoardDoc, type BoardEdge, type BoardNode } from "../board/document";
import { MIN_H, MIN_W } from "../board/geometry";

export const MAX_OPS = 200;
export const MAX_SIZE = 4000;
export const MAX_COORD = 1_000_000;
export const MAX_TEXT = 20_000;
export const MAX_TITLE = 200;
export const NOTE_W = 220;
export const NOTE_H = 140;

export interface Problem {
  index: number;
  code: string;
  message: string;
}

type Resolved =
  | { op: "add_node"; node: Omit<BoardNode, "z"> }
  | { op: "update_node"; id: string; fields: Partial<Pick<BoardNode, "x" | "y" | "w" | "h">>; text?: string }
  | { op: "remove_node"; id: string }
  | { op: "add_edge"; edge: BoardEdge }
  | { op: "remove_edge"; id: string }
  | { op: "set_title"; title: string };

export interface Plan {
  steps: Resolved[];
  /** ref name -> id assigned to it. */
  created: Record<string, string>;
}

const FIELDS: Record<string, string[]> = {
  add_node: ["op", "ref", "kind", "x", "y", "w", "h", "text"],
  update_node: ["op", "id", "x", "y", "w", "h", "text"],
  remove_node: ["op", "id"],
  add_edge: ["op", "ref", "from", "to"],
  remove_edge: ["op", "id"],
  set_title: ["op", "title"],
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Checks every operation against the board as it would be after the earlier
 * ones, assigning ids to new nodes and edges. Returns all problems, or a plan
 * that `applyPlan` can run without further checks.
 */
export function planPatch(
  doc: BoardDoc,
  ops: unknown,
  newId: (prefix: string) => string = defaultNewId,
): { problems: Problem[] } | { plan: Plan } {
  if (!Array.isArray(ops) || ops.length === 0) {
    return { problems: [{ index: -1, code: "empty_patch", message: "ops must be a non-empty array." }] };
  }
  if (ops.length > MAX_OPS) {
    return { problems: [{ index: -1, code: "too_many_ops", message: `At most ${MAX_OPS} operations per patch.` }] };
  }
  const problems: Problem[] = [];
  const nodes = new Set(Object.keys(doc.nodes));
  const edges = new Map(Object.values(doc.edges).map((e) => [e.id, e]));
  const refs = new Map<string, string>();
  const steps: Resolved[] = [];
  const resolve = (name: unknown) => (typeof name === "string" ? (refs.get(name) ?? name) : "");

  ops.forEach((raw, index) => {
    const fail = (code: string, message: string) => problems.push({ index, code, message });
    if (!isObj(raw) || typeof raw.op !== "string" || !FIELDS[raw.op]) {
      fail("invalid_op", `op must be one of ${Object.keys(FIELDS).join(", ")}.`);
      return;
    }
    const before = problems.length;
    const extra = Object.keys(raw).filter((k) => !FIELDS[raw.op as string].includes(k));
    if (extra.length) fail("unknown_field", `Unknown field(s) for ${raw.op}: ${extra.join(", ")}.`);

    const coord = (key: string, required: boolean): number | undefined => {
      const v = raw[key];
      if (v === undefined) {
        if (required) fail("missing_field", `${key} is required.`);
        return undefined;
      }
      if (typeof v !== "number" || !Number.isFinite(v)) fail("invalid_number", `${key} must be a finite number.`);
      else if (Math.abs(v) > MAX_COORD) fail("out_of_range", `${key} must be within ±${MAX_COORD}.`);
      else return Math.round(v);
      return undefined;
    };
    const size = (key: "w" | "h"): number | undefined => {
      const v = raw[key];
      if (v === undefined) return undefined;
      const min = key === "w" ? MIN_W : MIN_H;
      if (typeof v !== "number" || !Number.isFinite(v)) fail("invalid_number", `${key} must be a finite number.`);
      else if (v < min) fail("too_small", `${key} must be at least ${min}.`);
      else if (v > MAX_SIZE) fail("too_large", `${key} must be at most ${MAX_SIZE}.`);
      else return Math.round(v);
      return undefined;
    };
    const text = (required: boolean): string | undefined => {
      const v = raw.text;
      if (v === undefined) {
        if (required) fail("missing_field", "text is required.");
        return undefined;
      }
      if (typeof v !== "string") fail("invalid_text", "text must be a string.");
      else if (v.length > MAX_TEXT) fail("text_too_long", `text must be at most ${MAX_TEXT} characters.`);
      else return v;
      return undefined;
    };
    const ref = (): string | undefined => {
      const v = raw.ref;
      if (v === undefined) return undefined;
      if (typeof v !== "string" || !v || v.length > 64) fail("invalid_ref", "ref must be a string of 1 to 64 characters.");
      else if (refs.has(v) || nodes.has(v) || edges.has(v)) fail("duplicate_ref", `ref "${v}" is already used.`);
      else return v;
      return undefined;
    };
    const liveNode = (key: string): string | undefined => {
      const v = raw[key];
      if (typeof v !== "string") {
        fail("missing_field", `${key} must be a node id or ref.`);
        return undefined;
      }
      const id = resolve(v);
      if (!nodes.has(id)) fail("unknown_node", `No node "${v}" on this board.`);
      else return id;
      return undefined;
    };

    switch (raw.op) {
      case "add_node": {
        if (raw.kind !== undefined && raw.kind !== "note") fail("invalid_kind", 'kind must be "note".');
        const name = ref();
        const x = coord("x", true);
        const y = coord("y", true);
        const w = size("w") ?? NOTE_W;
        const h = size("h") ?? NOTE_H;
        const t = text(true);
        if (problems.length > before) return;
        const id = newId("n");
        nodes.add(id);
        if (name) refs.set(name, id);
        steps.push({ op: "add_node", node: { id, kind: "note", x: x!, y: y!, w, h, spec: { text: t! } } });
        return;
      }
      case "update_node": {
        const id = liveNode("id");
        const fields: Partial<Record<"x" | "y" | "w" | "h", number>> = {};
        const x = coord("x", false);
        const y = coord("y", false);
        const w = size("w");
        const h = size("h");
        if (x !== undefined) fields.x = x;
        if (y !== undefined) fields.y = y;
        if (w !== undefined) fields.w = w;
        if (h !== undefined) fields.h = h;
        const t = text(false);
        if (problems.length > before) return;
        if (!Object.keys(fields).length && t === undefined) {
          fail("nothing_to_update", "Give at least one of x, y, w, h, text.");
          return;
        }
        steps.push({ op: "update_node", id: id!, fields, text: t });
        return;
      }
      case "remove_node": {
        const id = liveNode("id");
        if (!id) return;
        nodes.delete(id);
        for (const [eid, e] of edges) if (e.from === id || e.to === id) edges.delete(eid);
        steps.push({ op: "remove_node", id });
        return;
      }
      case "add_edge": {
        const name = ref();
        const from = liveNode("from");
        const to = liveNode("to");
        if (problems.length > before) return;
        if (from === to) {
          fail("self_edge", "An edge cannot connect a node to itself.");
          return;
        }
        for (const e of edges.values()) {
          if ((e.from === from && e.to === to) || (e.from === to && e.to === from)) {
            fail("duplicate_edge", `These nodes are already connected by edge "${e.id}".`);
            return;
          }
        }
        const edge = { id: newId("e"), from: from!, to: to! };
        edges.set(edge.id, edge);
        if (name) refs.set(name, edge.id);
        steps.push({ op: "add_edge", edge });
        return;
      }
      case "remove_edge": {
        const id = resolve(raw.id);
        if (!edges.has(id)) {
          fail("unknown_edge", `No edge "${String(raw.id)}" on this board.`);
          return;
        }
        edges.delete(id);
        steps.push({ op: "remove_edge", id });
        return;
      }
      case "set_title": {
        const title = typeof raw.title === "string" ? raw.title.trim() : "";
        if (!title || title.length > MAX_TITLE) {
          fail("invalid_title", `title must be 1 to ${MAX_TITLE} characters.`);
          return;
        }
        steps.push({ op: "set_title", title });
        return;
      }
    }
  });

  if (problems.length) return { problems };
  return { plan: { steps, created: Object.fromEntries(refs) } };
}

export function applyPlan(draft: BoardDoc, plan: Plan) {
  let z = topZ(draft);
  for (const s of plan.steps) {
    switch (s.op) {
      case "add_node":
        draft.nodes[s.node.id] = { ...s.node, z: ++z };
        break;
      case "update_node": {
        const n = draft.nodes[s.id];
        Object.assign(n, s.fields);
        if (s.text !== undefined) n.spec.text = s.text;
        break;
      }
      case "remove_node":
        delete draft.nodes[s.id];
        for (const [id, e] of Object.entries(draft.edges)) if (e.from === s.id || e.to === s.id) delete draft.edges[id];
        break;
      case "add_edge":
        draft.edges[s.edge.id] = s.edge;
        break;
      case "remove_edge":
        delete draft.edges[s.id];
        break;
      case "set_title":
        draft.title = s.title;
        break;
    }
  }
}

/** Ids of the nodes a plan adds or changes, for the camera and the agent marker. */
export function touchedNodes(plan: Plan): string[] {
  const out: string[] = [];
  for (const s of plan.steps) {
    if (s.op === "add_node") out.push(s.node.id);
    else if (s.op === "update_node") out.push(s.id);
    else if (s.op === "add_edge") out.push(s.edge.from, s.edge.to);
  }
  return [...new Set(out)];
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (isObj(v)) {
    return `{${Object.entries(v)
      .sort(([a], [b]) => {
        if (a === b) return 0;
        return a < b ? -1 : 1;
      })
      .map(([key, value]) => `${JSON.stringify(key)}:${stable(value)}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/** Content hash of the parts an agent can see and change; independent of key order and save time. */
export function revision(doc: BoardDoc): string {
  const s = stable({ title: doc.title, nodes: doc.nodes, edges: doc.edges, frames: doc.frames });
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `r${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}
