import type { HierarchyNode } from "d3-hierarchy";
import { toNumber, type Row } from "../../live/data";
import { OTHERS, type State } from "./color";
import type { Tip, TipLine } from "./draw";
import { num, pct, withUnit } from "./format";
import { keyText } from "./rows";

/** Joins the names of a path; a control character, so no name holds it. */
export const SEP = "\u001f";

/** One node of a hierarchy of names: a group or a leaf, keyed by its path of names joined with SEP. */
export interface Datum {
  name: string;
  path: string;
  value: number;
  state: State | null;
  children?: Datum[];
}

export interface Leaf {
  levels: string[];
  value: number;
  state: State | null;
}

export const pathText = (path: string) => path.split(SEP).join(" › ");

/**
 * Leaves by path, one level per column of `columns` that is set, outermost first. Values of repeated
 * paths add up; non-positive values are left out.
 */
export function leavesOf(rows: readonly Row[], columns: readonly (string | null)[], value: string, stateOf: (row: Row, v: number) => State | null = () => null): Map<string, Leaf> {
  const used = columns.filter((c): c is string => c !== null);
  const out = new Map<string, Leaf>();
  for (const row of rows) {
    const v = toNumber(row[value]);
    if (v === null || v <= 0) continue;
    const levels = used.map((c) => keyText(row[c]));
    const path = levels.join(SEP);
    const old = out.get(path);
    const state = stateOf(row, v);
    if (old) {
      old.value += v;
      old.state = old.state ?? state;
    } else out.set(path, { levels, value: v, state });
  }
  return out;
}

/** The groups a leaf is in, outermost first: "" for the whole tree, then each prefix of its path. */
const groupsOf = (levels: string[]) => levels.map((_, i) => levels.slice(0, i).join(SEP));

/** How many of `sorted` are kept, and the groups of those that hold more than one leaf: each may get an "Otros" leaf. */
function keptOf(sorted: Leaf[], cap: number): { keep: number; held: Set<string> } {
  const size = new Map<string, number>();
  for (const l of sorted) for (const g of groupsOf(l.levels)) size.set(g, (size.get(g) ?? 0) + 1);
  const held = new Set<string>();
  let keep = 0;
  for (const l of sorted) {
    const fresh = groupsOf(l.levels).filter((g) => !held.has(g) && (size.get(g) ?? 0) > 1);
    if (keep > 0 && keep + 1 + held.size + fresh.length > cap) break;
    keep++;
    for (const g of fresh) held.add(g);
  }
  return { keep, held };
}

/** The "Otros" leaf a leaf left out adds to: in its innermost group that keeps a leaf. */
function restOf(levels: string[], held: Set<string>): string[] {
  let n = levels.length - 1;
  while (n > 0 && !held.has(levels.slice(0, n).join(SEP))) n--;
  return [...levels.slice(0, n), ...Array.from({ length: levels.length - n }, () => OTHERS)];
}

/** At most `cap` leaves: the largest are kept and the rest add up in "Otros" leaves. A leaf already at that path takes the sum. */
export function capLeaves(leaves: Map<string, Leaf>, cap: number): Leaf[] {
  const all = [...leaves.values()];
  if (all.length <= cap) return all;
  const sorted = [...all].sort((a, b) => b.value - a.value);
  const { keep, held } = keptOf(sorted, cap);
  const out = new Map<string, Leaf>();
  sorted.forEach((l, i) => {
    const kept = i < keep;
    const levels = kept ? l.levels : restOf(l.levels, held);
    const path = levels.join(SEP);
    const old = out.get(path);
    if (old) old.value += l.value;
    else out.set(path, { levels, value: l.value, state: kept ? l.state : null });
  });
  return [...out.values()];
}

/** The tree of `leaves`; `order` gets every path the first time it appears. */
export function treeOf(order: Map<string, number>, leaves: Leaf[]): Datum {
  const root: Datum = { name: "Todo", path: "", value: 0, state: null, children: [] };
  const groups = new Map<string, Datum>([["", root]]);
  for (const l of leaves) {
    let parent = root;
    l.levels.forEach((name, depth) => {
      const path = l.levels.slice(0, depth + 1).join(SEP);
      if (!order.has(path)) order.set(path, order.size);
      if (depth === l.levels.length - 1) {
        parent.children!.push({ name, path, value: l.value, state: l.state });
        return;
      }
      let g = groups.get(path);
      if (!g) {
        g = { name, path, value: 0, state: null, children: [] };
        groups.set(path, g);
        parent.children!.push(g);
      }
      parent = g;
    });
  }
  return root;
}

/** The hover card of a node: its value, its share of its group and of `total`, and how many leaves a group holds. */
export function nodeTip(n: HierarchyNode<Datum>, o: { total: number; unit: string; decimals: number; color: string }): Tip {
  const value = n.value ?? 0;
  const lines: TipLine[] = [{ label: "Valor", value: withUnit(num(value, o.decimals), o.unit), color: o.color }];
  if (n.parent && n.parent.depth > 0) lines.push({ label: `De ${n.parent.data.name}`, value: pct(value / (n.parent.value || 1)) });
  lines.push({ label: "Del total", value: pct(value / (o.total || 1)) });
  if (n.children) lines.push({ label: "Elementos", value: num(n.leaves().length) });
  return { title: pathText(n.data.path), lines, foot: n.children ? "Clic para acercar" : undefined };
}
