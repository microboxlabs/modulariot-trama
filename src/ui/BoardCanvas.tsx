import { useEffect, useRef, useState } from "react";
import type { BoardMode } from "../board/access";
import type { Assets } from "../board/assets";
import type { NodeRef } from "../board/attach";
import type { BoardStore } from "../board/store";
import { BoardView } from "../board/view";
import { BasemapLayer } from "../board/basemap/layer";
import { fetchMapboxToken, tokenKey } from "../board/basemap/token";
import type { LiveClient } from "../live/client";
import type { PrepClient } from "../prep/client";
import type { Miniatures } from "../prep/miniatures";
import { LiveLayer } from "./live/LiveLayer";
import { NoteEditing } from "./note/NoteEditing";
import { FileDrop } from "./prep/FileDrop";
import type { PaletteState } from "./live/ComponentPalette";
import type { PresenceHub } from "../agent/presence";
import type { ExportScope } from "./ExportDialog";

interface Props {
  store: BoardStore;
  live: LiveClient;
  prep: PrepClient;
  miniatures: Miniatures;
  assets: Assets;
  presence: PresenceHub;
  mode: BoardMode;
  following: boolean;
  onFollowChange: (on: boolean) => void;
  onZoom: (percent: number) => void;
  viewRef: React.RefObject<BoardView | null>;
  onEditLive: (nodeId: string) => void;
  onToast: (message: string) => void;
  onPalette: (request: PaletteState) => void;
  onAttach: (refs: NodeRef[]) => void;
  onOpenConnections: () => void;
  onExport: (scope: ExportScope) => void;
  onColors: () => void;
  onOpenBoard: (id: string) => void;
}

export function BoardCanvas({ store, live, prep, miniatures, assets, presence, mode, following, onFollowChange, onZoom, viewRef, onEditLive, onToast, onPalette, onAttach, onOpenConnections, onExport, onColors, onOpenBoard }: Readonly<Props>) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const basemapRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<BoardView | null>(null);

  useEffect(() => {
    const v = new BoardView(canvasRef.current!, store, onZoom);
    const layer = new BasemapLayer(basemapRef.current!, canvasRef.current!, (now) => (now ? v.drawNow() : v.redraw()), (client) => v.hoverAt(client), (client) => v.clickAt(client), overlayRef.current);
    v.setBasemaps(layer);
    v.setOverlay(overlayRef.current);
    v.setLive(live);
    viewRef.current = v;
    setView(v);
    return () => {
      v.destroy();
      viewRef.current = null;
      setView(null);
    };
    // The view is created once; a new board is handed over with setStore below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (view) view.onPalette = onPalette;
  }, [view, onPalette]);

  useEffect(() => view?.setMode(mode), [view, mode]);

  useEffect(() => {
    const layer = view?.basemapLayer();
    if (!layer) return;
    let key: string | null = null;
    let seq = 0;
    const load = () => {
      const next = tokenKey(live.connections);
      if (next === key) return;
      key = next;
      const mine = ++seq;
      void fetchMapboxToken().then((token) => mine === seq && layer.setToken(token));
    };
    load();
    const off = live.subscribe(load);
    return () => {
      off();
    };
  }, [view, live]);

  useEffect(() => view?.setAssets(assets), [view, assets]);

  useEffect(() => view?.setPrep(prep), [view, prep]);

  useEffect(() => {
    if (!view) return;
    view.setMiniatures(miniatures);
    view.onOpenBoard = onOpenBoard;
    return () => {
      view.setMiniatures(null);
      view.onOpenBoard = null;
    };
  }, [view, miniatures, onOpenBoard]);

  useEffect(() => {
    if (!view) return;
    view.setPresence(presence);
    const off = presence.subscribe(() => view.redraw());
    return () => {
      off();
      view.setPresence(null);
    };
  }, [view, presence]);

  useEffect(() => {
    if (!view) return;
    view.onFollowChange = onFollowChange;
    view.setFollow(following);
  }, [view, following, onFollowChange]);

  useEffect(() => {
    viewRef.current?.setStore(store);
  }, [store, viewRef]);

  return (
    <>
      <div ref={basemapRef} className="basemap-layer" />
      <canvas ref={canvasRef} className="board" />
      <div ref={overlayRef} className="live-overlay" />
      {view && overlayRef.current && (
        <LiveLayer view={view} store={store} live={live} prep={prep} miniatures={miniatures} onOpenBoard={onOpenBoard} overlay={overlayRef.current} mode={mode} onEdit={onEditLive} onToast={onToast} onAttach={onAttach} onOpenConnections={onOpenConnections} onExport={onExport} onColors={onColors} />
      )}
      {view && <NoteEditing view={view} store={store} assets={assets} onToast={onToast} />}
      {view && <FileDrop view={view} store={store} prep={prep} mode={mode} onToast={onToast} />}
    </>
  );
}
