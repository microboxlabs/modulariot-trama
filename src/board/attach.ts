import { isLive, isQueryNode, type BoardDoc, type BoardNode } from "./document";
import { kindOf, parseSpec } from "./kinds";
import { plainText } from "./note/markdown";
import { queryTitle, sourceOf } from "./query";

/** A board node handed to the conversation; `row` names one row of a table by its key column. */
export interface NodeRef {
  nodeId: string;
  row?: { column: string; key: string };
}

export const MAX_ATTACHED = 8;

export const sameRef = (a: NodeRef, b: NodeRef) =>
  a.nodeId === b.nodeId && a.row?.column === b.row?.column && a.row?.key === b.row?.key;

/** `list` plus the refs of `more` it lacks, up to MAX_ATTACHED; `dropped` counts what did not fit. */
export function addRefs(list: readonly NodeRef[], more: readonly NodeRef[]): { list: NodeRef[]; dropped: number } {
  const out = [...list];
  let dropped = 0;
  for (const r of more) {
    if (out.some((x) => sameRef(x, r))) continue;
    if (out.length >= MAX_ATTACHED) dropped++;
    else out.push(r);
  }
  return { list: out, dropped };
}

/** Refs whose node is still on the board. */
export const liveRefs = (doc: BoardDoc, list: readonly NodeRef[]) => list.filter((r) => !!doc.nodes[r.nodeId]);

export interface RefInfo extends NodeRef {
  kind: string;
  /** View kind of a live node. */
  view?: string;
  /** Query a query node holds or a view shows. */
  queryId?: string;
  title: string;
}

const TITLE_MAX = 60;

function noteTitle(n: BoardNode): string {
  const text = typeof n.spec.text === "string" ? plainText(n.spec.text) : "";
  const first = text.split("\n").map((l) => l.trim()).find(Boolean);
  if (!first) return "Nota vacía";
  return first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1)}…` : first;
}

export function nodeTitle(doc: BoardDoc, n: BoardNode): string {
  if (isQueryNode(n)) return queryTitle(doc.queries[n.queryId]);
  if (isLive(n)) {
    const info = kindOf(n.view.kind);
    const parsed = parseSpec(n.view.kind, n.view.spec);
    if (info && "spec" in parsed) return info.title(parsed.spec);
    return info?.label ?? "Vista";
  }
  return noteTitle(n);
}

export function describeRef(doc: BoardDoc, ref: NodeRef): RefInfo | null {
  const n = doc.nodes[ref.nodeId];
  if (!n) return null;
  const out: RefInfo = { ...ref, kind: n.kind, title: nodeTitle(doc, n) };
  if (isQueryNode(n)) out.queryId = n.queryId;
  if (isLive(n)) {
    out.view = n.view.kind;
    const source = sourceOf(doc, n.id);
    if (source) out.queryId = source.queryId;
  }
  return out;
}

const attr = (v: string) =>
  v.replace(/\s+/g, " ").trim().slice(0, 120).replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** The block that names the attached nodes for the agent; reference.md documents it. */
export function referenceBlock(boardId: string, refs: readonly RefInfo[]): string {
  if (!refs.length) return "";
  const lines = refs.map((r) => {
    const parts = [`id="${attr(r.nodeId)}"`, `kind="${attr(r.kind)}"`];
    if (r.view) parts.push(`view="${attr(r.view)}"`);
    if (r.queryId) parts.push(`query="${attr(r.queryId)}"`);
    parts.push(`title="${attr(r.title)}"`);
    if (r.row) parts.push(`row-column="${attr(r.row.column)}"`, `row-key="${attr(r.row.key)}"`);
    return `<node ${parts.join(" ")}/>`;
  });
  return `<trama-nodes board="${attr(boardId)}">\n${lines.join("\n")}\n</trama-nodes>`;
}

/** The prompt with the block of attached nodes before it. */
export function withNodeRefs(prompt: string, boardId: string | null, refs: readonly RefInfo[]): string {
  const block = boardId ? referenceBlock(boardId, refs) : "";
  return block ? `${block}\n\n${prompt}` : prompt;
}
