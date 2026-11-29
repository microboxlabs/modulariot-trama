import {
  DEFAULT_REFRESH_S,
  isLive,
  MAX_REFRESH_S,
  MIN_REFRESH_S,
  newId as defaultNewId,
  topZ,
  type BoardDoc,
  type BoardEdge,
  type BoardNode,
  type BoardQuery,
  type LiveView,
  type ParameterValue,
} from "../board/document";
import { MIN_H, MIN_W } from "../board/geometry";
import { keysOf, KINDS, kindOf, mapSpec, parseSpec } from "../board/kinds";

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
  | { op: "update_node"; id: string; fields: Partial<Pick<BoardNode, "x" | "y" | "w" | "h" | "queryId" | "view">>; text?: string }
  | { op: "add_query"; id: string; query: BoardQuery }
  | { op: "update_query"; id: string; parameters?: Record<string, ParameterValue>; everySeconds?: number }
  | { op: "remove_query"; id: string }
  | { op: "remove_node"; id: string }
  | { op: "add_edge"; edge: BoardEdge }
  | { op: "remove_edge"; id: string }
  | { op: "set_title"; title: string };

export interface Plan {
  steps: Resolved[];
  /** ref name -> id assigned to it. */
  created: Record<string, string>;
}

/** Declared parameters of the stored operations named by a patch, keyed "connectionId/operationId". */
export type Catalog = Map<string, { name: string; type: string; required?: boolean; const?: unknown }[]>;

const FIELDS: Record<string, string[]> = {
  add_node: ["op", "ref", "kind", "x", "y", "w", "h", "text", "queryId", "view"],
  update_node: ["op", "id", "x", "y", "w", "h", "text", "queryId", "view"],
  add_query: ["op", "ref", "connectionId", "operationId", "parameters", "everySeconds"],
  update_query: ["op", "id", "parameters", "everySeconds"],
  remove_query: ["op", "id"],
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
  catalog: Catalog = new Map(),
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
  const queries = new Map(Object.entries(doc.queries));
  const nodeQuery = new Map(Object.values(doc.nodes).map((n) => [n.id, n.queryId]));
  const nodeView = new Map(Object.values(doc.nodes).flatMap((n) => (isLive(n) ? [[n.id, n.view] as const] : [])));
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

    const queryRef = (key: string): string | undefined => {
      const v = raw[key];
      if (typeof v !== "string") {
        fail("missing_field", `${key} must be a query id or ref.`);
        return undefined;
      }
      const id = resolve(v);
      if (!queries.has(id)) fail("unknown_query", `No query "${v}" on this board. Add it with add_query first.`);
      else return id;
      return undefined;
    };
    const every = (): number | undefined => {
      const v = raw.everySeconds;
      if (v === undefined) return undefined;
      if (typeof v !== "number" || !Number.isInteger(v) || v < MIN_REFRESH_S || v > MAX_REFRESH_S) {
        fail("invalid_interval", `everySeconds must be an integer from ${MIN_REFRESH_S} to ${MAX_REFRESH_S}.`);
        return undefined;
      }
      return v;
    };
    const parameters = (connectionId: string, operationId: string, required: boolean): Record<string, ParameterValue> | undefined => {
      const declared = catalog.get(`${connectionId}/${operationId}`);
      if (!declared) {
        fail("unknown_operation", `No operation "${operationId}" under connection "${connectionId}". Call operation_list.`);
        return undefined;
      }
      const v = raw.parameters ?? (required ? {} : undefined);
      if (v === undefined) return undefined;
      if (!isObj(v)) {
        fail("invalid_parameters", "parameters must be an object of values by name.");
        return undefined;
      }
      const out: Record<string, ParameterValue> = {};
      for (const [k, value] of Object.entries(v)) {
        const p = declared.find((d) => d.name === k);
        if (!p) fail("unknown_parameter", `The operation declares no parameter "${k}".`);
        else if (p.const !== undefined) fail("const_parameter", `"${k}" is fixed by the operation.`);
        else if (typeof value !== p.type) fail("invalid_parameter", `"${k}" must be a ${p.type}.`);
        else out[k] = value as ParameterValue;
      }
      for (const p of declared) {
        if (p.required && p.const === undefined && out[p.name] === undefined) fail("missing_parameter", `"${p.name}" is required.`);
      }
      return out;
    };
    const viewOf = (current: LiveView | undefined): LiveView | undefined => {
      const v = raw.view;
      if (!isObj(v) || Object.keys(v).some((k) => k !== "kind" && k !== "spec") || (v.spec !== undefined && !isObj(v.spec))) {
        fail("invalid_view", "view must be {kind, spec} with spec an object.");
        return undefined;
      }
      const kind = typeof v.kind === "string" ? v.kind : current?.kind;
      if (!kind || !kindOf(kind)) {
        fail("invalid_kind", `view.kind must be one of: ${KINDS.map((k) => k.id).join(", ")}.`);
        return undefined;
      }
      let base: Record<string, unknown> = {};
      if (current?.kind === kind) base = current.spec;
      else if (current) {
        const mapped = mapSpec(current.spec, kind);
        const known = new Set(keysOf(kindOf(kind)!));
        base = "spec" in mapped ? mapped.spec : Object.fromEntries(Object.entries(current.spec).filter(([k, x]) => known.has(k) && x !== null));
      }
      const r = parseSpec(kind, { ...base, ...(v.spec as Record<string, unknown> | undefined) });
      if ("problem" in r) {
        fail("invalid_spec", `view.spec for ${kind}: ${r.problem}`);
        return undefined;
      }
      return { kind, spec: r.spec };
    };

    switch (raw.op) {
      case "add_node": {
        const live = raw.kind === "live";
        if (raw.kind !== undefined && raw.kind !== "note" && !live) fail("invalid_kind", 'kind must be "note" or "live".');
        const name = ref();
        const x = coord("x", true);
        const y = coord("y", true);
        if (live) {
          if (raw.text !== undefined) fail("unknown_field", "A live node has no text; its view shows the query.");
          const queryId = queryRef("queryId");
          const view = viewOf(undefined);
          const def = view ? kindOf(view.kind)!.size : { w: NOTE_W, h: NOTE_H };
          const w = size("w") ?? def.w;
          const h = size("h") ?? def.h;
          if (problems.length > before) return;
          const id = newId("n");
          nodes.add(id);
          nodeQuery.set(id, queryId);
          nodeView.set(id, view!);
          if (name) refs.set(name, id);
          steps.push({ op: "add_node", node: { id, kind: "live", x: x!, y: y!, w, h, spec: {}, queryId: queryId!, view: view! } });
          return;
        }
        if (raw.queryId !== undefined || raw.view !== undefined) fail("unknown_field", 'queryId and view need kind "live".');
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
      case "add_query": {
        const name = ref();
        const { connectionId, operationId } = raw;
        if (typeof connectionId !== "string" || typeof operationId !== "string") {
          fail("missing_field", "connectionId and operationId are required strings.");
          return;
        }
        const params = parameters(connectionId, operationId, true);
        const seconds = every() ?? DEFAULT_REFRESH_S;
        if (problems.length > before) return;
        const id = newId("q");
        queries.set(id, { connectionId, operationId, parameters: params!, refresh: { everySeconds: seconds } });
        if (name) refs.set(name, id);
        steps.push({ op: "add_query", id, query: queries.get(id)! });
        return;
      }
      case "update_query": {
        const id = queryRef("id");
        if (!id) return;
        const q = queries.get(id)!;
        const params = raw.parameters === undefined ? undefined : parameters(q.connectionId, q.operationId, false);
        const seconds = every();
        if (problems.length > before) return;
        if (params === undefined && seconds === undefined) {
          fail("nothing_to_update", "Give parameters or everySeconds.");
          return;
        }
        queries.set(id, { ...q, parameters: params ?? q.parameters, refresh: { everySeconds: seconds ?? q.refresh.everySeconds } });
        steps.push({ op: "update_query", id, parameters: params, everySeconds: seconds });
        return;
      }
      case "remove_query": {
        const id = queryRef("id");
        if (!id) return;
        const users = [...nodeQuery].filter(([n, q]) => q === id && nodes.has(n)).map(([n]) => n);
        if (users.length) {
          fail("query_in_use", `Nodes ${users.join(", ")} show this query; remove them first.`);
          return;
        }
        queries.delete(id);
        steps.push({ op: "remove_query", id });
        return;
      }
      case "update_node": {
        const id = liveNode("id");
        const fields: Partial<Pick<BoardNode, "x" | "y" | "w" | "h" | "queryId" | "view">> = {};
        const x = coord("x", false);
        const y = coord("y", false);
        const w = size("w");
        const h = size("h");
        if (x !== undefined) fields.x = x;
        if (y !== undefined) fields.y = y;
        if (w !== undefined) fields.w = w;
        if (h !== undefined) fields.h = h;
        const isLiveNode = !!id && nodeView.has(id);
        if (raw.queryId !== undefined || raw.view !== undefined) {
          if (id && !isLiveNode) fail("not_live", "queryId and view apply to live nodes only.");
          else if (id) {
            if (raw.queryId !== undefined) fields.queryId = queryRef("queryId");
            if (raw.view !== undefined) fields.view = viewOf(nodeView.get(id));
          }
        }
        if (isLiveNode && raw.text !== undefined) fail("unknown_field", "A live node has no text.");
        const t = text(false);
        if (problems.length > before) return;
        if (!Object.keys(fields).length && t === undefined) {
          fail("nothing_to_update", "Give at least one of x, y, w, h, text, queryId, view.");
          return;
        }
        if (fields.view) nodeView.set(id!, fields.view);
        if (fields.queryId) nodeQuery.set(id!, fields.queryId);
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

function updateNode(draft: BoardDoc, s: Extract<Resolved, { op: "update_node" }>, released: Set<string>) {
  const n = draft.nodes[s.id];
  if (s.fields.queryId && n.queryId) released.add(n.queryId);
  Object.assign(n, s.fields);
  if (s.text !== undefined) n.spec.text = s.text;
}

function removeNode(draft: BoardDoc, id: string, released: Set<string>) {
  const q = draft.nodes[id].queryId;
  if (q) released.add(q);
  delete draft.nodes[id];
  for (const [edgeId, e] of Object.entries(draft.edges)) if (e.from === id || e.to === id) delete draft.edges[edgeId];
}

function applyStep(draft: BoardDoc, s: Resolved, nextZ: () => number, released: Set<string>) {
  switch (s.op) {
    case "add_node":
      draft.nodes[s.node.id] = { ...s.node, z: nextZ() };
      break;
    case "update_node":
      updateNode(draft, s, released);
      break;
    case "remove_node":
      removeNode(draft, s.id, released);
      break;
    case "add_edge":
      draft.edges[s.edge.id] = s.edge;
      break;
    case "remove_edge":
      delete draft.edges[s.id];
      break;
    case "add_query":
      draft.queries[s.id] = s.query;
      break;
    case "update_query": {
      const q = draft.queries[s.id];
      if (s.parameters) q.parameters = s.parameters;
      if (s.everySeconds !== undefined) q.refresh.everySeconds = s.everySeconds;
      break;
    }
    case "remove_query":
      delete draft.queries[s.id];
      break;
    case "set_title":
      draft.title = s.title;
      break;
  }
}

export function applyPlan(draft: BoardDoc, plan: Plan) {
  let z = topZ(draft);
  const released = new Set<string>();
  for (const s of plan.steps) applyStep(draft, s, () => ++z, released);
  const used = new Set(Object.values(draft.nodes).map((n) => n.queryId));
  for (const id of released) if (!used.has(id)) delete draft.queries[id];
}

/** Ids of the nodes a plan adds or changes, for the camera and the agent marker. */
export function touchedNodes(plan: Plan, doc?: BoardDoc): string[] {
  const out: string[] = [];
  for (const s of plan.steps) {
    if (s.op === "add_node") out.push(s.node.id);
    else if (s.op === "update_node") out.push(s.id);
    else if (s.op === "add_edge") out.push(s.edge.from, s.edge.to);
    else if (s.op === "update_query" && doc) out.push(...Object.values(doc.nodes).filter((n) => n.queryId === s.id).map((n) => n.id));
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
  const s = stable({ title: doc.title, nodes: doc.nodes, edges: doc.edges, frames: doc.frames, queries: doc.queries });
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
