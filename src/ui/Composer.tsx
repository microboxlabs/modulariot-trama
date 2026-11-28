import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { appInfo, type AiApps, type AppId } from "../ai/apps";
import type { ActivityLog } from "../mcp/activity";
import type { Session } from "../session/session";
import { AppMark } from "./AppMark";

const WAIT_MS = 5 * 60_000;
const MAC = /Mac|iPhone|iPad/.test(navigator.platform);

interface Props {
  apps: AiApps;
  activeApp: AppId | null;
  /** The chosen app is connected (or not yet known to be disconnected). */
  activeReady: boolean;
  connectedApps: AppId[];
  onPick: (id: AppId) => void;
  activity: ActivityLog;
  board: { id: string; title: string } | null;
  /** Text the onboarding handed back after the person connected an app. */
  draft: string;
  onDraft: (text: string) => void;
  onNewNote: () => void;
  onNewBoard: () => void;
  /** Nothing is connected: start the onboarding, keeping the prompt. */
  onConnect: (prompt: string) => void;
  onToast: (text: string) => void;
  /** The project's agent session; CLI agents run in it. */
  session: Session;
  /** A session just started from the composer: show the panel the first time. */
  onSessionStarted: (app: AppId) => void;
}

/** What the agent receives: the person's words plus which board they are looking at. */
export function promptFor(text: string, board: { id: string; title: string } | null): string {
  if (!board) return text;
  return `${text}\n\n(Trama: trabaja en la pizarra «${board.title}», id ${board.id}, que tengo abierta. Usa las herramientas de Trama.)`;
}

export function Composer({
  apps,
  activeApp,
  activeReady,
  connectedApps,
  onPick,
  activity,
  board,
  draft,
  onDraft,
  onNewNote,
  onNewBoard,
  onConnect,
  onToast,
  session,
  onSessionStarted,
}: Props) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [menu, setMenu] = useState(false);
  const [targets, setTargets] = useState(false);
  const [waiting, setWaiting] = useState<{ app: AppId; since: number } | null>(null);
  const [sending, setSending] = useState(false);
  const last = useSyncExternalStore(activity.subscribe, activity.get);

  useEffect(() => {
    if (waiting && last && last.at >= waiting.since) setWaiting(null);
  }, [last, waiting]);

  useEffect(() => {
    if (!waiting) return;
    const id = window.setTimeout(() => setWaiting(null), WAIT_MS);
    return () => clearTimeout(id);
  }, [waiting]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      const inField = t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable;
      if (((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "l") || (e.key === "/" && !inField && !e.metaKey && !e.ctrlKey)) {
        e.preventDefault();
        field.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = "0";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [draft]);

  const name = activeApp ? appInfo(activeApp).name : null;

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    if (!activeApp || !activeReady) {
      onConnect(text);
      return;
    }
    setSending(true);
    try {
      const prompt = promptFor(text, board);
      if (appInfo(activeApp).kind === "cli") {
        const st = session.get();
        if (session.running() && "app" in st && st.app === activeApp) await session.send(prompt);
        else {
          await session.start(activeApp, prompt);
          onSessionStarted(activeApp);
        }
        onDraft("");
        return;
      }
      const { prefilled } = await apps.send(activeApp, prompt);
      if (!prefilled) await navigator.clipboard.writeText(prompt).catch(() => {});
      const kind = appInfo(activeApp).kind;
      onToast(
        !prefilled
          ? `Copié tu mensaje. Pégalo en ${name}.`
          : kind === "chat"
            ? `Abrí ${name} con tu mensaje. Envíalo allí y mira la pizarra.`
            : `Abrí ${name}.`,
      );
      setWaiting({ app: activeApp, since: Date.now() });
      onDraft("");
    } catch (e) {
      onToast(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const placeholder = waiting
    ? `Esperando a ${appInfo(waiting.app).name}…`
    : name && activeReady
      ? `Pídele algo a ${name}`
      : name
        ? `Escribe; luego conectamos ${name}`
        : "Escribe lo que quieres ver en la pizarra";

  return (
    <div className={waiting ? "composer waiting" : "composer"}>
      {menu && (
        <PlusMenu
          onClose={() => setMenu(false)}
          items={[
            ["Nueva nota", onNewNote],
            ["Nueva pizarra", onNewBoard],
            [activeApp ? "Apps de IA" : "Conectar una IA", () => onConnect(draft.trim())],
          ]}
        />
      )}
      <button
        className={menu ? "composer-plus open" : "composer-plus"}
        aria-label="Añadir"
        aria-haspopup="menu"
        aria-expanded={menu}
        onClick={() => setMenu((v) => !v)}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
          <path d="M8 3v10M3 8h10" />
        </svg>
      </button>
      {waiting ? (
        <span className="composer-wait" aria-hidden="true">
          <AppMark id={waiting.app} size={22} />
        </span>
      ) : activeApp ? (
        <button
          className={activeReady ? "composer-target" : "composer-target off"}
          aria-haspopup="menu"
          aria-expanded={targets}
          title={activeReady ? `Tus mensajes van a ${name}` : `${name} no está conectada`}
          onClick={() => setTargets((v) => !v)}
        >
          <AppMark id={activeApp} size={20} dim={!activeReady} />
          <span>{name}</span>
          <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
            <path d="m4 6 4 4 4-4" />
          </svg>
        </button>
      ) : null}
      {targets && activeApp && (
        <PlusMenu
          onClose={() => setTargets(false)}
          items={[
            ...connectedApps.map((id): [string, () => void] => [
              `${id === activeApp ? "✓ " : ""}${appInfo(id).name}`,
              () => onPick(id),
            ]),
            ["Apps de IA…", () => onConnect("")],
          ]}
        />
      )}
      <textarea
        ref={field}
        rows={1}
        className="composer-field"
        aria-label="Mensaje para tu IA"
        placeholder={placeholder}
        value={draft}
        onChange={(e) => onDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void send();
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
      />
      {!activeApp && !draft && (
        <button className="composer-nudge" onClick={() => onConnect("")}>
          Conectar IA
        </button>
      )}
      {waiting && (
        <button className="composer-nudge" onClick={() => setWaiting(null)}>
          Dejar de esperar
        </button>
      )}
      <button
        className="composer-send"
        aria-label={name ? `Enviar a ${name}` : "Enviar"}
        title={`Enviar (Enter) · ${MAC ? "⌘" : "Ctrl"} L para escribir`}
        disabled={!draft.trim() || sending}
        onClick={() => void send()}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />
        </svg>
      </button>
    </div>
  );
}

function PlusMenu({ items, onClose }: { items: [string, () => void][]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    const outside = (e: PointerEvent) => {
      if (!ref.current?.parentElement?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [onClose]);
  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    const list = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  };
  return (
    <div ref={ref} className="menu composer-menu" role="menu" aria-label="Añadir" onKeyDown={onKeyDown}>
      {items.map(([label, run]) => (
        <button
          key={label}
          role="menuitem"
          className="menu-row"
          onClick={() => {
            onClose();
            run();
          }}
        >
          <span className="menu-label">{label}</span>
        </button>
      ))}
    </div>
  );
}
