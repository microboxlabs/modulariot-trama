import { useEffect, useState, useSyncExternalStore } from "react";
import type { BoardStore } from "../board/store";
import { appForAgent } from "../ai/apps";
import type { ActivityLog } from "../mcp/activity";
import { AppMark } from "./AppMark";

const LIVE_MS = 4000;
const SHOWN_MS = 45_000;
const noSubscribe = () => () => {};

interface Props {
  activity: ActivityLog;
  store: BoardStore | null;
  onUndo: () => void;
}

/** Small pill that says which AI app is editing the board and what it did last. */
export function AgentStatus({ activity, store, onUndo }: Props) {
  const a = useSyncExternalStore(activity.subscribe, activity.get);
  const top = useSyncExternalStore(store?.subscribe ?? noSubscribe, () => store?.peekUndo());
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    if (!a) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [a]);

  if (!a || now - a.at > SHOWN_MS) return null;
  const live = now - a.at < LIVE_MS;
  const canUndo = !!top && top.agent === a.agent;
  return (
    <div className={live ? "agent-status live" : "agent-status"} role="status" aria-live="polite">
      <span className="agent-dot" aria-hidden="true" />
      {appForAgent(a.agent) && <AppMark id={appForAgent(a.agent)!} size={20} />}
      <span className="agent-name">{a.agent}</span>
      <span className="agent-text">{a.text}</span>
      {canUndo && (
        <button className="agent-undo" onClick={onUndo} title={`Deshacer: ${top.summary}`}>
          Deshacer
        </button>
      )}
    </div>
  );
}
