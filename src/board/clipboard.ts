import { newId, type BoardDoc, type BoardEdge, type BoardNode } from "./document";

export interface Clip {
  nodes: BoardNode[];
  edges: BoardEdge[];
}

/** The chosen notes and only the edges whose both ends are among them. */
export function copySelection(doc: BoardDoc, ids: Iterable<string>): Clip {
  const set = new Set(ids);
  const nodes = [...set].map((id) => doc.nodes[id]).filter((n): n is BoardNode => !!n);
  const edges = Object.values(doc.edges).filter((e) => set.has(e.from) && set.has(e.to));
  return structuredClone({ nodes, edges });
}

/** Fresh copies of the clip moved by (dx, dy), stacked above `zBase`, with edges remapped to the new ids. */
export function instantiate(clip: Clip, dx: number, dy: number, zBase: number): Clip {
  const ids = new Map<string, string>();
  const nodes = [...clip.nodes]
    .sort((a, b) => a.z - b.z)
    .map((n, i) => {
      const id = newId("n");
      ids.set(n.id, id);
      return { ...structuredClone(n), id, x: n.x + dx, y: n.y + dy, z: zBase + 1 + i };
    });
  const edges = clip.edges.map((e) => ({ id: newId("e"), from: ids.get(e.from)!, to: ids.get(e.to)! }));
  return { nodes, edges };
}
