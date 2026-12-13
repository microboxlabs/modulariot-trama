// What a reader sees of a board: view mode, read-only shares and exports draw no data nodes and none of their edges.
import { isQueryNode, type BoardDoc, type BoardEdge, type BoardNode } from "./document";
import { isFilterNode } from "./filter";
import { isPrepNode } from "./prep";

/** Query, filter and prep nodes: they feed the views and are not part of what the board shows. */
export const isDataNode = (n: BoardNode | undefined): boolean => isQueryNode(n) || isFilterNode(n) || isPrepNode(n);

/** An edge drawn for readers: both ends exist and neither is a data node. */
export const isShownEdge = (doc: Pick<BoardDoc, "nodes">, e: BoardEdge): boolean => {
  const a = doc.nodes[e.from];
  const b = doc.nodes[e.to];
  return !!a && !!b && !isDataNode(a) && !isDataNode(b);
};

/** The nodes and edges a reader sees, keeping queries so views still find their rows. */
export function presented<T extends Pick<BoardDoc, "nodes" | "edges">>(doc: T): T {
  const nodes = Object.fromEntries(Object.entries(doc.nodes).filter(([, n]) => !isDataNode(n)));
  const edges = Object.fromEntries(Object.entries(doc.edges).filter(([, e]) => isShownEdge(doc, e)));
  return { ...doc, nodes, edges };
}
