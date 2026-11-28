import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { BRAND } from "../brand";
import { emptyBoard, type BoardSummary } from "../board/document";
import { BoardStore } from "../board/store";
import type { BoardView, PerfStats } from "../board/view";
import { createStorage, isDesktop } from "../storage/storage";
import { BoardCanvas } from "./BoardCanvas";

const noSubscribe = () => () => {};
const relative = new Intl.RelativeTimeFormat("es", { numeric: "auto" });

function ago(iso: string) {
  const s = (new Date(iso).getTime() - Date.now()) / 1000;
  if (Math.abs(s) < 60) return "recién";
  if (Math.abs(s) < 3600) return relative.format(Math.round(s / 60), "minute");
  if (Math.abs(s) < 86400) return relative.format(Math.round(s / 3600), "hour");
  return relative.format(Math.round(s / 86400), "day");
}

function Mark() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
      <rect x="1" y="1" width="22" height="22" rx="6" fill="var(--ink)" />
      <rect x="5.5" y="5.5" width="13" height="13" rx="3" fill="none" stroke="#8a8a8a" strokeWidth="1.3" />
      <rect x="8.75" y="8.75" width="6.5" height="6.5" rx="1.6" fill="none" stroke="#d4d4d4" strokeWidth="1.3" />
      <rect x="10.9" y="10.9" width="2.2" height="2.2" rx="0.6" fill="var(--accent)" />
    </svg>
  );
}

export function App() {
  const storage = useMemo(createStorage, []);
  const desktop = useMemo(isDesktop, []);
  const [boards, setBoards] = useState<BoardSummary[]>([]);
  const [store, setStore] = useState<BoardStore | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [zoom, setZoom] = useState(100);
  const [stats, setStats] = useState<PerfStats | null>(null);
  const [saved, setSaved] = useState(true);
  const viewRef = useRef<BoardView | null>(null);
  const flushRef = useRef<() => Promise<void>>(async () => {});

  const doc = useSyncExternalStore(store?.subscribe ?? noSubscribe, () => store?.get() ?? null);
  const [title, setTitle] = useState("");
  useEffect(() => setTitle(doc?.title ?? ""), [doc?.title]);

  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  const refresh = useCallback(() => storage.list().then(setBoards), [storage]);

  const open = useCallback(
    async (id: string) => {
      try {
        await flushRef.current();
        setStore(new BoardStore(await storage.load(id)));
      } catch (e) {
        fail(e);
      }
    },
    [storage],
  );

  const create = useCallback(async () => {
    try {
      await flushRef.current();
      const board = emptyBoard();
      await storage.save(board);
      setStore(new BoardStore(board));
      await refresh();
    } catch (e) {
      fail(e);
    }
  }, [storage, refresh]);

  useEffect(() => {
    storage
      .list()
      .then((list) => {
        setBoards(list);
        return list.length ? open(list[0].id) : create();
      })
      .catch(fail);
    // Runs once at start.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!store) return;
    let timer = 0;
    const flush = async () => {
      if (!timer) return;
      clearTimeout(timer);
      timer = 0;
      try {
        await storage.save({ ...store.get(), updatedAt: new Date().toISOString() });
        setSaved(true);
        await refresh();
      } catch (e) {
        fail(e);
      }
    };
    flushRef.current = flush;
    const unsubscribe = store.subscribe(() => {
      setSaved(false);
      clearTimeout(timer);
      timer = window.setTimeout(flush, 400);
    });
    window.addEventListener("beforeunload", flush);
    return () => {
      unsubscribe();
      window.removeEventListener("beforeunload", flush);
      void flush();
    };
  }, [store, storage, refresh]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") return;
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && key === "z") {
        e.preventDefault();
        if (e.shiftKey) store?.redo();
        else store?.undo();
      } else if (mod && key === "y") {
        e.preventDefault();
        store?.redo();
      } else if (key === "backspace" || key === "delete") {
        e.preventDefault();
        viewRef.current?.deleteSelected();
      } else if (mod && key === "0") {
        e.preventDefault();
        viewRef.current?.fit();
      } else if (mod && (key === "=" || key === "+")) {
        e.preventDefault();
        viewRef.current?.zoomBy(1.25);
      } else if (mod && key === "-") {
        e.preventDefault();
        viewRef.current?.zoomBy(0.8);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store]);

  useEffect(() => {
    if (!stats) return;
    const id = window.setInterval(() => setStats(viewRef.current?.stats() ?? null), 300);
    return () => clearInterval(id);
  }, [stats !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  const commitTitle = () => {
    const next = title.trim() || "Sin título";
    setTitle(next);
    store?.edit((d) => {
      d.title = next;
    });
  };

  const q = query.trim().toLowerCase();
  const shown = q ? boards.filter((b) => b.title.toLowerCase().includes(q)) : boards;
  const nodeCount = doc ? Object.keys(doc.nodes).length : 0;

  return (
    <div className={desktop ? "app desktop" : "app"}>
      <aside className="side">
        <div className="side-top" data-tauri-drag-region>
          <button
            className="icon"
            title="Buscar"
            aria-label="Buscar pizarra"
            onClick={() => {
              setSearching((v) => !v);
              setQuery("");
            }}
          >
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <circle cx="7" cy="7" r="4.5" />
              <path d="m10.5 10.5 3 3" />
            </svg>
          </button>
          <button className="icon" title="Nueva pizarra" aria-label="Nueva pizarra" onClick={create}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M8 3v10M3 8h10" />
            </svg>
          </button>
        </div>

        <div className="brand">
          <Mark />
          <span>
            {BRAND.family}
            <b>{BRAND.accentPart}</b> <i>{BRAND.product}</i>
          </span>
        </div>

        {searching && (
          <input
            className="search"
            autoFocus
            placeholder="Buscar pizarra"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}

        <nav className="list">
          {shown.map((b) => (
            <button
              key={b.id}
              className={b.id === doc?.id ? "item on" : "item"}
              onClick={() => b.id !== doc?.id && open(b.id)}
            >
              <span className="item-title">{b.id === doc?.id ? doc.title : b.title}</span>
              <span className="item-meta">
                {b.nodeCount} {b.nodeCount === 1 ? "nodo" : "nodos"} · {ago(b.updatedAt)}
              </span>
            </button>
          ))}
          {!shown.length && <div className="none">Sin resultados</div>}
        </nav>

        <div className="side-foot">
          <span className="dot" />
          Sin sesión · pizarras guardadas en este equipo
        </div>
      </aside>

      <main className="stage">
        {store && <BoardCanvas store={store} onZoom={setZoom} viewRef={viewRef} />}
        <div className="drag" data-tauri-drag-region />

        <div className="title">
          <Mark />
          <input
            aria-label="Título de la pizarra"
            value={title}
            size={Math.max(8, title.length)}
            onChange={(e) => setTitle(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
          />
          <span className={saved ? "state" : "state busy"}>{saved ? "Guardado" : "Guardando"}</span>
        </div>

        {doc && nodeCount === 0 && <div className="hint">Doble clic para crear una nota</div>}

        <div className="zoom">
          <button aria-label="Alejar" onClick={() => viewRef.current?.zoomBy(0.8)}>−</button>
          <span>{zoom}%</span>
          <button aria-label="Acercar" onClick={() => viewRef.current?.zoomBy(1.25)}>+</button>
          <button title="Ajustar a la pantalla" onClick={() => viewRef.current?.fit()}>Ajustar</button>
          <button
            className={stats ? "on" : ""}
            title="Tiempos de dibujo"
            onClick={() => setStats(stats ? null : (viewRef.current?.stats() ?? null))}
          >
            ms
          </button>
        </div>

        {stats && (
          <pre className="hud">
            {`dibujo  p50 ${stats.p50.toFixed(2)} · p95 ${stats.p95.toFixed(2)} ms\n` +
              `nodos   ${stats.visible}/${stats.total} visibles\n` +
              `zoom    ${stats.zoom.toFixed(2)} · dpr ${stats.dpr}`}
          </pre>
        )}

        {error && (
          <div className="error" role="alert">
            {error}
            <button onClick={() => setError(null)}>Cerrar</button>
          </div>
        )}
      </main>
    </div>
  );
}
