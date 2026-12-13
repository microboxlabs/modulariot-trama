import { isQueryNode, newId, type BoardDoc, type BoardEdge, type BoardNode, type BoardQuery } from "./document";
import { isPrepNode, prepName, uniqueName } from "./prep";

export interface Clip {
  nodes: BoardNode[];
  edges: BoardEdge[];
  /** Queries of the copied query nodes. */
  queries: Record<string, BoardQuery>;
}

/** The chosen nodes, only the edges whose both ends are among them, and the queries of the query nodes. */
export function copySelection(doc: BoardDoc, ids: Iterable<string>): Clip {
  const set = new Set(ids);
  const nodes = [...set].map((id) => doc.nodes[id]).filter((n): n is BoardNode => !!n);
  const edges = Object.values(doc.edges).filter((e) => set.has(e.from) && set.has(e.to));
  const queries = Object.fromEntries(nodes.flatMap((n) => (isQueryNode(n) && doc.queries[n.queryId] ? [[n.queryId, doc.queries[n.queryId]]] : [])));
  return structuredClone({ nodes, edges, queries });
}

/**
 * Fresh copies of the clip moved by (dx, dy), stacked above `zBase`, with edges remapped to the new ids.
 * Each pasted query node holds its own copy of its query, under a new id when the target already uses the id.
 * A pasted prep node takes a name no prep node of the target has.
 */
export function instantiate(clip: Clip, dx: number, dy: number, zBase: number, target?: Pick<BoardDoc, "queries"> & Partial<Pick<BoardDoc, "nodes">>): Clip {
  const queryIds = new Map<string, string>();
  const queries: Record<string, BoardQuery> = {};
  for (const [id, q] of Object.entries(clip.queries ?? {})) {
    const nextId = target?.queries[id] ? newId("q") : id;
    queryIds.set(id, nextId);
    queries[nextId] = structuredClone(q);
  }
  const names = new Set(Object.values(target?.nodes ?? {}).filter(isPrepNode).map(prepName));
  const ids = new Map<string, string>();
  const nodes = [...clip.nodes]
    .sort((a, b) => a.z - b.z)
    .flatMap((n, i) => {
      if (n.kind === "query" && !(n.queryId && queryIds.has(n.queryId))) return [];
      const id = newId("n");
      ids.set(n.id, id);
      const copy = { ...structuredClone(n), id, x: n.x + dx, y: n.y + dy, z: zBase + 1 + i };
      if (n.queryId) copy.queryId = queryIds.get(n.queryId);
      if (isPrepNode(copy) && prepName(copy)) {
        copy.spec.name = uniqueName(prepName(copy), names);
        names.add(copy.spec.name as string);
      }
      return [copy];
    });
  const edges = clip.edges.filter((e) => ids.has(e.from) && ids.has(e.to)).map((e) => ({ id: newId("e"), from: ids.get(e.from)!, to: ids.get(e.to)! }));
  return { nodes, edges, queries };
}
