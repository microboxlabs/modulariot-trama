// What a view node draws from: its rows after filters and legend conditions, and a map's layers. Shared by the board and the exports.
import { shownStatus, type LiveStatus, type QueryState } from "../live/client";
import type { Reading } from "../live/data";
import type { BoardDoc, BoardNode, BoardQuery, LiveNode } from "./document";
import type { Feeds, StateSource } from "./feed";
import type { Condition } from "./filter";
import type { DataLayer, LayerFeed } from "./kinds/geo/layer";
import { localFilterSchema, type MapSpec } from "./kinds/map.info";
import { legendRows, legendTarget, type LegendRow } from "./legend";
import { worstStatus, type LiveEntry } from "./live";
import { isMapNode, layerInputsOf, queryIdsOf, queryTitle } from "./query";

export const NO_CONDITIONS: readonly Condition[] = [];
const savedLegends = new WeakMap<object, readonly Condition[]>();

/** Legend conditions map `n` saves for its own rows (`scope` null) or a layer. */
export function savedLegend(n: BoardNode | undefined, scope: string | null): readonly Condition[] {
  if (!isMapNode(n)) return NO_CONDITIONS;
  const spec = n.view.spec as { filter?: unknown; layers?: { source?: unknown; filter?: unknown }[] };
  const raw = scope === null ? spec.filter : spec.layers?.find((l) => l?.source === scope)?.filter;
  if (raw === undefined) return NO_CONDITIONS;
  let parsed = savedLegends.get(raw as object);
  if (!parsed) {
    const r = localFilterSchema.safeParse(raw);
    parsed = r.success ? r.data : NO_CONDITIONS;
    if (raw && typeof raw === "object") savedLegends.set(raw, parsed);
  }
  return parsed;
}

/** Legend conditions a map without a filter above applies now: this session's, else the saved ones. */
export const localConditions = (feeds: Feeds, n: BoardNode, scope: string | null): readonly Condition[] => feeds.localOf(n.id, scope, savedLegend(n, scope));

/** The map's own legend conditions on its rows or a layer, while no filter node above takes them instead. */
export function appliedLegend(feeds: Feeds, doc: BoardDoc, n: BoardNode, scope: string | null): readonly Condition[] {
  const saved = localConditions(feeds, n, scope);
  return saved.length && legendTarget(doc, n.id, scope).kind === "local" ? saved : NO_CONDITIONS;
}

export type LayerVisible = (mapId: string, source: string) => boolean;

/** A layer's saved visibility. */
export function savedLayerVisible(doc: BoardDoc, mapId: string, source: string): boolean {
  const n = doc.nodes[mapId];
  const layers = isMapNode(n) ? (n.view.spec as { layers?: { source?: unknown; visible?: unknown }[] }).layers : undefined;
  return layers?.find((l) => l?.source === source)?.visible !== false;
}

/** A map's inputs after the first, each with its rows, state, visibility and query. */
export function layerFeedsOf(doc: BoardDoc, id: string, feeds: Feeds, live: StateSource | null, visible: LayerVisible): (LayerFeed & { state: QueryState | undefined; query: BoardQuery | undefined })[] {
  return layerInputsOf(doc, id).map((src) => {
    const state = feeds.state(doc, src.id, live);
    const qid = queryIdsOf(doc, src)[0];
    const query = qid ? doc.queries[qid] : undefined;
    return { source: src.id, reading: state?.reading, visible: visible(id, src.id), name: query ? queryTitle(query) : undefined, state, query };
  });
}

export interface LiveInputs {
  state: QueryState | undefined;
  /** The node's own rows, after a map's legend conditions. */
  own: Reading | undefined;
  /** A map's layers, after its legend conditions. */
  fed: LayerFeed[] | undefined;
  /** The worst state of a map and its layers, when it has layers. */
  dot: LiveStatus | undefined;
}

export function liveInputs(doc: BoardDoc, n: LiveNode, feeds: Feeds, live: StateSource | null, visible: LayerVisible): LiveInputs {
  const state = feeds.state(doc, n.id, live);
  const layers = isMapNode(n) ? layerFeedsOf(doc, n.id, feeds, live, visible) : undefined;
  const own = state?.reading && isMapNode(n) ? feeds.narrowed(n.id, null, state.reading, appliedLegend(feeds, doc, n, null)) : state?.reading;
  const fed = layers?.map(({ source: s, reading, visible: shown, name }) => ({ source: s, reading: reading && feeds.narrowed(n.id, s, reading, appliedLegend(feeds, doc, n, s)), visible: shown, name }));
  const dot = layers?.length ? layers.reduce((worst, l) => worstStatus(worst, shownStatus(l.state)), shownStatus(state)) : undefined;
  return { state, own, fed, dot };
}

/** The legend rows of map `id`: its channels and facets, from the rows before the legend's own conditions. */
export function legendOf(doc: BoardDoc, id: string, entry: LiveEntry | undefined, feeds: Feeds, live: StateSource | null): LegendRow[] {
  if (!isMapNode(doc.nodes[id]) || !entry?.spec) return [];
  const own = feeds.state(doc, id, live)?.reading;
  const model = entry.model as { layers?: DataLayer[] } | null;
  const layers = (model?.layers ?? []).filter((l) => l.kind === "shapes").map((l) => ({ source: l.source, name: l.name, spec: l.spec, kind: l.cols.kind, reading: feeds.state(doc, l.source, live)?.reading }));
  return legendRows(entry.spec as MapSpec, own, layers);
}
