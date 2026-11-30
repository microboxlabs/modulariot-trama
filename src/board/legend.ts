// A map's legend: one row per visual channel or declared facet, each a control that writes filter conditions.
import { boolOf, choiceOf, fold, isFilterNode, MAX_CONDITIONS, valueCounts, type Condition, type FilterNode } from "./filter";
import { STATES, stateColor, type State } from "./kinds/color";
import type { LayerSpec, MapFacet, MapSpec } from "./kinds/map.info";
import { givesStates, stateNames } from "./kinds/rows";
import { cellText, type Reading } from "../live/data";
import { inputOf, isMapNode, layerInputsOf } from "./query";
import type { BoardDoc } from "./document";

/** An icon the legend draws: a platform image, or a glyph on a round of `color`. */
export type LegendIcon =
  | { kind: "image"; id: LegendImage }
  | { kind: "glyph"; glyph: "dot" | "trip" | "shape" | "state" | "funnel"; color: string | null };

export type LegendImage = "cond_4" | "cond_3" | "cond_2" | "cond_1" | "cond_6" | "cond_0" | "conditions" | "pin_blue" | "pin_yellow" | "pin_red";

export interface LegendOption {
  id: string;
  label: string;
  /** Cell texts the option lets through; "" is an empty cell. Ignored by state rows. */
  values: string[];
  state?: State;
  icon: LegendIcon;
}

export interface LegendRow {
  /** "condition", "speed", "state", "facet:<column>" or "kind:<source>". */
  id: string;
  label: string;
  op: "in" | "state";
  column: string | null;
  /** null for the map's own rows; the source node id of a data layer. */
  scope: string | null;
  icon: LegendIcon;
  options: LegendOption[];
}

type Rows = Pick<Reading, "columns" | "rows">;

const image = (id: LegendImage): LegendIcon => ({ kind: "image", id });

/** The platform's condition filter, in its order and words. */
const CONDITIONS: [string, string, LegendImage][] = [
  ["4", "Código negro", "cond_4"],
  ["3", "Condición crítica", "cond_3"],
  ["1", "En observación", "cond_1"],
  ["2", "Condición comprometida", "cond_2"],
  ["6", "Tratamiento", "cond_6"],
  ["0", "Estable", "cond_0"],
];

/** The platform's marker filter: pin colours by speed_limit_condition, with an empty cell counted as normal. */
const SPEEDS: [string, string, string[], LegendImage][] = [
  ["normal", "Velocidad normal", ["0", "1", ""], "pin_blue"],
  ["grave", "Velocidad grave", ["2", "3"], "pin_yellow"],
  ["gravisima", "Velocidad gravísima", ["4"], "pin_red"],
];

const has = (r: Rows | undefined, column: string | null | undefined): column is string => !!column && !!r?.columns.includes(column);

const FEW = 8;

function facetOptions(f: MapFacet, r: Rows): LegendOption[] {
  const glyph = f.glyph;
  if (f.options) return f.options.map((o) => ({ id: fold(o.label), label: o.label, values: o.values, icon: { kind: "glyph", glyph, color: o.color } }));
  if (choiceOf(r, f.column) === "is") {
    const texts = (want: boolean) => [...new Set(r.rows.map((row) => row[f.column]).filter((v) => boolOf(v) === want).map(cellText))];
    return [
      { id: "si", label: "Sí", values: texts(true), icon: { kind: "glyph", glyph, color: null } },
      { id: "no", label: "No", values: texts(false), icon: { kind: "glyph", glyph, color: null } },
    ].filter((o) => o.values.length > 0) as LegendOption[];
  }
  const counts = valueCounts(r, f.column, FEW + 1);
  if (!counts.length || counts.length > FEW) return [];
  return counts.map((c) => ({ id: fold(c.value), label: c.value, values: [c.value], icon: { kind: "glyph", glyph, color: null } }));
}

/** Words for the values of a layer's kind column: its card field's, else the values themselves. */
function kindOptions(spec: LayerSpec, column: string, r: Rows): LegendOption[] {
  const field = spec.detail.fields.find((x) => x.column === column);
  const words = new Map<string, string>();
  for (const v of field?.values ?? []) if (v.text) words.set(fold(v.value), v.text);
  const counts = valueCounts(r, column, FEW + 1);
  if (!counts.length || counts.length > FEW) return [];
  return counts.map((c) => ({ id: fold(c.value), label: words.get(fold(c.value)) ?? c.value, values: [c.value], icon: { kind: "glyph", glyph: "shape", color: null } }));
}

export interface LayerInput {
  source: string;
  name: string;
  spec: LayerSpec;
  /** The kind column the layer reads, given or inferred. */
  kind: string | null;
  /** Rows before the legend's own conditions. */
  reading: Rows | undefined;
}

function markerRows(s: MapSpec, own: Rows | undefined, out: LegendRow[]) {
  if (s.marker.style === "modulariot") {
    if (has(own, s.marker.condition)) {
      out.push({ id: "condition", label: "Condiciones", op: "in", column: s.marker.condition, scope: null, icon: image("conditions"), options: CONDITIONS.map(([v, label, img]) => ({ id: v, label, values: [v], icon: image(img) })) });
    }
    if (has(own, s.marker.speed)) {
      out.push({ id: "speed", label: "Marcadores", op: "in", column: s.marker.speed, scope: null, icon: image("pin_blue"), options: SPEEDS.map(([id, label, values, img]) => ({ id, label, values, icon: image(img) })) });
    }
  } else if (own && givesStates(s)) {
    const names = stateNames(s);
    const order: State[] = [...STATES].reverse();
    out.push({ id: "state", label: "Estado", op: "state", column: null, scope: null, icon: { kind: "glyph", glyph: "state", color: null }, options: order.map((st) => ({ id: st, label: names[st], values: [], state: st, icon: { kind: "glyph", glyph: "dot", color: stateColor(st) } })) });
  }
}

/** The legend rows of a map: its channels and facets from its own rows, then each shapes layer's kind. */
export function legendRows(s: MapSpec, own: Rows | undefined, layers: readonly LayerInput[] = []): LegendRow[] {
  const out: LegendRow[] = [];
  markerRows(s, own, out);
  for (const f of s.facets) {
    if (!has(own, f.column)) continue;
    const options = facetOptions(f, own!);
    if (options.length) out.push({ id: `facet:${f.column}`, label: f.label, op: "in", column: f.column, scope: null, icon: { kind: "glyph", glyph: f.glyph === "trip" ? "trip" : "funnel", color: null }, options });
  }
  for (const l of layers) {
    if (!has(l.reading, l.kind)) continue;
    const options = kindOptions(l.spec, l.kind, l.reading!);
    if (options.length > 1) out.push({ id: `kind:${l.source}`, label: l.name, op: "in", column: l.kind, scope: l.source, icon: { kind: "glyph", glyph: "shape", color: null }, options });
  }
  return out;
}

/** Whether `c` is the condition a legend row writes. */
export const writes = (row: LegendRow, c: Condition) => (row.op === "state" ? c.op === "state" : c.op === "in" && c.column === row.column);

/** The options of `row` that `conditions` select: an `in` option when any of its values is listed. */
export function selectedOf(row: LegendRow, conditions: readonly Condition[]): string[] {
  const c = conditions.find((x) => writes(row, x));
  if (!c) return [];
  if (c.op === "state") return row.options.filter((o) => o.state && c.states.includes(o.state)).map((o) => o.id);
  if (c.op !== "in") return [];
  const listed = new Set(c.values.map(fold));
  return row.options.filter((o) => o.values.some((v) => listed.has(fold(v)))).map((o) => o.id);
}

/** The condition a row writes for the chosen options, or null when none is chosen. */
export function conditionOf(row: LegendRow, selected: readonly string[], from: string): Condition | null {
  const chosen = row.options.filter((o) => selected.includes(o.id));
  if (!chosen.length) return null;
  if (row.op === "state") return { op: "state", states: chosen.map((o) => o.state!).filter(Boolean), label: row.label };
  const values = [...new Set(chosen.flatMap((o) => o.values))];
  const names = Object.fromEntries(chosen.flatMap((o) => o.values.map((v) => [v, o.label])));
  return { op: "in", column: row.column!, values, label: row.label, names, from };
}

/** `conditions` with the row's condition replaced, added or removed; null when there is no room for another. */
export function withSelection(conditions: readonly Condition[], row: LegendRow, selected: readonly string[], from: string): Condition[] | null {
  const next = conditionOf(row, selected, from);
  const i = conditions.findIndex((c) => writes(row, c));
  if (i >= 0) return next ? conditions.map((c, j) => (j === i ? next : c)) : conditions.filter((_, j) => j !== i);
  if (!next) return [...conditions];
  if (conditions.length >= MAX_CONDITIONS) return null;
  return [...conditions, next];
}

/** Where a legend row's choice goes: the filter node nearest the map on that input's branch, with the edges from the map up to it. */
export type LegendTarget = { kind: "filter"; node: FilterNode; edges: { id: string; up: boolean }[] } | { kind: "local" };

export function legendTarget(doc: BoardDoc, mapId: string, scope: string | null): LegendTarget {
  const map = doc.nodes[mapId];
  if (!isMapNode(map)) return { kind: "local" };
  const start = scope === null ? inputOf(doc, mapId) : layerInputsOf(doc, mapId).find((n) => n.id === scope);
  const edges: { id: string; up: boolean }[] = [];
  let below = mapId;
  let n = start;
  const seen = new Set<string>([mapId]);
  while (n && !seen.has(n.id)) {
    seen.add(n.id);
    const e = Object.values(doc.edges).find((x) => (x.from === n!.id && x.to === below) || (x.to === n!.id && x.from === below));
    if (e) edges.push({ id: e.id, up: e.from === below });
    if (isFilterNode(n)) return { kind: "filter", node: n, edges };
    below = n.id;
    n = inputOf(doc, n.id);
  }
  return { kind: "local" };
}
