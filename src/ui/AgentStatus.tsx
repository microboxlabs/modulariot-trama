import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BoardStore } from "../board/store";
import type { BoardSummary } from "../board/document";
import { appForAgent } from "../ai/apps";
import type { ActivityLog } from "../mcp/activity";
import type { HistoryEntry, Presence, PresenceHub } from "../agent/presence";
import { ago } from "../live/data";
import { AppMark } from "./AppMark";

const LIVE_MS = 4000;
const SHOWN_MS = 45_000;
const ELSEWHERE_MS = 10_000;
const noSubscribe = () => () => {};

interface Props {
  activity: ActivityLog;
  presence: PresenceHub;
  store: BoardStore | null;
  /** A session in Trama shows its own bar: only the follow toggle and the history stay here. */
  compact: boolean;
  following: boolean;
  onFollow: (on: boolean) => void;
  onUndo: () => void;
  onPick: (entry: HistoryEntry) => void;
}

function useNow(active: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

function liveText(agents: Presence[], fallback: string | undefined): string | undefined {
  const busy = agents.find((p) => p.state !== "idle");
  return busy?.label || fallback;
}

function History({ entries, now, onPick }: Readonly<{ entries: HistoryEntry[]; now: number; onPick: (e: HistoryEntry) => void }>) {
  if (!entries.length) return <div className="agent-history empty">Sin cambios todavía</div>;
  return (
    <ul className="agent-history" aria-label="Últimas acciones">
      {entries.slice(0, 8).map((e) => (
        <li key={e.id}>
          <button onClick={() => onPick(e)}>
            {e.app && <AppMark id={e.app} size={16} />}
            <span className="agent-history-when">{ago(e.at, now)}</span>
            <span className="agent-history-text">{e.text}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** Which AI app works on the board, what it does now, its last actions and the follow toggle. */
export function AgentStatus({ activity, presence, store, compact, following, onFollow, onUndo, onPick }: Readonly<Props>) {
  const a = useSyncExternalStore(activity.subscribe, activity.get);
  const agents = useSyncExternalStore(presence.subscribe, presence.list);
  const history = useSyncExternalStore(presence.subscribe, presence.history);
  const top = useSyncExternalStore(store?.subscribe ?? noSubscribe, () => store?.peekUndo());
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const now = useNow(!!a || agents.length > 0);

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);

  const recent = !!a && now - a.at <= SHOWN_MS;
  if (!recent && !agents.length && !open) return null;
  const live = agents.some((p) => p.state !== "idle") || (!!a && now - a.at < LIVE_MS);
  const name = agents[0]?.agent ?? a?.agent ?? "";
  const app = appForAgent(name);
  const canUndo = !!top && top.agent === name;
  const text = liveText(agents, a?.text);
  return (
    <div ref={box} className={`agent-status${live ? " live" : ""}${compact ? " compact" : ""}`} role="status" aria-live="polite">
      <button className="agent-main" onClick={() => setOpen(!open)} aria-expanded={open} title="Últimas acciones del agente">
        <span className="agent-dot" aria-hidden="true" />
        {app && <AppMark id={app} size={20} />}
        {!compact && <span className="agent-name">{name}</span>}
        {!compact && text && <span className="agent-text">{text}</span>}
      </button>
      <button
        className={following ? "agent-follow on" : "agent-follow"}
        aria-pressed={following}
        onClick={() => onFollow(!following)}
        title="Mueve la vista hacia lo que hace el agente"
      >
        Seguir al agente
      </button>
      {canUndo && !compact && (
        <button className="agent-undo" onClick={onUndo} title={`Deshacer: ${top.summary}`}>
          Deshacer
        </button>
      )}
      {open && (
        <History
          entries={history}
          now={now}
          onPick={(e) => {
            setOpen(false);
            onPick(e);
          }}
        />
      )}
    </div>
  );
}

interface ElsewhereProps {
  presence: PresenceHub;
  boardId: string | null;
  boards: BoardSummary[];
  following: boolean;
  onOpen: (boardId: string) => void;
}

/** An agent works on a board that is not open: says so, and opens it when following. */
export function AgentElsewhere({ presence, boardId, boards, following, onOpen }: Readonly<ElsewhereProps>) {
  const agents = useSyncExternalStore(presence.subscribe, presence.list);
  const opened = useRef("");
  const now = Date.now();
  const away = agents.find((p) => p.boardId && p.boardId !== boardId && (p.state !== "idle" || now - p.at < ELSEWHERE_MS));
  const board = away ? boards.find((b) => b.id === away.boardId) : undefined;
  const key = away && board ? `${away.key}:${board.id}` : "";

  useEffect(() => {
    if (!key || !following || opened.current === key) return;
    opened.current = key;
    onOpen(key.slice(key.lastIndexOf(":") + 1));
  }, [key, following, onOpen]);

  if (!away || !board) return null;
  return (
    <div className="agent-elsewhere" role="status">
      {away.app && <AppMark id={away.app} size={18} />}
      <span>
        {away.agent} está editando «{board.title}»
      </span>
      <button className="secondary small" onClick={() => onOpen(board.id)}>
        Abrir
      </button>
    </div>
  );
}
