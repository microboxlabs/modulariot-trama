import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { appInfo, type AppId } from "../ai/apps";
import type { Session } from "../session/session";
import type { SessionRecord } from "../session/sessionIndex";
import { FONT, THEME, THEME_EVENT } from "../theme";
import { AppMark } from "./AppMark";
import { CloseIcon, MoreIcon, PlusIcon, StopIcon, TerminalIcon } from "./icons";
import { Menu, menuNumber, type MenuEntry } from "./Menu";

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
export function SessionPanel({ session, app, onClose, onNew, onResume }: Readonly<Props>) {
  const host = useRef<HTMLDivElement>(null);
  const options = useRef<HTMLButtonElement>(null);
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
  const items: MenuEntry[] = [
    { label: "Nueva sesión…", icon: <PlusIcon />, shortcut: "N", disabled: !app, run: onNew },
    ...(session.running() ? [
      { label: "Detener", icon: <StopIcon />, shortcut: "D", run: () => void session.stop() },
    ] : []),
    ...(earlier.length ? [
      "sep" as const,
      ...earlier.slice(0, 8).map((record, index) => ({
        label: record.title, icon: <AppMark id={record.app} size={16} />, shortcut: menuNumber(index),
        hint: shortDate(record.lastAt), run: () => onResume(record.app, record.id),
      })),
    ] : []),
    ...(app ? [
      "sep" as const,
      { label: "Abrir en una terminal externa", icon: <TerminalIcon />, shortcut: "T", run: () => void session.external(app) },
    ] : []),
  ];

  return (
    <aside className="session-panel" aria-label={`Sesión de ${name}`} style={{ fontFamily: FONT }}>
      <header className="session-head">
        {app && <AppMark id={app} size={22} />}
        <span className="session-title">{name}</span>
        <span className={`session-state ${state.status}`}>{stateText(state)}</span>
        <span className="session-actions">
          {ended && (
            <button type="button" className="secondary small" onClick={onNew} disabled={!app}>
              Crear sesión…
            </button>
          )}
          <button ref={options} type="button" className="icon" aria-label="Opciones de sesión" aria-haspopup="menu"
            aria-expanded={menu} onClick={() => setMenu((v) => !v)}>
            <MoreIcon />
          </button>
          <button className="icon" aria-label="Cerrar el panel" onClick={onClose}>
            <CloseIcon />
          </button>
        </span>
        {menu && <Menu label="Opciones de sesión" className="session-menu" items={items}
          onClose={(refocus) => {
            setMenu(false);
            if (refocus) options.current?.focus();
          }} />}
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
