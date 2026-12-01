import { useCallback, useEffect, useRef, useState } from "react";
import type { AppId } from "../ai/apps";
import type { Auth } from "../auth/useAuth";
import type { Organization } from "../sharing/contract";
import type { OrganizationsState } from "../sharing/organizations";
import { AppMark } from "./AppMark";
import { PlugIcon } from "./Connections";
import { ChevronIcon, DownloadIcon, GaugeIcon, GearIcon, KeyboardIcon, NewsIcon, SearchIcon, SignOutIcon, SparkIcon, UserIcon } from "./icons";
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

export const withTier = (name: string, tier: string | null) => (tier ? `${name} · ${tier}` : name);

export function filterOrganizations(list: readonly Organization[], query: string): Organization[] {
  const q = query.trim().toLowerCase();
  return q ? list.filter((o) => o.name.toLowerCase().includes(q) || o.slug.includes(q)) : [...list];
}

interface Props {
  auth: Auth;
  organizations: OrganizationsState;
  /** The active organisation's plan; null when unknown. */
  tier?: string | null;
  /** Offers "Tu plan" in the menu. */
  showPlan?: boolean;
  onRefreshOrganizations: () => void;
  onSwitchOrganization: (slug: string) => void;
  compact: boolean;
  aiLabel: string | null;
  aiApp: AppId | null;
  onSettings: (section: SettingsSection) => void;
  onShortcuts: () => void;
  onReleaseNotes: () => void;
  onCheckUpdates?: () => void;
}

export function Account({ auth, organizations, tier = null, showPlan = false, onRefreshOrganizations, onSwitchOrganization, compact, aiLabel, aiApp, onSettings, onShortcuts, onReleaseNotes, onCheckUpdates }: Readonly<Props>) {
  const { state, configured, signIn, cancel } = auth;
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) trigger.current?.focus();
  }, []);

  if (state.status === "pending") return <PendingFoot compact={compact} onCancel={cancel} />;

  const signedIn = state.status === "signedIn";
  const note = state.status === "signedOut" || state.status === "signedIn" ? state.note : undefined;
  const orgName = signedIn ? withTier(organizationName(organizations, state.identity.organization), tier) : "";
  const status = signedIn && state.offline ? `${orgName} · Sin conexión` : orgName;

  return (
    <div className={signedIn ? "side-foot account" : "side-foot signed-out"}>
      {open && (
        <UserMenu
          identity={signedIn ? { name: state.identity.name, organization: orgName } : undefined}
          organizations={signedIn ? organizations : null}
          tier={tier}
          showPlan={signedIn && showPlan}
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
        onClick={() => {
          if (!open && signedIn) onRefreshOrganizations();
          setOpen((v) => !v);
        }}
      >
        <TriggerContent identity={signedIn ? state.identity : null} organization={status} compact={compact} />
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

function PendingFoot({ compact, onCancel }: Readonly<{ compact: boolean; onCancel: () => void }>) {
  return (
    <div className="side-foot pending">
      <span className="dot busy" />
      {!compact && <span className="foot-text">Continúa en el navegador</span>}
      <button className="link" title="Cancelar inicio de sesión" aria-label="Cancelar inicio de sesión" onClick={onCancel}>
        {compact ? "×" : "Cancelar"}
      </button>
    </div>
  );
}

function TriggerContent({ identity, organization, compact }: Readonly<{ identity: { name: string; email?: string } | null; organization: string; compact: boolean }>) {
  if (identity) {
    return (
      <>
        <span className="avatar">{initials(identity.name)}</span>
        <span className="who" title={identity.email}>
          <span className="who-name">{identity.name}</span>
          <span className="who-org">{organization}</span>
        </span>
      </>
    );
  }
  return (
    <>
      {compact ? <UserIcon /> : <span className="dot" />}
      <span className="foot-text">Sin sesión · pizarras en este equipo</span>
    </>
  );
}

interface MenuProps {
  identity?: { name: string; organization?: string | null };
  organizations: OrganizationsState | null;
  tier: string | null;
  showPlan: boolean;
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
  onReleaseNotes: () => void;
  onCheckUpdates?: () => void;
  onSignOut: () => void;
}

function OrganizationRows({ organizations, tier, onPick }: Readonly<{ organizations: OrganizationsState; tier: string | null; onPick: (slug: string) => void }>) {
  const [query, setQuery] = useState("");
  const shown = filterOrganizations(organizations.list, query);
  return (
    <fieldset className="menu-orgs" aria-label="Organización">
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
            {tier && o.slug === organizations.active && <span className="menu-aside">{tier}</span>}
          </button>
        ))}
        {!shown.length && <div className="menu-heading">Ninguna coincide.</div>}
      </div>
    </fieldset>
  );
}

function UserMenu({ identity, organizations, tier, showPlan, onSwitchOrganization, compact, note, onSignIn, aiLabel, aiApp, trigger, onClose, onSettings, onShortcuts, onReleaseNotes, onCheckUpdates, onSignOut }: Readonly<MenuProps>) {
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
          <OrganizationRows organizations={organizations} tier={tier} onPick={(slug) => {
            onClose(true);
            if (slug !== organizations.active) onSwitchOrganization(slug);
          }} />
          <hr className="menu-sep" />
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
      <hr className="menu-sep" />
      {showPlan && (
        <button role="menuitem" className="menu-row" onClick={run(() => onSettings("plan"))}>
          <GaugeIcon />
          <span className="menu-label">Tu plan</span>
          {tier && <span className="menu-aside">{tier}</span>}
        </button>
      )}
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
          <hr className="menu-sep" />
          <button role="menuitem" className="menu-row" onClick={run(onSignOut)}>
            <SignOutIcon />
            <span className="menu-label">Cerrar sesión</span>
          </button>
        </>
      )}
    </div>
  );
}
