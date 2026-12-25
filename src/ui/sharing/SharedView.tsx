import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { BoardView } from "../../board/view";
import { boardStatus, shownStatus, type LiveClient } from "../../live/client";
import type { SharingApi } from "../../sharing/api";
import type { Info, View } from "../../sharing/contract";
import type { FeedStatus } from "../../sharing/feed";
import { GATE_TEXT, gateOf, gateOfEnd, type Gate } from "../../viewer/gate";
import { FullscreenControl, useFullscreen } from "../Fullscreen";
import { ExpandIcon } from "../icons";
import { TramaMark } from "../Logo";
import { SharedBoard } from "./SharedBoard";
import "./sharing.css";

interface Props {
  api: SharingApi;
  shareId: string;
  info: Info | null;
  /** Changes after signing in, to load the board again. */
  session: number;
  actions?: ReactNode;
  /** The whole page of a sign-in gate. */
  signIn: (gate: Extract<Gate, { kind: "signIn" }>) => ReactNode;
  onTitle?: (title: string) => void;
}

const noSubscribe = () => () => {};

function feedText(s: FeedStatus): { label: string; tone: "ok" | "bad" | "idle" } | null {
  if (s.kind === "connecting") return { label: "Conectando", tone: "idle" };
  if (s.kind === "reconnecting") return { label: "Reconectando", tone: "bad" };
  return null;
}

function LiveState({ live, view, feed }: Readonly<{ live: LiveClient | null; view: View; feed: FeedStatus }>) {
  useSyncExternalStore(live?.subscribe ?? noSubscribe, () => live?.version ?? 0);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);
  const queries = Object.entries(view.board.queries).map(([id, q]) => ({ q, state: live?.state(id) }));
  const fromDesktop = queries.length > 0 && queries.every(({ state }) => state?.origin === "snapshot");
  const status = feedText(feed) ?? (fromDesktop ? null : boardStatus(queries.map(({ q, state }) => ({ paused: !!q.paused, status: shownStatus(state, now) }))));
  return status ? <output className={`shared-live ${status.tone}`}>{status.label}</output> : null;
}

/** A shared board with its header, or why it cannot be shown. */
export function GateCard({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="shared-gate">
      <div className="shared-gate-card">
        <TramaMark size={36} />
        {children}
      </div>
    </div>
  );
}

export function SharedView({ api, shareId, info, session, actions, signIn, onTitle }: Readonly<Props>) {
  const [gate, setGate] = useState<Gate>({ kind: "loading" });
  const [feed, setFeed] = useState<FeedStatus>({ kind: "connecting" });
  const [zoom, setZoom] = useState(100);
  const [toast, setToast] = useState<string | null>(null);
  const [live, setLive] = useState<LiveClient | null>(null);
  const [fullscreen, setFullscreen] = useFullscreen();
  const boardRef = useRef<BoardView | null>(null);

  useEffect(() => {
    let alive = true;
    setGate({ kind: "loading" });
    api.view(shareId).then(
      (view) => alive && setGate({ kind: "board", view }),
      (e: unknown) => alive && setGate(gateOf(e, info)),
    );
    return () => {
      alive = false;
    };
  }, [api, shareId, info, session]);

  const title = gate.kind === "board" ? gate.view.title : "";
  useEffect(() => {
    if (title) onTitle?.(title);
  }, [title, onTitle]);

  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(id);
  }, [toast]);

  const onFeed = useCallback((s: FeedStatus) => {
    setFeed(s);
    if (s.kind === "ended") setGate(gateOfEnd(s.reason, info));
  }, [info]);

  useEffect(() => {
    if (gate.kind !== "board") return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        setFullscreen(!fullscreen);
      } else if (mod && e.key === "0") {
        e.preventDefault();
        boardRef.current?.fit();
      } else if (mod && (e.key === "=" || e.key === "+")) {
        e.preventDefault();
        boardRef.current?.zoomBy(1.25);
      } else if (mod && e.key === "-") {
        e.preventDefault();
        boardRef.current?.zoomBy(0.8);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [gate.kind, fullscreen, setFullscreen]);

  if (gate.kind === "signIn") return signIn(gate);
  if (gate.kind !== "board") {
    let content: ReactNode;
    if (gate.kind === "loading") content = <p className="shared-muted" aria-busy="true">Cargando…</p>;
    else if (gate.kind === "ended") content = <><h1>{GATE_TEXT.unpublished.title}</h1><p className="shared-muted">{GATE_TEXT.unpublished.text}</p></>;
    else if (gate.kind === "error") content = <><h1>No se pudo abrir la pizarra</h1><p className="shared-muted">{gate.message}</p></>;
    else content = <><h1>{GATE_TEXT[gate.kind].title}</h1><p className="shared-muted">{GATE_TEXT[gate.kind].text}</p></>;
    return <GateCard>{content}</GateCard>;
  }

  const view = gate.view;
  return (
    <div className="shared-view" data-fullscreen={fullscreen}>
      <SharedBoard api={api} view={view} boardRef={boardRef} onView={(next) => setGate({ kind: "board", view: next })} onFeed={onFeed} onZoom={setZoom} onToast={setToast} live={setLive} />
      {!fullscreen && (
        <header className="shared-head">
          <TramaMark size={22} />
          <span className="shared-title">{view.title}</span>
          <LiveState live={live} view={view} feed={feed} />
          <span className="shared-owner">de {view.owner.name}</span>
          <span className="shared-actions">
            {actions}
            <button className="icon" onClick={() => setFullscreen(true)} aria-label="Pantalla completa" title="Pantalla completa">
              <ExpandIcon />
            </button>
          </span>
        </header>
      )}
      {fullscreen && live && <FullscreenControl title={view.title} live={live} queries={view.board.queries} viewing onExit={() => setFullscreen(false)} />}
      <div className="zoom">
        <button aria-label="Alejar" onClick={() => boardRef.current?.zoomBy(0.8)}>−</button>
        <span>{zoom}%</span>
        <button aria-label="Acercar" onClick={() => boardRef.current?.zoomBy(1.25)}>+</button>
        <button title="Ajustar a la pantalla" onClick={() => boardRef.current?.fit()}>Ajustar</button>
      </div>
      {toast && <output className="toast">{toast}</output>}
    </div>
  );
}
