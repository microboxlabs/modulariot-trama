import { useCallback, useEffect, useRef, useState } from "react";
import type { AppId } from "../ai/apps";
import type { Auth } from "../auth/useAuth";
import { AppMark } from "./AppMark";
import { ChevronIcon, GearIcon, KeyboardIcon, SignOutIcon, SparkIcon } from "./icons";
import type { SettingsSection } from "./Settings";

function initials(name: string) {
  const parts = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

interface Props {
  auth: Auth;
  aiLabel: string | null;
  aiApp: AppId | null;
  onSettings: (section: SettingsSection) => void;
  onShortcuts: () => void;
}

export function Account({ auth, aiLabel, aiApp, onSettings, onShortcuts }: Props) {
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
        <span className="foot-text">Continúa en el navegador</span>
        <button className="link" onClick={cancel}>
          Cancelar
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
          signedIn={signedIn}
          aiLabel={aiLabel}
          aiApp={aiApp}
          trigger={trigger}
          onClose={close}
          onSettings={onSettings}
          onShortcuts={onShortcuts}
          onSignOut={auth.signOut}
        />
      )}
      {note && (
        <div className="foot-note" role="status">
          {note}
        </div>
      )}
      <button
        ref={trigger}
        className={open ? "foot-trigger open" : "foot-trigger"}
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
            <span className="dot" />
            <span className="foot-text">Sin sesión · pizarras en este equipo</span>
          </>
        )}
        <ChevronIcon />
      </button>
      {!signedIn && (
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
  signedIn: boolean;
  aiLabel: string | null;
  aiApp: AppId | null;
  trigger: React.RefObject<HTMLButtonElement | null>;
  onClose: (refocus: boolean) => void;
  onSettings: (section: SettingsSection) => void;
  onShortcuts: () => void;
  onSignOut: () => void;
}

function UserMenu({ signedIn, aiLabel, aiApp, trigger, onClose, onSettings, onShortcuts, onSignOut }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];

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
      <button role="menuitem" className="menu-row" onClick={run(() => onSettings("ia"))}>
        {aiApp ? <AppMark id={aiApp} size={18} /> : <SparkIcon />}
        <span className="menu-label">{aiLabel ?? "Sin IA conectada"}</span>
        {!aiLabel && <span className="menu-aside">Conectar</span>}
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
      {signedIn && (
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
