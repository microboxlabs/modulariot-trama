import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { billingMessage, hasAccess, type Plan, type PlanApi } from "../platform/plan";
import { configuredServer } from "../sharing/api";
import type { Organization } from "../sharing/contract";
import type { TrialEnd } from "./access";
import { filterOrganizations, SEARCH_FROM } from "./Account";
import { accountUrl } from "./accountUrl";
import { openExternal } from "./external";
import { ChevronIcon, SearchIcon } from "./icons";
import { AccessFrame } from "./SignInScreen";

export const TRIAL_ENDED = "Tu prueba gratuita terminó. Elige un plan para seguir usando Trama.";
export const ON_THE_SITE = "Los planes se eligen y se pagan en tu cuenta de Trama, en el navegador. Cuando termines, vuelve aquí.";

/** Opens the organisation's account page on the site; the error to show when it cannot. */
export function openAccount(site: string | null, slug: string, open: (url: string) => void): string | null {
  if (!site) return billingMessage(503, "billing_unavailable");
  try {
    open(accountUrl(site, slug));
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

interface OrganizationMenuProps {
  organizations: readonly Organization[];
  active: string;
  owned: readonly string[] | null;
  busy: boolean;
  onPick: (slug: string) => void;
}

function OrganizationMenu({ organizations, active, owned, busy, onPick }: Readonly<OrganizationMenuProps>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const name = organizations.find((o) => o.slug === active)?.name ?? active;
  const items = () => [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitemradio"], .menu-search-input') ?? [])];

  useEffect(() => {
    if (!open) return;
    items()[0]?.focus();
    const outside = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  if (organizations.length < 2) {
    return <p className="picker-org">Organización: <strong>{name}</strong></p>;
  }

  const close = () => {
    setOpen(false);
    setQuery("");
    trigger.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    const move = (to: number) => {
      e.preventDefault();
      list[(to + list.length) % list.length]?.focus();
    };
    if (e.key === "ArrowDown") move(i + 1);
    else if (e.key === "ArrowUp") move(i - 1);
    else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (e.key === "Tab") setOpen(false);
  };
  const shown = filterOrganizations(organizations, query);
  return (
    <div className="picker-org" ref={ref}>
      <span id="picker-org-label">Organización:</span>
      <button ref={trigger} type="button" className="picker-org-trigger" aria-haspopup="menu" aria-expanded={open} aria-describedby="picker-org-label" aria-busy={busy} disabled={busy} onClick={() => (open ? close() : setOpen(true))}>
        <span className="picker-org-name">{name}</span>
        {busy ? <span className="dot busy" aria-hidden="true" /> : <ChevronIcon />}
      </button>
      {open && (
        <div className="menu picker-org-menu" role="menu" aria-label="Organización" tabIndex={-1} onKeyDown={onKeyDown}>
          {organizations.length > SEARCH_FROM && (
            <label className="menu-search">
              <SearchIcon />
              <input className="menu-search-input" aria-label="Buscar organización" placeholder="Buscar organización" value={query} onChange={(e) => setQuery(e.target.value)} />
            </label>
          )}
          <div className="menu-orgs-list">
            {shown.map((o) => (
              <button key={o.slug} type="button" role="menuitemradio" aria-checked={o.slug === active} className="menu-row" title={o.name} onClick={() => {
                close();
                if (o.slug !== active) onPick(o.slug);
              }}>
                <span className="menu-check" aria-hidden="true">{o.slug === active ? "✓" : ""}</span>
                <span className="menu-label">{o.name}</span>
                {owned?.includes(o.slug) && <span className="menu-aside">Tuya</span>}
              </button>
            ))}
            {!shown.length && <div className="menu-heading">Ninguna coincide.</div>}
          </div>
        </div>
      )}
    </div>
  );
}

function MemberNote({ name, alternative, onSwitch }: Readonly<{ name: string; alternative: Organization | null; onSwitch: (slug: string) => void }>) {
  return (
    <p className="picker-member">
      Solo el dueño de {name} puede contratar su plan.{" "}
      {alternative ? (
        <>Pídeselo o <button type="button" className="link picker-member-switch" onClick={() => onSwitch(alternative.slug)}>cambia a {alternative.name}</button>, que es tuya.</>
      ) : "Pídeselo a esa persona."}
    </p>
  );
}

export interface ChoosePlanProps {
  api: PlanApi;
  organizations: readonly Organization[];
  /** Slug of the active organisation, the one `api` reads. */
  active: string;
  onSwitch?: (slug: string) => void;
  /** The organisation picked with `onSwitch` is being read. */
  switching?: boolean;
  /** Slugs the person owns, when known already; otherwise they are read. */
  owned?: readonly string[];
  trialEnd?: TrialEnd;
  /** A plan in force was read after the window regained focus. */
  onPlan: (plan: Plan) => void;
  onSignOut?: () => void;
  open?: (url: string) => void;
  /** The product site that serves the account page. */
  site?: string | null;
}

/** The organisation has no plan in force: an owner chooses one on the site; a member asks the owner. */
export function ChoosePlan({ api, organizations, active, onSwitch, switching = false, owned: known, trialEnd, onPlan, onSignOut, open = openExternal, site = configuredServer() }: Readonly<ChoosePlanProps>) {
  const [read, setRead] = useState<readonly string[] | null>(null);
  const owned = known ?? read;
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    setRead(null);
    setError(null);
    if (!known) void api.owned().then((o) => current && setRead(o));
    const onFocus = () => {
      void api.plan().then((plan) => {
        if (current && plan && hasAccess(plan)) onPlan(plan);
      });
    };
    window.addEventListener("focus", onFocus);
    return () => {
      current = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [api, onPlan, known]);

  const owner = owned?.includes(active);
  const name = organizations.find((o) => o.slug === active)?.name ?? active;
  const alternative = owned ? organizations.find((o) => o.slug !== active && owned.includes(o.slug)) ?? null : null;
  const switchTo = (slug: string) => onSwitch?.(slug);

  return (
    <AccessFrame label="Elige tu plan">
      <h1>Elige tu plan</h1>
      <div className="picker-context">
        {onSwitch ? (
          <OrganizationMenu organizations={organizations} active={active} owned={owned} busy={switching} onPick={switchTo} />
        ) : (
          <p className="picker-org">Organización: <strong>{name}</strong></p>
        )}
        {trialEnd === "ended" && <p className="picker-trial-ended">{TRIAL_ENDED}</p>}
        {owner === false && <MemberNote name={name} alternative={onSwitch ? alternative : null} onSwitch={switchTo} />}
      </div>
      {owner !== false && (
        <>
          <p className="dialog-description">{ON_THE_SITE}</p>
          <div className="dialog-actions">
            <button type="button" className="signin" disabled={switching} onClick={() => setError(openAccount(site, active, open))}>Elegir plan</button>
          </div>
        </>
      )}
      {error && <p className="dialog-error signin-error" role="alert">{error}</p>}
      {onSignOut && (
        <div className="signin-links">
          <button type="button" className="link" onClick={onSignOut}>Cerrar sesión</button>
        </div>
      )}
    </AccessFrame>
  );
}
