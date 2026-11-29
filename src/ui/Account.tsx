import { useCallback, useEffect, useRef, useState } from "react";
import type { AppId } from "../ai/apps";
import type { Auth } from "../auth/useAuth";
import type { Organization } from "../sharing/contract";
import type { OrganizationsState } from "../sharing/organizations";
import { AppMark } from "./AppMark";
import { PlugIcon } from "./Connections";
import { ChevronIcon, GearIcon, KeyboardIcon, SearchIcon, SignOutIcon, SparkIcon, UserIcon } from "./icons";
import type { SettingsSection } from "./Settings";

function initials(name: string) {
  const parts = name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts[1]?.[0] ?? "")).toUpperCase() || "?";
}

/** Above this many organisations the menu offers a search field. */
export const SEARCH_FROM = 8;

export function organizationName(orgs: OrganizationsState, fallback?: string): string {
  return orgs.list.find((o) => o.slug === orgs.active)?.name ?? orgs.active ?? fallback ?? "ModularIoT";
}

export function filterOrganizations(list: readonly Organization[], query: string): Organization[] {
  const q = query.trim().toLowerCase();
  return q ? list.filter((o) => o.name.toLowerCase().includes(q) || o.slug.includes(q)) : [...list];
}

interface Props {
  auth: Auth;
  organizations: OrganizationsState;
  onRefreshOrganizations: () => void;
  onSwitchOrganization: (slug: string) => void;
  compact: boolean;
  aiLabel: string | null;
  aiApp: AppId | null;
  onSettings: (section: SettingsSection) => void;
  onShortcuts: () => void;
}

export function Account({ auth, organizations, onRefreshOrganizations, onSwitchOrganization, compact, aiLabel, aiApp, onSettings, onShortcuts }: Props) {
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
  const orgName = signedIn ? organizationName(organizations, state.identity.organization) : "";

  return (
    <div className={signedIn ? "side-foot account" : "side-foot signed-out"}>
      {open && (
        <UserMenu
          identity={signedIn ? { name: state.identity.name, organization: orgName } : undefined}
          organizations={signedIn ? organizations : null}
          onSwitchOrganization={onSwitchOrganization}
          compact={compact}
          onSignIn={configured && state.status !== "loading" ? signIn : undefined}
          note={note}
          aiLabel={aiLabel}
          aiApp={aiApp}
          trigger={trigger}
          onClose={close}
          onSettings={onSettings}
          onShortcuts={onShortcuts}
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
        onClick={() => {
          if (!open && signedIn) onRefreshOrganizations();
          setOpen((v) => !v);
        }}
      >
        {signedIn ? (
          <>
            <span className="avatar">{initials(state.identity.name)}</span>
            <span className="who" title={state.identity.email}>
              <span className="who-name">{state.identity.name}</span>
              <span className="who-org">{orgName}</span>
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
  organizations: OrganizationsState | null;
  onSwitchOrganization: (slug: string) => void;
  compact: boolean;
  onSignIn?: () => void;
  note?: string;
  aiLabel: string | null;
  aiApp: AppId | null;
  trigger: React.RefObject<HTMLButtonElement | null>;
  onClose: (refocus: boolean) => void;
  onSettings: (section: SettingsSection) => void;
  onShortcuts: () => void;
  onSignOut: () => void;
}

function OrganizationRows({ organizations, onPick }: Readonly<{ organizations: OrganizationsState; onPick: (slug: string) => void }>) {
  const [query, setQuery] = useState("");
  const shown = filterOrganizations(organizations.list, query);
  return (
    <div className="menu-orgs" role="group" aria-label="Organización">
      <div className="menu-heading">Organización</div>
      {organizations.list.length > SEARCH_FROM && (
        <label className="menu-search">
          <SearchIcon />
          <input className="menu-search-input" aria-label="Buscar organización" placeholder="Buscar organización" value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
      )}
      <div className="menu-orgs-list">
        {shown.map((o) => (
          <button key={o.slug} role="menuitemradio" aria-checked={o.slug === organizations.active} className="menu-row" title={o.name} onClick={() => onPick(o.slug)}>
            <span className="menu-check" aria-hidden="true">{o.slug === organizations.active ? "✓" : ""}</span>
            <span className="menu-label">{o.name}</span>
          </button>
        ))}
        {!shown.length && <div className="menu-heading">Ninguna coincide.</div>}
      </div>
    </div>
  );
}

function UserMenu({ identity, organizations, onSwitchOrganization, compact, note, onSignIn, aiLabel, aiApp, trigger, onClose, onSettings, onShortcuts, onSignOut }: MenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled), [role="menuitemradio"], .menu-search-input') ?? [])];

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
    const typing = (e.target as HTMLElement).tagName === "INPUT";
    const move = (to: number) => {
      e.preventDefault();
      list[(to + list.length) % list.length]?.focus();
    };
    if (e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowUp") move(i - 1);
    else if (e.key === "Home" && !typing) move(0);
    else if (e.key === "End" && !typing) move(list.length - 1);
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
      {organizations && organizations.list.length > 1 && (
        <>
          <OrganizationRows organizations={organizations} onPick={(slug) => {
            onClose(true);
            if (slug !== organizations.active) onSwitchOrganization(slug);
          }} />
          <div className="menu-sep" role="separator" />
        </>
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
