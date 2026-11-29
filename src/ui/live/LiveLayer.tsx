import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { dropUnusedQueries, isLive, type LiveNode } from "../../board/document";
import { kindOf, KINDS, mapSpec } from "../../board/kinds";
import { describeLive } from "../../board/live";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import type { LiveClient } from "../../live/client";
import { Menu, type MenuEntry } from "../Menu";
import { useConnections, useOperations } from "./catalog";
import { QueryChip } from "./QueryChip";
import "./live.css";

interface Props {
  view: BoardView;
  store: BoardStore;
  live: LiveClient;
  overlay: HTMLElement;
  onEdit: (nodeId: string) => void;
  onToast: (message: string) => void;
}

function Chip(props: Readonly<Omit<React.ComponentProps<typeof QueryChip>, "connection" | "operation"> & { connections: ReturnType<typeof useConnections>["list"] }>) {
  const { connections, ...rest } = props;
  const ops = useOperations(props.query?.connectionId);
  return <QueryChip {...rest} connection={connections?.find((c) => c.id === props.query?.connectionId)} operation={ops?.find((o) => o.id === props.query?.operationId)} />;
}

/** Chips, the node menu and a text list of the live nodes of the open board. */
export function LiveLayer({ view, store, live, overlay, onEdit, onToast }: Readonly<Props>) {
  const doc = useSyncExternalStore(store.subscribe, store.get);
  useSyncExternalStore(live.subscribe, () => live.version);
  const { list: connections } = useConnections();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  const toggle = (id: string) => setOpen((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });

  useEffect(() => {
    view.onNodeMenu = (id, x, y) => setMenu({ id, x, y });
    view.onNodeOpen = toggle;
    return () => {
      view.onNodeMenu = null;
      view.onNodeOpen = null;
    };
  }, [view]);
  useLayoutEffect(() => view.refreshOverlays());

  const nodes = Object.values(doc.nodes).filter(isLive);
  const menuNode = menu ? doc.nodes[menu.id] : undefined;

  const changeKind = (n: LiveNode, kindId: string) => {
    const state = live.state(n.queryId);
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

  const items = (n: LiveNode): MenuEntry[] => {
    const paused = !!live.state(n.queryId)?.paused;
    return [
      { heading: "Ver como" },
      ...KINDS.map((k) => ({ label: k.label, aside: n.view.kind === k.id ? "Actual" : undefined, run: () => changeKind(n, k.id), disabled: n.view.kind === k.id })),
      "sep",
      { label: "Columnas y etiqueta…", run: () => onEdit(n.id) },
      { label: open.has(n.id) ? "Ocultar consulta" : "Mostrar consulta", run: () => toggle(n.id) },
      { label: "Actualizar ahora", run: () => live.refresh(n.queryId) },
      { label: paused ? "Reanudar" : "Pausar", run: () => live.pause(n.queryId, !paused) },
      "sep",
      {
        label: "Eliminar nodo",
        run: () =>
          store.edit((d) => {
            delete d.nodes[n.id];
            for (const [id, e] of Object.entries(d.edges)) if (e.from === n.id || e.to === n.id) delete d.edges[id];
            dropUnusedQueries(d);
          }),
      },
    ];
  };

  return (
    <>
      {createPortal(
        nodes.map((n) => (
          <Chip key={n.id} node={n} query={doc.queries[n.queryId]} state={live.state(n.queryId)} connections={connections}
            expanded={open.has(n.id)} onToggle={() => toggle(n.id)} store={store} live={live} />
        )),
        overlay,
      )}
      {menu && isLive(menuNode) && (
        <div className="node-menu" style={{ left: Math.min(menu.x, window.innerWidth - 248), top: Math.min(menu.y, window.innerHeight - 360) }}>
          <Menu label="Nodo vivo" items={items(menuNode)} onClose={() => setMenu(null)} />
        </div>
      )}
      <ul className="sr-only" aria-label="Nodos vivos">
        {nodes.map((n) => <li key={n.id}>{describeLive(n, live.state(n.queryId), view.liveEntry(n.id))}</li>)}
      </ul>
    </>
  );
}
