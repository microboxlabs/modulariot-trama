import { useEffect, useRef } from "react";
import type { BoardStore } from "../board/store";
import { BoardView } from "../board/view";

interface Props {
  store: BoardStore;
  onZoom: (percent: number) => void;
  viewRef: React.RefObject<BoardView | null>;
}

export function BoardCanvas({ store, onZoom, viewRef }: Props) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const view = new BoardView(canvasRef.current!, store, onZoom);
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // The view is created once; a new board is handed over with setStore below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    viewRef.current?.setStore(store);
  }, [store, viewRef]);

  return <canvas ref={canvasRef} className="board" />;
}
