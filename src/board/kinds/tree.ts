import type { HierarchyNode } from "d3-hierarchy";
import { toNumber, type Row } from "../../live/data";
import { OTHERS, type State } from "./color";
import type { Tip, TipLine } from "./draw";
import { num, pct, withUnit } from "./format";
import { keyText } from "./rows";

export const SEP = "›";

/** One node of a hierarchy of names: a group or a leaf, keyed by its path of names joined with "›". */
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

/** Keeps the largest leaves up to `cap`; the rest of each group becomes one "Otros" leaf. */
export function capLeaves(leaves: Map<string, Leaf>, cap: number): Leaf[] {
  const all = [...leaves.values()];
  if (all.length <= cap) return all;
  const groups = new Set(all.map((l) => l.levels.slice(0, -1).join(SEP)));
  const keep = Math.max(1, cap - groups.size);
  const sorted = [...all].sort((a, b) => b.value - a.value);
  const kept = sorted.slice(0, keep);
  const others = new Map<string, Leaf>();
  for (const l of sorted.slice(keep)) {
    const group = l.levels.slice(0, -1);
    const path = [...group, OTHERS].join(SEP);
    const o = others.get(path) ?? { levels: [...group, OTHERS], value: 0, state: null };
    o.value += l.value;
    others.set(path, o);
  }
  return [...kept, ...others.values()];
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
