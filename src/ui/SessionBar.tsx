import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { appInfo, type AppId } from "../ai/apps";
import { renderAnswer } from "../session/markdown";
import { toolLabel, type Session } from "../session/session";
import type { RefInfo } from "../board/attach";
import { AppMark } from "./AppMark";
import { openExternal } from "./external";
import { SentChips } from "./NodeAttachments";

interface Props {
  session: Session;
  /** App of the project's last session, offered for "continue" when nothing runs. */
  lastApp: AppId | null;
  onShow: () => void;
  onContinue: (app: AppId) => void;
  onRetry: (app: AppId) => void;
  onNew: (app: AppId) => void;
  /** Nodes the last message carried. */
  sent: RefInfo[];
  nodeExists: (id: string) => boolean;
  onFocusNode: (id: string) => void;
}

/** What the project's agent is doing, above the composer. Driven by hooks and process events. */
export function SessionBar({ session, lastApp, onShow, onContinue, onRetry, onNew, sent, nodeExists, onFocusNode }: Readonly<Props>) {
  const s = useSyncExternalStore(session.subscribe, session.get);
  const [dismissed, setDismissed] = useState<typeof s | null>(null);
  const answer = useRef<HTMLDivElement>(null);
  useEffect(() => setDismissed(null), [s.status]);
  useEffect(() => {
    const links = answer.current?.querySelectorAll<HTMLAnchorElement>("a[href]");
    if (!links) return;
    for (const link of links) link.addEventListener("click", followAnswerLink);
    return () => {
      for (const link of links) link.removeEventListener("click", followAnswerLink);
    };
  }, [s, dismissed]);
  if (dismissed === s) return null;

  if (s.status === "off") {
    if (!lastApp) return null;
    return (
      <div className="session-bar quiet">
        <AppMark id={lastApp} size={18} />
        <button className="link" onClick={() => onContinue(lastApp)}>
          Continuar la última conversación con {appInfo(lastApp).name}
        </button>
      </div>
    );
  }

  const name = appInfo(s.app).name;
  const chips = sent.length > 0 && <SentChips items={sent} exists={nodeExists} onFocus={onFocusNode} />;
  const show = (
    <button className="link" onClick={onShow}>
      Ver sesión
    </button>
  );

  if (s.status === "done") {
    return (
      <div className="session-bar answer" role="status">
        <div className="session-answer-head">
          <AppMark id={s.app} size={18} />
          <span className="session-bar-name">{name}</span>
          <span className="session-bar-text">terminó</span>
          {show}
          <button className="icon" aria-label="Cerrar respuesta" onClick={() => setDismissed(s)}>
            ×
          </button>
        </div>
        {chips}
        {s.text && (
          <div
            className="session-answer"
            ref={answer}
            dangerouslySetInnerHTML={{ __html: renderAnswer(s.text) }}
          />
        )}
      </div>
    );
  }

  if (s.status === "ended") {
    const action = s.crashed
      ? { label: "Reintentar", run: onRetry, message: `${name} se cerró con un error (código ${s.code}).` }
      : { label: "Crear sesión…", run: onNew, message: `La sesión de ${name} terminó.` };
    return (
      <div className="session-bar ended" role="alert">
        <AppMark id={s.app} size={18} />
        <span className="session-bar-text">{action.message}</span>
        <button className="secondary small" onClick={() => action.run(s.app)}>
          {action.label}
        </button>
        {show}
      </div>
    );
  }

  if (s.status === "waiting") {
    return (
      <div className="session-bar waiting" role="alert">
        <AppMark id={s.app} size={18} />
        <span className="session-bar-text">
          {name} {s.reason === "permission" ? "necesita tu permiso para seguir" : "espera tu respuesta"}
        </span>
        <button className="primary small" onClick={onShow}>
          Responder
        </button>
      </div>
    );
  }

  const text = s.status === "working" ? toolLabel(s.tool) : s.status === "starting" ? "iniciando…" : "lista";
  return (
    <div className="session-bar live" role="status" aria-live="polite">
      <span className="agent-dot" aria-hidden="true" />
      <AppMark id={s.app} size={18} />
      <span className="session-bar-name">{name}</span>
      <span className="session-bar-text">{text}</span>
      {chips}
      {show}
    </div>
  );
}

function followAnswerLink(event: MouseEvent) {
  if (!(event.currentTarget instanceof HTMLAnchorElement)) return;
  event.preventDefault();
  openExternal(event.currentTarget.href);
}
