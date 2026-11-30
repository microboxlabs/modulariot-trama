import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { isLive, isQueryNode, type QueryNode } from "../../board/document";
import type { NodeAction } from "../../board/kinds/types";
import { describeLive } from "../../board/live";
import { isExpanded, layerInputsOf, queryTitle, sourceOf } from "../../board/query";
import { layersFailed, MapLayersButton, MapLayersMenu, mapSpecOf } from "../live/MapLayers";
import { metaLine } from "../../board/querynode";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import { shownStatus, STATUS_LABEL, type LiveClient } from "../../live/client";
import { openExternal } from "../external";
import { Menu, type MenuEntry } from "../Menu";
import { MarkCards, useMarkCards, type RunLookup } from "../live/MarkCard";
import { FilterOverlay, filterLine } from "../live/FilterNode";
import { MapLegend } from "../live/MapLegend";
import { MapSearch } from "../live/MapSearch";
import { isFilterNode } from "../../board/filter";
import "../live/live.css";

interface Props {
  view: BoardView;
  store: BoardStore;
  live: LiveClient;
  overlay: HTMLElement;
  onToast: (message: string) => void;
}

const FoldIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 10l4-4l4 4" />
  </svg>
);

/** An open query node of a shared board: its title and state, never its statement. */
function SharedQuery({ n, store, view, live }: Readonly<{ n: QueryNode; store: BoardStore; view: BoardView; live: LiveClient }>) {
  const q = store.get().queries[n.queryId];
  if (!q || !isExpanded(n)) return null;
  const state = live.state(n.queryId);
  const status = shownStatus(state);
  const meta = metaLine({ connection: undefined, status, state, now: Date.now(), query: q, expanded: true });
  return (
    <div className="qnode open" data-node={n.id}>
      <button className="qn-fold" onClick={() => view.toggleQuery(n.id, false)} aria-label="Plegar la consulta" title="Plegar">
        <FoldIcon />
      </button>
      <div className="qn-body shared-query">
        <p className="qn-read-title">{queryTitle(q)}</p>
        <p className="qn-status">{STATUS_LABEL[status]}{meta ? ` · ${meta}` : ""}</p>
        <p className="qn-hint">Cada {q.refresh.everySeconds} s. La consulta corre en el servidor de quien compartió la pizarra.</p>
      </div>
    </div>
  );
}

/** Overlays and menus of a shared board in view mode: query state, folding, row links and copy. Nothing is stored. */
export function SharedLayer({ view, store, live, overlay, onToast }: Readonly<Props>) {
  const doc = useSyncExternalStore(store.subscribe, store.get);
  useSyncExternalStore(live.subscribe, () => live.version);
  useSyncExternalStore(view.feeds.subscribe, () => view.feeds.version);
  const [search, setSearch] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [layersMenu, setLayersMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [actionMenu, setActionMenu] = useState<{ id: string; x: number; y: number; items: Extract<NodeAction, { kind: "menu" }>["items"] } | null>(null);

  const cards = useMarkCards(view);
  const { take } = cards;
  const lookup = useMemo(() => ({
    run: ((nodeId, l, key, signal) => live.lookup(l.query, l.parameter, nodeId, key, signal)) as RunLookup,
    title: (queryId: string) => queryTitle(store.get().queries[queryId]),
  }), [live, store]);

  const runAction = useCallback((id: string, a: NodeAction, x: number, y: number) => {
    if (take(id, a)) return;
    if (a.kind === "open_url") openExternal(a.url);
    else if (a.kind === "copy") navigator.clipboard.writeText(a.text).then(() => onToast("Copiado"), () => onToast("No se pudo copiar."));
    else if (a.kind === "menu") setActionMenu({ id, x, y, items: a.items.filter((it) => !it.action || it.action.kind === "open_url" || it.action.kind === "copy") });
  }, [onToast, take]);

  useEffect(() => {
    view.onNodeMenu = (id, x, y) => setMenu({ id, x, y });
    view.onNodeAction = runAction;
    view.onOpenLink = openExternal;
    view.onMapSearch = setSearch;
    view.connectionOf = () => undefined;
    return () => {
      view.onMapSearch = null;
      view.onNodeMenu = null;
      view.onNodeAction = null;
      view.onOpenLink = null;
    };
  }, [view, runAction]);
  useLayoutEffect(() => view.refreshOverlays());

  const queryNodes = Object.values(doc.nodes).filter(isQueryNode);
  const views = Object.values(doc.nodes).filter(isLive);
  const filters = Object.values(doc.nodes).filter(isFilterNode);
  const layered = views.filter((n) => n.view.kind === "map" && layerInputsOf(doc, n.id).length > 0);
  const layersNode = layersMenu ? doc.nodes[layersMenu.id] : undefined;
  const layersSpec = isLive(layersNode) ? mapSpecOf(layersNode.view.spec) : null;
  const menuNode = menu ? doc.nodes[menu.id] : undefined;
  let items: MenuEntry[] | null = null;
  if (isQueryNode(menuNode)) items = [{ label: isExpanded(menuNode) ? "Plegar" : "Desplegar", run: () => view.toggleQuery(menuNode.id) }];
  else if (isFilterNode(menuNode)) items = [{ label: "Restablecer", hint: "Vuelve a las condiciones publicadas", run: () => view.feeds.reset(menuNode.id), disabled: !view.feeds.overridden(menuNode) }];

  return (
    <>
      {createPortal(
        <>
          {queryNodes.map((n) => <SharedQuery key={n.id} n={n} store={store} view={view} live={live} />)}
          {filters.map((n) => <FilterOverlay key={n.id} n={n} doc={doc} view={view} store={store} overlay={overlay} editable={false} />)}
          {layered.map((n) => <MapLayersButton key={n.id} id={n.id} failed={layersFailed(view, n.id)} onOpen={setLayersMenu} />)}
          {views.filter((n) => n.view.kind === "map").map((n) => <MapLegend key={`legend-${n.id}`} view={view} id={n.id} onToast={onToast} />)}
          {views.filter((n) => n.view.kind === "map").map((n) => (
            <MapSearch key={n.id} view={view} id={n.id} open={search === n.id} besideLayers={layered.includes(n)} onOpen={(o) => setSearch(o ? n.id : null)}
              onPick={(key) => {
                view.goToMark(n.id, key);
                cards.open({ id: n.id, key });
              }} />
          ))}
          <MarkCards view={view} card={cards.card} opened={cards.opened} onCard={cards.open} onAction={runAction} lookup={lookup} />
        </>,
        overlay,
      )}
      {layersMenu && layersSpec && <MapLayersMenu view={view} store={store} at={layersMenu} spec={layersSpec} editable={false} onClose={() => setLayersMenu(null)} />}
      {menu && items && (
        <div className="node-menu" style={{ left: Math.min(menu.x, window.innerWidth - 248), top: Math.min(menu.y, window.innerHeight - 120) }}>
          <Menu label={isFilterNode(menuNode) ? "Filtro" : "Consulta"} items={items} onClose={() => setMenu(null)} />
        </div>
      )}
      {actionMenu && (
        <div className="node-menu" style={{ left: Math.min(actionMenu.x, window.innerWidth - 248), top: Math.min(actionMenu.y, window.innerHeight - 200) }}>
          <Menu
            label="Acciones de la fila"
            items={actionMenu.items.map((it) => ({ label: it.label, hint: it.hint, disabled: !it.action, run: () => it.action && runAction(actionMenu.id, it.action, actionMenu.x, actionMenu.y) }))}
            onClose={() => setActionMenu(null)}
          />
        </div>
      )}
      <ul className="sr-only" aria-label="Consultas y vistas">
        {queryNodes.map((n) => {
          const q = doc.queries[n.queryId];
          return <li key={n.id}>Consulta «{queryTitle(q)}»: {STATUS_LABEL[shownStatus(live.state(n.queryId))]}</li>;
        })}
        {filters.map((n) => <li key={n.id}>{filterLine(view, live, doc, n)}</li>)}
        {views.map((n) => {
          const source = sourceOf(doc, n.id);
          return <li key={n.id}>{describeLive(n, view.feedState(n.id), view.liveEntry(n.id), !source)}</li>;
        })}
      </ul>
    </>
  );
}
