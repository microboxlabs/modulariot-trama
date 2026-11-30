import type { QueryState } from "../live/client";
import { toNumber, type Reading } from "../live/data";
import { isLive, isQueryNode, type BoardDoc, type BoardNode } from "./document";
import { applyFilter, filterSpecOf, isFilterNode, type ColumnLabels, type Condition, type FilterSpec, type StateOf } from "./filter";
import { givesStates, stateNames, stateOfRow, type StateSpec } from "./kinds/rows";
import type { State } from "./kinds/color";
import { filtersAbove, sourceOf, viewsOf } from "./query";

/** Reads the latest state of a query by id. */
export type StateSource = { state(queryId: string | undefined): QueryState | undefined };

interface Memo {
  input: Reading;
  spec: FilterSpec;
  states: unknown;
  out: Reading;
}

const rowStates = (s: StateSpec): StateOf => (row) => stateOfRow(row, s.value ? toNumber(row[s.value]) : null, s).state;

const same = (a: FilterSpec, b: FilterSpec) => a === b || JSON.stringify(a) === JSON.stringify(b);

/**
 * The rows each view and filter node gets: the query's latest reading narrowed by every filter above it,
 * in this webview. A filter's conditions come from the board, or from this session when the person
 * changed them while the board does not take edits; session conditions are never saved or sent.
 */
export class Feeds {
  private readonly session = new Map<string, FilterSpec>();
  private readonly memo = new Map<string, Memo>();
  private readonly states = new Map<string, { state: QueryState; reading: Reading; out: QueryState }>();
  private readonly listeners = new Set<() => void>();
  /** Legend conditions of a map without a filter node above, for this session, by map id and layer source. */
  private readonly local = new Map<string, Condition[]>();
  private readonly localMemo = new Map<string, { input: Reading; conditions: readonly Condition[]; out: Reading }>();
  version = 0;

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  private changed() {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  /** The conditions a filter node applies now. */
  specOf(n: BoardNode): FilterSpec {
    return this.session.get(n.id) ?? filterSpecOf(n);
  }

  /** True while this session's conditions of node `n` differ from the board's. */
  overridden(n: BoardNode): boolean {
    const s = this.session.get(n.id);
    return !!s && !same(s, filterSpecOf(n));
  }

  /** Applies conditions for this session only. */
  setSession(id: string, spec: FilterSpec) {
    this.session.set(id, spec);
    this.changed();
  }

  /** Back to the board's conditions for one node, or for all. */
  reset(id?: string) {
    if (id === undefined) {
      if (!this.session.size && !this.local.size) return;
      this.session.clear();
      this.local.clear();
    } else {
      const local = [...this.local.keys()].filter((k) => k.startsWith(`${id}\u0000`));
      for (const k of local) this.local.delete(k);
      if (!this.session.delete(id) && !local.length) return;
    }
    this.changed();
  }

  /** The legend conditions map `mapId` applies to its own rows (`scope` null) or a layer: this session's, else `saved`. */
  localOf(mapId: string, scope: string | null, saved: readonly Condition[]): readonly Condition[] {
    return this.local.get(`${mapId}\u0000${scope ?? ""}`) ?? saved;
  }

  /** Applies legend conditions of a map for this session only. */
  setLocal(mapId: string, scope: string | null, conditions: Condition[]) {
    this.local.set(`${mapId}\u0000${scope ?? ""}`, conditions);
    this.changed();
  }

  /** True while this session's legend conditions of map `mapId` differ from the saved ones. */
  localOverridden(mapId: string, saved: (scope: string | null) => readonly Condition[]): boolean {
    for (const [k, v] of this.local) {
      if (!k.startsWith(`${mapId}\u0000`)) continue;
      const scope = k.slice(mapId.length + 1) || null;
      if (JSON.stringify(v) !== JSON.stringify(saved(scope))) return true;
    }
    return false;
  }

  /** `input` narrowed by a map's own legend conditions, the same object while neither changes. */
  narrowed(mapId: string, scope: string | null, input: Reading, conditions: readonly Condition[]): Reading {
    if (!conditions.length) return input;
    const key = `${mapId}\u0000${scope ?? ""}`;
    const m = this.localMemo.get(key);
    if (m && m.input === input && (m.conditions === conditions || JSON.stringify(m.conditions) === JSON.stringify(conditions))) return m.out;
    const out = applyFilter(input, { conditions: [...conditions], text: "" });
    this.localMemo.set(key, { input, conditions, out });
    return out;
  }

  /** The row states of the first view below a filter that maps rows to states. */
  private stateSpec(doc: BoardDoc, id: string): StateSpec | null {
    for (const v of viewsOf(doc, id)) {
      const s = v.view.spec as StateSpec;
      if (givesStates(s)) return s;
    }
    return null;
  }

  /** The state function an "Estado" condition of filter `id` uses, or null when no view below maps rows to states. */
  stateOf(doc: BoardDoc, id: string): StateOf | null {
    const s = this.stateSpec(doc, id);
    return s && rowStates(s);
  }

  /** Each state's name in the words of the view below filter `id`, or null without one. */
  stateNames(doc: BoardDoc, id: string): Record<State, string> | null {
    const s = this.stateSpec(doc, id);
    return s && stateNames(s);
  }

  /** Labels the card fields of the views below filter `id` give its columns, and those views' key columns. */
  columnLabels(doc: BoardDoc, id: string): ColumnLabels {
    const labels = new Map<string, string>();
    const keys: string[] = [];
    for (const v of viewsOf(doc, id)) {
      const s = v.view.spec as { key?: unknown; detail?: { fields?: { column?: unknown; label?: unknown }[] } };
      if (typeof s.key === "string") keys.push(s.key);
      for (const f of s.detail?.fields ?? []) {
        if (typeof f.column === "string" && typeof f.label === "string" && f.label.trim() && !labels.has(f.column)) labels.set(f.column, f.label.trim());
      }
    }
    return { labels, keys };
  }

  private output(doc: BoardDoc, n: BoardNode, input: Reading): Reading {
    const spec = this.specOf(n);
    const states = this.stateSpec(doc, n.id);
    const m = this.memo.get(n.id);
    if (m && m.input === input && m.spec === spec && m.states === states) return m.out;
    const out = applyFilter(input, spec, states && rowStates(states));
    this.memo.set(n.id, { input, spec, states, out });
    return out;
  }

  /** Rows coming into node `id` (a view or filter), before its own conditions. */
  input(doc: BoardDoc, id: string, live: StateSource | null): Reading | undefined {
    const root = live?.state(sourceOf(doc, id)?.queryId)?.reading;
    if (!root) return undefined;
    let r = root;
    for (const f of filtersAbove(doc, id)) {
      if (f.id === id) break;
      r = this.output(doc, f, r);
    }
    return r;
  }

  /** The state a view or filter node shows: its query's, with the rows every filter above it lets through. */
  state(doc: BoardDoc, id: string, live: StateSource | null): QueryState | undefined {
    const n = doc.nodes[id];
    const state = live?.state(isQueryNode(n) ? n.queryId : sourceOf(doc, id)?.queryId);
    const root = state?.reading;
    const chain = filtersAbove(doc, id);
    if (!state || !root || !chain.length) return state;
    let r = root;
    for (const f of chain) r = this.output(doc, f, r);
    if (r === root) return state;
    const prev = this.states.get(id);
    if (prev && prev.state === state && prev.reading === r) return prev.out;
    const out = { ...state, reading: r };
    this.states.set(id, { state, reading: r, out });
    return out;
  }

  /** Forgets memos of nodes that left the board. */
  prune(doc: BoardDoc) {
    for (const id of this.memo.keys()) if (!isFilterNode(doc.nodes[id])) this.memo.delete(id);
    for (const id of this.states.keys()) if (!doc.nodes[id]) this.states.delete(id);
    for (const id of this.session.keys()) if (!doc.nodes[id]) this.session.delete(id);
    for (const k of [...this.local.keys(), ...this.localMemo.keys()]) {
      if (doc.nodes[k.slice(0, k.indexOf("\u0000"))]) continue;
      this.local.delete(k);
      this.localMemo.delete(k);
    }
  }
}

export const isFed = (n: BoardNode | undefined) => isLive(n) || isFilterNode(n);

/** The state node `id` shows with the board's own conditions, for readers without a session such as the agent. */
export function boardFeed(doc: BoardDoc, id: string, state: QueryState | undefined): QueryState | undefined {
  if (!state?.reading) return state;
  const feeds = new Feeds();
  const queryId = sourceOf(doc, id)?.queryId;
  return feeds.state(doc, id, { state: (q) => (q === queryId ? state : undefined) });
}
