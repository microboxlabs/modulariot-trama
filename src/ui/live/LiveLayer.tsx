import { useCallback, useEffect, useLayoutEffect, useMemo, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { allowedEntries, type BoardAction, type BoardMode } from "../../board/access";
import type { NodeRef } from "../../board/attach";
import { dropUnusedQueries, isLive, isQueryNode, PROJECT_SCOPED, type BoardDoc, type BoardNode, type LiveNode, type QueryNode } from "../../board/document";
import { kindOf, KINDS, mapSpec } from "../../board/kinds";
import { describeLive } from "../../board/live";
import { isExpanded, layerInputsOf, queryTitle, sourceOf } from "../../board/query";
import { metaLine } from "../../board/querynode";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import { shownStatus, type LiveClient } from "../../live/client";
import type { NodeAction } from "../../board/kinds/types";
import { openExternal } from "../external";
import { Menu, type MenuEntry } from "../Menu";
import { compatible } from "./catalog";
import { ConnectionPicker } from "./ConnectionPicker";
import { MarkCards, useMarkCards, type RunLookup } from "./MarkCard";
import { draftOf, drafts, sameDraft } from "./draft";
import { QueryEditor, QueryReader, togglePause } from "./QueryEditor";
import { ATTACH_KEYS, PALETTE_KEYS } from "./keys";
import { FilterOverlay, filterLine } from "./FilterNode";
import { MapLegend } from "./MapLegend";
import { MapSearch } from "./MapSearch";
import { layersFailed, MapLayersButton, MapLayersMenu, mapSpecOf } from "./MapLayers";
import { EMPTY_FILTER, isFilterNode, type FilterNode } from "../../board/filter";
import { isDataNode } from "../../board/presentation";
import { isPrepNode, PREP_LABEL, type PrepNode } from "../../board/prep";
import type { ExportScope } from "../ExportDialog";
import type { PrepClient } from "../../prep/client";
import type { Miniatures } from "../../prep/miniatures";
import { Sheet } from "../prep/Sheet";
import { openSheet } from "../prep/sheetState";
import "./live.css";
import "../prep/prep.css";

interface Props {
  view: BoardView;
  store: BoardStore;
  live: LiveClient;
  prep: PrepClient;
  miniatures: Miniatures;
  onOpenBoard: (id: string) => void;
  overlay: HTMLElement;
  mode: BoardMode;
  onEdit: (nodeId: string) => void;
  onToast: (message: string) => void;
  onAttach: (refs: NodeRef[]) => void;
  onOpenConnections: () => void;
  onExport: (scope: ExportScope) => void;
  onColors: () => void;
}

const FoldIcon = () => (
  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M4 10l4-4l4 4" />
  </svg>
);

function removeNode(store: BoardStore, id: string) {
  store.edit((d) => {
    delete d.nodes[id];
    for (const [eid, e] of Object.entries(d.edges)) if (e.from === id || e.to === id) delete d.edges[eid];
    dropUnusedQueries(d);
  });
}

type Entry = (Exclude<MenuEntry, "sep"> & { needs?: BoardAction }) | "sep";

function QueryOverlay({ n, doc, store, view, live, mode }: Readonly<{ n: QueryNode; doc: BoardDoc; store: BoardStore; view: BoardView; live: LiveClient; mode: BoardMode }>) {
  const q = doc.queries[n.queryId];
  if (!q) return null;
  const open = isExpanded(n);
  const missing = mode === "edit" && !!live.connections && !live.connections.some((c) => c.id === q.connectionId);
  if (!open && !missing) return null;
  return (
    <div className={open ? "qnode open" : "qnode"} data-node={n.id}>
      {open ? (
        <>
          <button className="qn-fold" onClick={() => view.toggleQuery(n.id, false)} aria-label="Plegar la consulta" title="Plegar">
            <FoldIcon />
          </button>
          {mode === "edit" ? (
            <QueryEditor store={store} view={view} live={live} nodeId={n.id} queryId={n.queryId} query={q} state={live.state(n.queryId)} />
          ) : (
            <QueryReader live={live} queryId={n.queryId} query={q} state={live.state(n.queryId)} />
          )}
        </>
      ) : (
        <div className="qn-pill-pick">
          <ConnectionPicker store={store} live={live} queryId={n.queryId} query={q} options={compatible(live.connections, q.kind)} compact />
        </div>
      )}
    </div>
  );
}

function menuTargets(view: BoardView, id: string): string[] {
  const selected = view.selectedIds();
  return selected.includes(id) ? selected : [id];
}

function menuLabel(count: number, node: BoardNode | undefined): string {
  if (count > 1) return "Selección";
  if (isQueryNode(node)) return "Consulta";
  if (isFilterNode(node)) return "Filtro";
  if (isPrepNode(node)) return PREP_LABEL[node.kind];
  if (isLive(node)) return "Vista";
  return "Nota";
}

const filterSpecHas = (view: BoardView, n: FilterNode) => {
  const s = view.feeds.specOf(n);
  return s.conditions.length > 0 || s.text !== "";
};

/** The menu entry that exports the nodes of a selection that exports draw, or the one node left. */
function exportEntry(shownIds: string[], onExport: (scope: ExportScope) => void): Entry {
  if (shownIds.length > 1) return { label: `Exportar ${shownIds.length} como imagen…`, run: () => onExport({ kind: "selection", ids: shownIds }) };
  return { label: "Exportar como imagen…", run: () => shownIds.length === 1 && onExport({ kind: "node", id: shownIds[0] }) };
}

/** The editors of open query nodes, the node menus and a text list of the live board for assistive tech. */
export function LiveLayer({ view, store, live, prep, miniatures, onOpenBoard, overlay, mode, onEdit, onToast, onAttach, onOpenConnections, onExport, onColors }: Readonly<Props>) {
  const doc = useSyncExternalStore(store.subscribe, store.get);
  useSyncExternalStore(live.subscribe, () => live.version);
  useSyncExternalStore(view.feeds.subscribe, () => view.feeds.version);
  const [search, setSearch] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const [boardMenu, setBoardMenu] = useState<{ at: { x: number; y: number }; x: number; y: number } | null>(null);
  const [actionMenu, setActionMenu] = useState<{ id: string; x: number; y: number; items: Extract<NodeAction, { kind: "menu" }>["items"] } | null>(null);
  const [layersMenu, setLayersMenu] = useState<{ id: string; x: number; y: number } | null>(null);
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
    else if (a.kind === "attach_row") onAttach([{ nodeId: id, row: { column: a.column, key: a.key } }]);
    else if (a.kind === "open_connections") onOpenConnections();
    else if (a.kind === "menu") setActionMenu({ id, x, y, items: a.items });
  }, [onAttach, onToast, onOpenConnections, take]);

  useEffect(() => {
    if (mode === "view") setBoardMenu(null);
  }, [mode]);

  useEffect(() => {
    view.onNodeMenu = (id, x, y) => setMenu({ id, x, y });
    view.onBoardMenu = (at, x, y) => setBoardMenu({ at, x, y });
    view.onNodeOpen = onEdit;
    view.onNodeAction = runAction;
    view.onMapSearch = setSearch;
    view.connectionOf = (id) => {
      const list = live.connections;
      if (!list) return undefined;
      const c = list.find((x) => x.id === id);
      return c ? { name: c.name, type: c.type } : null;
    };
    view.queryStale = (id) => {
      const d = store.get();
      const n = d.nodes[id];
      const q = isQueryNode(n) ? d.queries[n.queryId] : undefined;
      const draft = drafts.get(id);
      return !!q && !!draft && !sameDraft(draft, draftOf(q));
    };
    return () => {
      view.onNodeMenu = null;
      view.onBoardMenu = null;
      view.onNodeOpen = null;
      view.onNodeAction = null;
      view.onMapSearch = null;
      view.queryStale = () => false;
    };
  }, [view, live, store, onEdit, runAction]);
  useLayoutEffect(() => view.refreshOverlays());

  useEffect(() => {
    view.onPrepSheet = (id) => openSheet(view, id, "out");
    const off = prep.onRunDone((board) => {
      const d = store.get();
      if (d.id !== board) return;
      for (const [id, q] of Object.entries(d.queries)) if (q.connectionId === PROJECT_SCOPED) live.refresh(id);
    });
    return () => {
      view.onPrepSheet = null;
      off();
    };
  }, [view, prep, store, live]);

  const queryNodes = Object.values(doc.nodes).filter(isQueryNode);
  const filters = Object.values(doc.nodes).filter(isFilterNode);
  const sheets = Object.values(doc.nodes).filter((n) => isPrepNode(n) && n.spec.expanded === true) as PrepNode[];
  const views = Object.values(doc.nodes).filter(isLive);
  const allMaps = views.filter((n) => n.view.kind === "map");
  const maps = mode === "edit" ? allMaps : allMaps.filter((n) => layerInputsOf(doc, n.id).length > 0);
  const withButton = new Set(maps.map((n) => n.id));
  const layersNode = layersMenu ? doc.nodes[layersMenu.id] : undefined;
  const layersSpec = isLive(layersNode) ? mapSpecOf(layersNode.view.spec) : null;
  const menuNode = menu ? doc.nodes[menu.id] : undefined;

  const changeKind = (n: LiveNode, kindId: string) => {
    const state = view.feedState(n.id);
    const from = view.liveEntry(n.id)?.spec ?? n.view.spec;
    const r = mapSpec(from, kindId, state?.reading);
    if ("problem" in r) {
      onToast(`«${kindOf(kindId)?.label}» necesita columnas que esta consulta no tiene.`);
      return;
    }
    store.edit((d) => {
      const node = d.nodes[n.id];
      if (node) node.view = { kind: kindId, spec: r.spec };
    });
  };

  const viewItems = (n: LiveNode): Entry[] => [
    { heading: "Ver como", needs: "editView" },
    ...KINDS.map((k) => ({ label: k.label, aside: n.view.kind === k.id ? "Actual" : undefined, run: () => changeKind(n, k.id), disabled: n.view.kind === k.id, needs: "editView" as const })),
    "sep",
    { label: "Columnas y etiqueta…", run: () => onEdit(n.id), needs: "editView" },
    "sep",
    { label: "Eliminar vista", run: () => removeNode(store, n.id), needs: "delete" },
  ];

  const queryItems = (n: QueryNode): Entry[] => {
    const q = doc.queries[n.queryId];
    return [
      { label: isExpanded(n) ? "Plegar" : "Desplegar", run: () => view.toggleQuery(n.id), needs: "expand" },
      { label: "Actualizar ahora", run: () => live.refresh(n.queryId), disabled: shownStatus(live.state(n.queryId)) === "sin_definir", needs: "refresh" },
      { label: q?.paused ? "Reanudar" : "Pausar", run: () => togglePause(store, n.queryId), needs: "editQuery" },
      { label: "Agregar vista…", run: () => view.onPalette?.({ viewsOnly: true, queryNodeId: n.id }), needs: "add" },
      "sep",
      { label: "Eliminar consulta", hint: "Sus vistas quedan sin consulta", run: () => removeNode(store, n.id), needs: "delete" },
    ];
  };

  const filterItems = (n: FilterNode): Entry[] => [
    { label: "Agregar vista…", run: () => view.onPalette?.({ viewsOnly: true, queryNodeId: n.id }), needs: "add" },
    { label: "Quitar las condiciones", run: () => store.edit((d) => { if (d.nodes[n.id]) d.nodes[n.id].spec = { ...EMPTY_FILTER, conditions: [] }; }), disabled: !filterSpecHas(view, n), needs: "editView" },
    { label: "Restablecer", hint: "Vuelve a las condiciones de la pizarra", run: () => view.feeds.reset(n.id), disabled: !view.feeds.overridden(n) },
    "sep",
    { label: "Eliminar filtro", hint: "Sus vistas quedan sin consulta", run: () => removeNode(store, n.id), needs: "delete" },
  ];

  const menuIds = menu ? menuTargets(view, menu.id) : [];
  const attachItem: Entry = {
    label: menuIds.length > 1 ? `Agregar ${menuIds.length} a la conversación` : "Agregar a la conversación",
    aside: ATTACH_KEYS,
    run: () => onAttach(menuIds.map((nodeId) => ({ nodeId }))),
    needs: "attach",
  };
  const noteItems = (n: { id: string }): Entry[] => [{ label: "Eliminar nota", run: () => removeNode(store, n.id), needs: "delete" }];
  const shownIds = menuIds.filter((id) => !isDataNode(doc.nodes[id]));
  const exportItem = exportEntry(shownIds, onExport);
  const selectionItems = shownIds.length ? [attachItem, exportItem] : [attachItem];

  let items: MenuEntry[] | null = null;
  if (menuNode && menuIds.length > 1) items = allowedEntries(mode, selectionItems);
  else if (isQueryNode(menuNode)) items = allowedEntries(mode, [attachItem, "sep", ...queryItems(menuNode)]);
  else if (isLive(menuNode)) items = allowedEntries(mode, [attachItem, exportItem, "sep", ...viewItems(menuNode)]);
  else if (isFilterNode(menuNode)) items = allowedEntries(mode, filterItems(menuNode));
  else if (isPrepNode(menuNode)) items = allowedEntries(mode, [attachItem, "sep", { label: `Eliminar ${menuLabel(1, menuNode).toLowerCase()}`, run: () => removeNode(store, menuNode.id), needs: "delete" }]);
  else if (menuNode) items = allowedEntries(mode, [attachItem, exportItem, "sep", ...noteItems(menuNode)]);
  if (items?.length === 0) items = null;

  return (
    <>
      {createPortal(
        <>
          {queryNodes.map((n) => <QueryOverlay key={n.id} n={n} doc={doc} store={store} view={view} live={live} mode={mode} />)}
          {sheets.map((n) => <Sheet key={n.id} node={n} doc={doc} view={view} store={store} prep={prep} miniatures={miniatures} onOpenBoard={onOpenBoard} onToast={onToast} />)}
          {filters.map((n) => <FilterOverlay key={n.id} n={n} doc={doc} view={view} store={store} overlay={overlay} editable={mode === "edit"} />)}
          {allMaps.map((n) => <MapLegend key={`legend-${n.id}`} view={view} id={n.id} onToast={onToast} />)}
          {allMaps.map((n) => (
            <MapSearch key={n.id} view={view} id={n.id} open={search === n.id} besideLayers={withButton.has(n.id)} onOpen={(o) => setSearch(o ? n.id : null)}
              onPick={(key) => {
                view.goToMark(n.id, key);
                cards.open({ id: n.id, key });
              }} />
          ))}
          {maps.map((n) => <MapLayersButton key={n.id} id={n.id} failed={layersFailed(view, n.id)} onOpen={setLayersMenu} />)}
          <MarkCards view={view} card={cards.card} opened={cards.opened} onCard={cards.open} onAction={runAction} lookup={lookup} />
        </>,
        overlay,
      )}
      {layersMenu && layersSpec && <MapLayersMenu view={view} store={store} at={layersMenu} spec={layersSpec} editable={mode === "edit"} onClose={() => setLayersMenu(null)} />}
      {menu && items && (
        <div className="node-menu" style={{ left: Math.min(menu.x, window.innerWidth - 248), top: Math.min(menu.y, window.innerHeight - 320) }}>
          <Menu label={menuLabel(menuIds.length, menuNode)} items={items} onClose={() => setMenu(null)} />
        </div>
      )}
      {boardMenu && (
        <div className="board-menu" style={{ left: Math.min(boardMenu.x, window.innerWidth - 248), top: Math.min(boardMenu.y, window.innerHeight - 150) }}>
          <Menu
            label="Pizarra"
            items={[
              { label: "Agregar componente…", aside: PALETTE_KEYS, run: () => view.onPalette?.({ at: boardMenu.at }) },
              { label: "Nueva nota", run: () => view.addNoteAt(boardMenu.at) },
              "sep",
              { label: "Colores de la pizarra…", run: onColors },
              { label: "Exportar como imagen…", run: () => onExport({ kind: "board" }) },
            ]}
            onClose={() => setBoardMenu(null)}
          />
        </div>
      )}
      {actionMenu && (
        <div className="node-menu" style={{ left: Math.min(actionMenu.x, window.innerWidth - 248), top: Math.min(actionMenu.y, window.innerHeight - 200) }}>
          <Menu
            label="Acciones de la fila"
            items={actionMenu.items.map((it) => ({
              label: it.label,
              hint: it.hint,
              disabled: !it.action,
              run: () => it.action && runAction(actionMenu.id, it.action, actionMenu.x, actionMenu.y),
            }))}
            onClose={() => setActionMenu(null)}
          />
        </div>
      )}
      <ul className="sr-only" aria-label="Consultas y vistas">
        {queryNodes.map((n) => {
          const q = doc.queries[n.queryId];
          const state = live.state(n.queryId);
          const connection = live.connections?.find((c) => c.id === q?.connectionId);
          const meta = metaLine({ connection: connection && { name: connection.name, type: connection.type }, status: shownStatus(state), state, now: Date.now(), query: q });
          return <li key={n.id}>Consulta «{queryTitle(q)}»: {meta}</li>;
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
