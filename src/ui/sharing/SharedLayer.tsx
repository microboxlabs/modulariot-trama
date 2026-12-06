import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { isLive } from "../../board/document";
import type { NodeAction } from "../../board/kinds/types";
import { describeLive } from "../../board/live";
import { layerInputsOf, queryTitle, sourceOf } from "../../board/query";
import { layersFailed, MapLayersButton, MapLayersMenu, mapSpecOf } from "../live/MapLayers";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import type { LiveClient } from "../../live/client";
import { openExternal } from "../external";
import { Menu } from "../Menu";
import { MarkCards, useMarkCards, type RunLookup } from "../live/MarkCard";
import { MapLegend } from "../live/MapLegend";
import { MapSearch } from "../live/MapSearch";
import "../live/live.css";

interface Props {
  view: BoardView;
  store: BoardStore;
  live: LiveClient;
  overlay: HTMLElement;
  onToast: (message: string) => void;
}

/** Overlays and menus of the views of a shared board: maps, row links and copy. Data nodes are not drawn; nothing is stored. */
export function SharedLayer({ view, store, live, overlay, onToast }: Readonly<Props>) {
  const doc = useSyncExternalStore(store.subscribe, store.get);
  useSyncExternalStore(live.subscribe, () => live.version);
  useSyncExternalStore(view.feeds.subscribe, () => view.feeds.version);
  const [search, setSearch] = useState<string | null>(null);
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
    view.onNodeAction = runAction;
    view.onOpenLink = openExternal;
    view.onMapSearch = setSearch;
    view.connectionOf = () => undefined;
    return () => {
      view.onMapSearch = null;
      view.onNodeAction = null;
      view.onOpenLink = null;
    };
  }, [view, runAction]);
  useLayoutEffect(() => view.refreshOverlays());

  const views = Object.values(doc.nodes).filter(isLive);
  const layered = views.filter((n) => n.view.kind === "map" && layerInputsOf(doc, n.id).length > 0);
  const layersNode = layersMenu ? doc.nodes[layersMenu.id] : undefined;
  const layersSpec = isLive(layersNode) ? mapSpecOf(layersNode.view.spec) : null;

  return (
    <>
      {createPortal(
        <>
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
      {actionMenu && (
        <div className="node-menu" style={{ left: Math.min(actionMenu.x, window.innerWidth - 248), top: Math.min(actionMenu.y, window.innerHeight - 200) }}>
          <Menu
            label="Acciones de la fila"
            items={actionMenu.items.map((it) => ({ label: it.label, hint: it.hint, disabled: !it.action, run: () => it.action && runAction(actionMenu.id, it.action, actionMenu.x, actionMenu.y) }))}
            onClose={() => setActionMenu(null)}
          />
        </div>
      )}
      <ul className="sr-only" aria-label="Vistas">
        {views.map((n) => {
          const source = sourceOf(doc, n.id);
          return <li key={n.id}>{describeLive(n, view.feedState(n.id), view.liveEntry(n.id), !source)}</li>;
        })}
      </ul>
    </>
  );
}
