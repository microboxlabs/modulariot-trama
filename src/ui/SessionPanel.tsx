import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { appInfo, type AppId } from "../ai/apps";
import type { Session } from "../session/session";
import type { SessionRecord } from "../session/sessionIndex";
import { FONT, THEME, THEME_EVENT } from "../theme";
import { AppMark } from "./AppMark";
import { CloseIcon } from "./icons";

interface Props {
  session: Session;
  app: AppId | null;
  onClose: () => void;
  onNew: () => void;
  onResume: (app: AppId, id: string) => void;
}

function termTheme() {
  return {
    background: THEME.panel,
    foreground: THEME.ink,
    cursor: THEME.accent,
    cursorAccent: THEME.panel,
    selectionBackground: THEME.accentRing,
  };
}

/** The agent's real terminal UI, so the person can read everything and answer its questions. */
export function SessionPanel({ session, app, onClose, onNew, onResume }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const state = useSyncExternalStore(session.subscribe, session.get);
  const [menu, setMenu] = useState(false);
  const [earlier, setEarlier] = useState<SessionRecord[]>([]);
  const [terminalError, setTerminalError] = useState(false);
  useEffect(() => {
    if (menu) void session.sessions().then(setEarlier);
  }, [menu, session]);

  useEffect(() => {
    let disposed = false;
    let cleanup = () => {};
    async function openTerminal() {
      const [{ Terminal }, { FitAddon }] = await Promise.all([import("@xterm/xterm"), import("@xterm/addon-fit")]);
      await import("@xterm/xterm/css/xterm.css");
      if (disposed || !host.current) return;
      const term = new Terminal({
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        fontSize: 12.5,
        lineHeight: 1.2,
        cursorBlink: true,
        allowProposedApi: false,
        theme: termTheme(),
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(host.current);
      const refit = () => {
        try {
          fit.fit();
          session.resize(term.cols, term.rows);
        } catch {
          // the panel can be hidden for a frame while it animates
        }
      };
      refit();
      const detach = session.attach((data) => term.write(data));
      const input = term.onData((d) => void session.input(d));
      const ro = new ResizeObserver(refit);
      ro.observe(host.current);
      const onTheme = () => (term.options.theme = termTheme());
      window.addEventListener(THEME_EVENT, onTheme);
      term.focus();
      cleanup = () => {
        window.removeEventListener(THEME_EVENT, onTheme);
        ro.disconnect();
        input.dispose();
        detach();
        term.dispose();
      };
    }
    openTerminal().catch(() => { if (!disposed) setTerminalError(true); });
    return () => {
      disposed = true;
      cleanup();
    };
  }, [session]);

  const name = app ? appInfo(app).name : "Agente";
  const ended = state.status === "ended";

  return (
    <aside className="session-panel" aria-label={`Sesión de ${name}`} style={{ fontFamily: FONT }}>
      <header className="session-head">
        {app && <AppMark id={app} size={22} />}
        <span className="session-title">{name}</span>
        <span className={`session-state ${state.status}`}>{stateText(state)}</span>
        <span className="session-actions">
          {ended && (
            <button className="secondary small" onClick={onNew}>
              Reintentar
            </button>
          )}
          <button className="icon" aria-label="Más opciones" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
            ⋯
          </button>
          <button className="icon" aria-label="Cerrar el panel" onClick={onClose}>
            <CloseIcon />
          </button>
        </span>
        {menu && (
          <div className="menu session-menu" role="menu" onKeyDown={(e) => e.key === "Escape" && setMenu(false)}>
            <button role="menuitem" className="menu-row" onClick={() => (setMenu(false), onNew())}>
              <span className="menu-label">Nueva conversación</span>
            </button>
            {session.running() && (
              <button role="menuitem" className="menu-row" onClick={() => (setMenu(false), void session.stop())}>
                <span className="menu-label">Detener</span>
              </button>
            )}
            {earlier.length > 0 && <div className="menu-sep" role="separator" />}
            {earlier.slice(0, 8).map((r) => (
              <button key={r.id} role="menuitem" className="menu-row" title={r.title} onClick={() => (setMenu(false), onResume(r.app, r.id))}>
                <span className="menu-label">{r.title}</span>
                <span className="menu-aside">{shortDate(r.lastAt)}</span>
              </button>
            ))}
            {earlier.length > 0 && <div className="menu-sep" role="separator" />}
            {app && (
              <button role="menuitem" className="menu-row" onClick={() => (setMenu(false), void session.external(app))}>
                <span className="menu-label">Abrir en una terminal externa</span>
              </button>
            )}
          </div>
        )}
      </header>
      <div className="session-term" ref={host}>
        {terminalError && <p role="alert">No se pudo abrir la terminal.</p>}
      </div>
    </aside>
  );
}

export function stateText(s: ReturnType<Session["get"]>): string {
  switch (s.status) {
    case "off":
      return "Sin sesión";
    case "starting":
      return "Iniciando…";
    case "ready":
      return "Lista";
    case "working":
      return "Trabajando";
    case "waiting":
      return s.reason === "permission" ? "Necesita tu permiso" : "Espera tu respuesta";
    case "done":
      return "Terminó";
    case "ended":
      return s.crashed ? `Se cerró con error (${s.code})` : "Sesión cerrada";
  }
}

const dateFmt = new Intl.DateTimeFormat("es", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const shortDate = (ms: number) => dateFmt.format(new Date(ms));
