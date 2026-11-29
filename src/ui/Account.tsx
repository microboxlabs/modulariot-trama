import { useCallback, useEffect, useRef, useState } from "react";
import type { AppId } from "../ai/apps";
import type { Auth } from "../auth/useAuth";
import { AppMark } from "./AppMark";
import { PlugIcon } from "./Connections";
import { ChevronIcon, DownloadIcon, GearIcon, KeyboardIcon, NewsIcon, SignOutIcon, SparkIcon, UserIcon } from "./icons";
import type { SettingsSection } from "./Settings";

function initials(name: string) {
  const parts = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

interface Props {
  auth: Auth;
  compact: boolean;
  aiLabel: string | null;
  aiApp: AppId | null;
  onSettings: (section: SettingsSection) => void;
  onShortcuts: () => void;
  onReleaseNotes: () => void;
  onCheckUpdates?: () => void;
}

export function Account({ auth, compact, aiLabel, aiApp, onSettings, onShortcuts, onReleaseNotes, onCheckUpdates }: Readonly<Props>) {
  const { state, configured, signIn, cancel } = auth;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  }, []);

  if (state.status === "pending") {
    return (
      <div className="side-foot pending">
        <span className="dot busy" />
        {!compact && <span className="foot-text">Continúa en el navegador</span>}
        <button className="link" title="Cancelar inicio de sesión" aria-label="Cancelar inicio de sesión" onClick={cancel}>
          {compact ? "×" : "Cancelar"}
        </button>
      </div>
    );
  }

  const signedIn = state.status === "signedIn";
  const note = state.status === "signedOut" ? state.note : undefined;

  return (
    <div className={signedIn ? "side-foot account" : "side-foot signed-out"}>
      {open && (
        <UserMenu
          identity={signedIn ? state.identity : undefined}
          compact={compact}
          onSignIn={configured && state.status !== "loading" ? signIn : undefined}
          note={note}
          aiLabel={aiLabel}
          aiApp={aiApp}
          trigger={trigger}
          onClose={close}
          onSettings={onSettings}
          onShortcuts={onShortcuts}
          onReleaseNotes={onReleaseNotes}
          onCheckUpdates={onCheckUpdates}
          onSignOut={auth.signOut}
        />
      )}
      {note && !compact && (
        <div className="foot-note" role="status">
          {note}
        </div>
      )}
      <button
        ref={trigger}
        className={open ? "foot-trigger open" : "foot-trigger"}
        aria-label={signedIn ? `Cuenta de ${state.identity.name}` : "Cuenta sin sesión"}
        title={signedIn ? state.identity.name : "Cuenta sin sesión"}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {signedIn ? (
          <>
            <span className="avatar">{initials(state.identity.name)}</span>
            <span className="who" title={state.identity.email}>
              <span className="who-name">{state.identity.name}</span>
              <span className="who-org">{state.identity.organization ?? "ModularIoT"}</span>
            </span>
          </>
        ) : (
          <>
            {compact ? <UserIcon /> : <span className="dot" />}
            <span className="foot-text">Sin sesión · pizarras en este equipo</span>
          </>
        )}
        <ChevronIcon />
      </button>
      {!signedIn && !compact && (
        <button
          className="signin"
          disabled={!configured || state.status === "loading"}
          title={configured ? undefined : "Configura MIOT_BASE_URL para iniciar sesión"}
          onClick={signIn}
        >
          Iniciar sesión
        </button>
      )}
    </div>
  );
}

interface MenuProps {
  identity?: { name: string; organization?: string | null };
  compact: boolean;
  onSignIn?: () => void;
  note?: string;
  aiLabel: string | null;
  aiApp: AppId | null;
  trigger: React.RefObject<HTMLButtonElement | null>;
  onClose: (refocus: boolean) => void;
  onSettings: (section: SettingsSection) => void;
  onShortcuts: () => void;
  onReleaseNotes: () => void;
  onCheckUpdates?: () => void;
  onSignOut: () => void;
}

function UserMenu({ identity, compact, note, onSignIn, aiLabel, aiApp, trigger, onClose, onSettings, onShortcuts, onReleaseNotes, onCheckUpdates, onSignOut }: Readonly<MenuProps>) {
  const ref = useRef<HTMLDivElement>(null);
  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])];

  useEffect(() => {
    items()[0]?.focus();
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !trigger.current?.contains(t)) onClose(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [onClose, trigger]);

  const run = (action: () => void) => () => {
    onClose(true);
    action();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    const move = (to: number) => {
      e.preventDefault();
      list[(to + list.length) % list.length]?.focus();
    };
    if (e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowUp") move(i - 1);
    else if (e.key === "Home") move(0);
    else if (e.key === "End") move(list.length - 1);
    else if (e.key === "Escape") {
      e.preventDefault();
      onClose(true);
    } else if (e.key === "Tab") onClose(false);
  };

  return (
    <div ref={ref} className="menu" role="menu" aria-label="Cuenta" onKeyDown={onKeyDown}>
      {compact && identity && (
        <div className="menu-identity">
          <span className="avatar">{initials(identity.name)}</span>
          <span className="who">
            <span className="who-name">{identity.name}</span>
            <span className="who-org">{identity.organization ?? "ModularIoT"}</span>
          </span>
        </div>
      )}
      {compact && !identity && (
        <>
          {note && <div className="foot-note" role="status">{note}</div>}
          <button role="menuitem" className="menu-row" disabled={!onSignIn} onClick={onSignIn && run(onSignIn)}>Iniciar sesión</button>
        </>
      )}
      <button role="menuitem" className="menu-row" onClick={run(() => onSettings("ia"))}>
        {aiApp ? <AppMark id={aiApp} size={18} /> : <SparkIcon />}
        <span className="menu-label">{aiLabel ?? "Sin IA conectada"}</span>
        {!aiLabel && <span className="menu-aside">Conectar</span>}
      </button>
      <button role="menuitem" className="menu-row" onClick={run(() => onSettings("conexiones"))}>
        <PlugIcon />
        <span className="menu-label">Conexiones</span>
      </button>
      <div className="menu-sep" role="separator" />
      <button role="menuitem" className="menu-row" onClick={run(() => onSettings("cuenta"))}>
        <GearIcon />
        <span className="menu-label">Configuración</span>
      </button>
      <button role="menuitem" className="menu-row" onClick={run(onShortcuts)}>
        <KeyboardIcon />
        <span className="menu-label">Atajos de teclado</span>
      </button>
      <button role="menuitem" className="menu-row" onClick={run(onReleaseNotes)}>
        <NewsIcon />
        <span className="menu-label">Novedades</span>
      </button>
      {onCheckUpdates && (
        <button role="menuitem" className="menu-row" onClick={run(onCheckUpdates)}>
          <DownloadIcon />
          <span className="menu-label">Buscar actualizaciones…</span>
        </button>
      )}
      {identity && (
        <>
          <div className="menu-sep" role="separator" />
          <button role="menuitem" className="menu-row" onClick={run(onSignOut)}>
            <SignOutIcon />
            <span className="menu-label">Cerrar sesión</span>
          </button>
        </>
      )}
    </div>
  );
}
