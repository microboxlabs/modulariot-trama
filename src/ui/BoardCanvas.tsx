import { useEffect, useRef, useState } from "react";
import type { BoardStore } from "../board/store";
import { BoardView } from "../board/view";
import type { LiveClient } from "../live/client";
import { LiveLayer } from "./live/LiveLayer";
import type { PaletteState } from "./live/ComponentPalette";

interface Props {
  store: BoardStore;
  live: LiveClient;
  onZoom: (percent: number) => void;
  viewRef: React.RefObject<BoardView | null>;
  onEditLive: (nodeId: string) => void;
  onToast: (message: string) => void;
  onPalette: (request: PaletteState) => void;
}

export function BoardCanvas({ store, live, onZoom, viewRef, onEditLive, onToast, onPalette }: Readonly<Props>) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<BoardView | null>(null);

  useEffect(() => {
    const v = new BoardView(canvasRef.current!, store, onZoom);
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

  useEffect(() => {
    viewRef.current?.setStore(store);
  }, [store, viewRef]);

  return (
    <>
      <canvas ref={canvasRef} className="board" />
      <div ref={overlayRef} className="live-overlay" />
      {view && overlayRef.current && (
        <LiveLayer view={view} store={store} live={live} overlay={overlayRef.current} onEdit={onEditLive} onToast={onToast} />
      )}
    </>
  );
}
