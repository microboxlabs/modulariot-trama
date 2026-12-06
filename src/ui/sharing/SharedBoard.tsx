import { useEffect, useMemo, useRef, useState } from "react";
import { Assets } from "../../board/assets";
import { BasemapLayer } from "../../board/basemap/layer";
import { fetchMapboxToken } from "../../board/basemap/token";
import { BoardStore } from "../../board/store";
import { BoardView } from "../../board/view";
import { LiveClient } from "../../live/client";
import type { SharingApi } from "../../sharing/api";
import type { View } from "../../sharing/contract";
import { ShareFeed, type FeedStatus } from "../../sharing/feed";
import { isDesktop } from "../../storage/storage";
import { SharedLayer } from "./SharedLayer";

interface Props {
  api: SharingApi;
  view: View;
  /** The document of a newer version, after a `version` event. */
  onView: (view: View) => void;
  onFeed: (status: FeedStatus) => void;
  onZoom: (percent: number) => void;
  onToast: (message: string) => void;
  boardRef: React.RefObject<BoardView | null>;
  live: (client: LiveClient) => void;
}

const noFiles = () => Promise.reject(new Error("Una pizarra compartida no guarda archivos."));

/** A shared board in view mode with its server's live updates; the same code in the web viewer and in the app. */
export function SharedBoard({ api, view, onView, onFeed, onZoom, onToast, boardRef, live: onLive }: Readonly<Props>) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayRef = useRef<HTMLDivElement>(null);
  const basemapRef = useRef<HTMLDivElement>(null);
  const [board, setBoard] = useState<BoardView | null>(null);
  const store = useMemo(() => new BoardStore(view.board), [view.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const assets = useMemo(
    () => new Assets({ read: (_board, name) => api.image(`/api/view/${encodeURIComponent(view.id)}/assets/${encodeURIComponent(name)}`), put: noFiles, prune: async () => {}, removeAll: async () => {} }),
    [api, view.id],
  );
  const callbacks = useRef({ onView, onFeed });
  callbacks.current = { onView, onFeed };

  const feed = useMemo(
    () =>
      new ShareFeed({
        api,
        shareId: view.id,
        onStatus: (s) => callbacks.current.onFeed(s),
        onVersion: () => {
          api.view(view.id).then((next) => callbacks.current.onView(next), () => callbacks.current.onFeed({ kind: "reconnecting", attempt: 1, inMs: 0 }));
        },
      }),
    [api, view.id],
  );
  const client = useMemo(() => LiveClient.create(feed, async () => [], { remote: true }), [feed]);

  useEffect(() => {
    feed.start();
    onLive(client);
    return () => {
      feed.stop();
      client.dispose();
    };
  }, [feed, client]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const next = view.board;
    if (store.get() === next) return;
    store.edit((d) => {
      d.title = next.title;
      d.nodes = next.nodes;
      d.edges = next.edges;
      d.frames = next.frames;
      d.queries = next.queries;
      d.updatedAt = next.updatedAt;
    });
  }, [store, view.board]);

  useEffect(() => client.setDoc(store.get()), [client, store, view.board]);
  useEffect(() => store.subscribe(() => client.setDoc(store.get())), [store, client]);

  useEffect(() => {
    const v = new BoardView(canvasRef.current!, store, onZoom);
    const layer = new BasemapLayer(basemapRef.current!, canvasRef.current!, (now) => (now ? v.drawNow() : v.redraw()), (c) => v.hoverAt(c), (c) => v.clickAt(c), overlayRef.current);
    v.setBasemaps(layer);
    v.setOverlay(overlayRef.current);
    v.setLive(client);
    v.setMode("view");
    v.fit(false);
    v.setAssets(assets);
    boardRef.current = v;
    setBoard(v);
    return () => {
      v.destroy();
      boardRef.current = null;
      setBoard(null);
    };
  }, [store, client, assets]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const layer = board?.basemapLayer();
    if (!layer) return;
    if (!isDesktop()) {
      layer.setToken(view.mapboxToken);
      return;
    }
    // The server's token is restricted to the viewer's web origin, which the desktop webview is not.
    let stale = false;
    void fetchMapboxToken().then((token) => {
      if (!stale) layer.setToken(token);
    });
    return () => {
      stale = true;
    };
  }, [board, view.mapboxToken]);

  return (
    <>
      <div ref={basemapRef} className="basemap-layer" />
      <canvas ref={canvasRef} className="board" />
      <div ref={overlayRef} className="live-overlay" />
      {board && overlayRef.current && <SharedLayer view={board} store={store} live={client} overlay={overlayRef.current} onToast={onToast} />}
    </>
  );
}
