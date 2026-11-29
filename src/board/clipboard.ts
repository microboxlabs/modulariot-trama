import { newId, queryKey, type BoardDoc, type BoardEdge, type BoardNode, type BoardQuery } from "./document";

export interface Clip {
  nodes: BoardNode[];
  edges: BoardEdge[];
  /** Queries the copied live nodes show. */
  queries: Record<string, BoardQuery>;
}

/** The chosen notes, only the edges whose both ends are among them, and the queries they show. */
export function copySelection(doc: BoardDoc, ids: Iterable<string>): Clip {
  const set = new Set(ids);
  const nodes = [...set].map((id) => doc.nodes[id]).filter((n): n is BoardNode => !!n);
  const edges = Object.values(doc.edges).filter((e) => set.has(e.from) && set.has(e.to));
  const queries = Object.fromEntries(nodes.flatMap((n) => (n.queryId && doc.queries[n.queryId] ? [[n.queryId, doc.queries[n.queryId]]] : [])));
  return structuredClone({ nodes, edges, queries });
}

/**
 * Fresh copies of the clip moved by (dx, dy), stacked above `zBase`, with edges remapped to the new ids.
 * A query the target board already has (same id and reference) stays shared; any other is copied in.
 */
export function instantiate(clip: Clip, dx: number, dy: number, zBase: number, target?: Pick<BoardDoc, "queries">): Clip {
  const queryIds = new Map<string, string>();
  const queries: Record<string, BoardQuery> = {};
  for (const [id, q] of Object.entries(clip.queries ?? {})) {
    const there = target?.queries[id];
    if (there && queryKey(there) === queryKey(q)) {
      queryIds.set(id, id);
      continue;
    }
    const nextId = there ? newId("q") : id;
    queryIds.set(id, nextId);
    queries[nextId] = structuredClone(q);
  }
  const ids = new Map<string, string>();
  const nodes = [...clip.nodes]
    .sort((a, b) => a.z - b.z)
    .map((n, i) => {
      const id = newId("n");
      ids.set(n.id, id);
      const copy = { ...structuredClone(n), id, x: n.x + dx, y: n.y + dy, z: zBase + 1 + i };
      if (n.queryId) copy.queryId = queryIds.get(n.queryId) ?? n.queryId;
      return copy;
    });
  const edges = clip.edges.map((e) => ({ id: newId("e"), from: ids.get(e.from)!, to: ids.get(e.to)! }));
  return { nodes, edges, queries };
}
