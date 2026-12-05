import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { BillingError, billingMessage, clp, type Offer, type Period, type Plan, type PlanApi, type Promo } from "../platform/plan";
import { configuredServer } from "../sharing/api";
import type { Organization } from "../sharing/contract";
import { isDesktop } from "../storage/storage";
import type { TrialEnd } from "./access";
import { filterOrganizations, SEARCH_FROM } from "./Account";
import { openExternal } from "./external";
import { ChevronIcon, SearchIcon } from "./icons";
import { annualSaving, ENTERPRISE_URL, FEATURE_LABEL, PER, priceOf, RECOMMENDED, ROWS, type Row } from "./planText";
import { AccessFrame } from "./SignInScreen";
import { checkoutUrl, openCheckoutWindow, type CheckoutWindow, type OpenCheckout } from "./checkoutWindow";

const TRIAL_GONE = new Set(["trial_disabled", "trial_used", "trial_not_eligible"]);
const STILL_WAITING = "Aún no vemos el pago. Puede tardar unos minutos.";
const ENTERPRISE_TEXT = "SAML, factura y límites a la medida.";
export const TRIAL_ENDED = "Tu prueba gratuita terminó. Elige un plan para seguir usando Trama.";

/** Milliseconds between plan checks while the payment window is open. */
export const CHECK_EVERY = 4000;
/** Checks during the 15 minutes a checkout session lasts; then the screen waits for "Ya pagué". */
export const MAX_CHECKS = 225;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type WaitingCheckout = { offer: string; before: Plan | null; url?: string };

export interface PlanPickerProps {
  api: PlanApi;
  organizations: readonly Organization[];
  /** Slug of the active organisation, the one `api` reads. */
  active: string;
  /** Makes another organisation the active one. */
  onSwitch?: (slug: string) => void;
  /** The organisation picked with `onSwitch` is being read. */
  switching?: boolean;
  /** The trial did not start at entry: used already, or not offered. */
  trialEnd?: TrialEnd;
  onPlan: (plan: Plan) => void;
  /** First choice: the window has nothing behind it, so it offers to sign out. */
  onSignOut?: () => void;
  /** Change of plan from Tu plan. */
  onClose?: () => void;
  /** The plan in force when the screen opened; a checkout is done when the plan read differs from it. */
  current?: Plan | null;
  open?: (url: string) => void;
  openCheckout?: OpenCheckout;
  /** The product site that serves the payment page. */
  site?: string | null;
  wait?: (ms: number) => Promise<void>;
}

const same = (a: Plan, b: Plan) => a.status === b.status && a.offer?.code === b.offer?.code && a.source === b.source && a.validUntil === b.validUntil;

/** The plan read shows the offer just paid for, and is not the plan from before the checkout. */
export const paid = (plan: Plan | null, offer: string, before: Plan | null = null): plan is Plan =>
  plan?.status === "ACTIVE" && plan.offer?.code === offer && !(before && same(before, plan));

const limitValue = (row: Row, allowed: number | null) => {
  if (allowed === null) return "Sin límite";
  return row.limit === "minRefreshSeconds" ? `cada ${allowed} s` : String(allowed);
};

const CheckMark = () => (
  <svg width={14} height={14} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m3.5 8.5 3 3 6-7" />
  </svg>
);

function OfferCard({ offer, period, promo, action }: Readonly<{ offer: Offer; period: Period; promo: Promo | null; action: ReactNode }>) {
  const price = priceOf(offer, period);
  const intro = promo && period === "MONTHLY" && promo.offers.includes(offer.code) ? promo : null;
  const recommended = offer.code === RECOMMENDED;
  const features = FEATURE_LABEL.filter(([f]) => offer.features[f]);
  return (
    <li className={recommended ? "offer recommended" : "offer"} aria-label={offer.name}>
      <div className="offer-head">
        <span className="offer-name">{offer.name}</span>
        {recommended && <span className="offer-badge">Recomendado</span>}
      </div>
      <p className="offer-description">{offer.description}</p>
      {price !== null && (
        <div className="offer-price">
          {intro ? (
            <>
              <strong>{clp(intro.introPrice)}</strong> {PER.MONTHLY} <s>{clp(price)}</s>
              <span className="offer-intro">Por {intro.introMonths} {intro.introMonths === 1 ? "mes" : "meses"}, luego {clp(price)} {PER.MONTHLY}</span>
            </>
          ) : (
            <>
              <strong>{clp(price)}</strong> {PER[period]}
              {period === "ANNUAL" && <span className="offer-intro">Equivale a {clp(Math.round(price / 12))} {PER.MONTHLY}</span>}
            </>
          )}
        </div>
      )}
      <dl className="offer-limits">
        {ROWS.map((row) => (
          <div key={row.limit}>
            <dt>{row.limit === "minRefreshSeconds" ? "Actualización" : row.label}</dt>
            <dd>{limitValue(row, offer.limits[row.limit])}</dd>
          </div>
        ))}
      </dl>
      <ul className="offer-features">
        {features.map(([f, label]) => (
          <li key={f}><CheckMark />{label}</li>
        ))}
      </ul>
      <div className="offer-action">{action}</div>
    </li>
  );
}

function Waiting({ url, closed, busy, onBack, onCheck }: Readonly<{ url?: string; closed: boolean; busy: boolean; onBack: () => void; onCheck: () => void }>) {
  const message = closed ? "Trama sigue comprobando el pago." : "Completa el pago en la ventana que se abrió.";
  return (
    <div className="picker-waiting">
      {url
        ? <p className="dialog-description"><a className="link" href={url} target="_blank" rel="noopener noreferrer">Abrir página de pago</a></p>
        : <p className="dialog-description">{message}</p>}
      <output className="access-pending"><span className="dot busy" />Esperando el pago</output>
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onBack}>Elegir otro plan</button>
        <button type="button" className="signin" disabled={busy} onClick={onCheck}>Ya pagué</button>
      </div>
    </div>
  );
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

interface ExtrasProps {
  promo: Promo | null;
  period: Period;
  code: string;
  onCode: (code: string) => void;
  onCheck: (e: FormEvent) => void;
  onDrop: () => void;
  promoError: string | null;
  busy: string | null;
  /** Null once the platform says the trial is not available. */
  trial: (() => void) | null;
}

function Extras({ promo, period, code, onCode, onCheck, onDrop, promoError, busy, trial }: Readonly<ExtrasProps>) {
  return (
    <div className="picker-extras">
      <div className="picker-extras-promo">
        {promo ? (
          <p className="picker-promo-on">
            Código <strong>{promo.code}</strong> aplicado{period === "ANNUAL" ? ". Vale solo para el pago mensual." : "."}{" "}
            <button type="button" className="link" onClick={onDrop}>Quitar</button>
          </p>
        ) : (
          <form className="picker-promo" onSubmit={onCheck}>
            <input className="dialog-input" aria-label="¿Tienes un código?" placeholder="¿Tienes un código?" value={code} onChange={(e) => onCode(e.target.value)} disabled={busy === "promo"} />
            <button type="submit" className="secondary" disabled={!code.trim() || !!busy}>Aplicar</button>
          </form>
        )}
        {promoError && <p className="dialog-error" role="alert">{promoError}</p>}
      </div>
      {trial && (
        <p className="picker-trial">
          ¿Prefieres probar antes?{" "}
          <button type="button" className="link" disabled={!!busy} onClick={trial}>Probar 14 días</button>
        </p>
      )}
    </div>
  );
}

function PeriodSwitch({ period, saving, onPeriod }: Readonly<{ period: Period; saving: string | null; onPeriod: (p: Period) => void }>) {
  return (
    <label className="picker-period">
      <input type="checkbox" role="switch" checked={period === "ANNUAL"} onChange={(e) => onPeriod(e.target.checked ? "ANNUAL" : "MONTHLY")} />
      <span>Pago anual</span>
      {saving && <span className="picker-saving">{saving}</span>}
    </label>
  );
}

interface OfferListProps {
  offers: Offer[];
  period: Period;
  onPeriod: (p: Period) => void;
  promo: Promo | null;
  canBuy: boolean;
  busy: string | null;
  onContract: (o: Offer) => void;
  onEnterprise: () => void;
  children: ReactNode;
}

function OfferList({ offers, period, onPeriod, promo, canBuy, busy, onContract, onEnterprise, children }: Readonly<OfferListProps>) {
  const onSale = offers.filter((o) => o.purchasable && priceOf(o, "MONTHLY") !== null);
  const annual = onSale.some((o) => o.annualPrice !== null);
  const enterprise = offers.find((o) => !o.purchasable);
  return (
    <>
      <div className="picker-bar">
        <h2>Planes</h2>
        {annual && <PeriodSwitch period={period} saving={annualSaving(onSale)} onPeriod={onPeriod} />}
      </div>
      <ul className="offers">
        {onSale.map((o) => (
          <OfferCard key={o.code} offer={o} period={period} promo={promo}
            action={canBuy && priceOf(o, period) !== null && (
              <button type="button" className={o.code === RECOMMENDED ? "signin" : "secondary"} disabled={!!busy} onClick={() => onContract(o)}>
                {busy === o.code ? "Abriendo…" : `Contratar ${o.name}`}
              </button>
            )} />
        ))}
      </ul>
      <div className="picker-enterprise">
        <div>
          <span className="offer-name">{enterprise?.name ?? "Enterprise"}</span>
          <span className="picker-enterprise-text">{enterprise?.description ?? ENTERPRISE_TEXT}</span>
        </div>
        <button type="button" className="secondary" onClick={onEnterprise}>Hablemos</button>
      </div>
      {children}
    </>
  );
}

/** Offers on sale, monthly or annual, a promo code, the trial and Enterprise. Only an owner contracts. */
export function PlanPicker({ api, organizations, active, onSwitch, switching = false, trialEnd, onPlan, onSignOut, onClose, current: before = null, open = openExternal, openCheckout = isDesktop() ? openCheckoutWindow : undefined, site = configuredServer(), wait = sleep }: Readonly<PlanPickerProps>) {
  const [offers, setOffers] = useState<Offer[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [owned, setOwned] = useState<string[] | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>("MONTHLY");
  const [code, setCode] = useState("");
  const [promo, setPromo] = useState<Promo | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [trialGone, setTrialGone] = useState(!!onClose || !!trialEnd);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<WaitingCheckout | null>(null);
  const [windowClosed, setWindowClosed] = useState(false);
  const payment = useRef<{ window?: CheckoutWindow } | null>(null);
  const changing = !!onClose;

  const load = useCallback(() => {
    setLoadError(null);
    api.offers().then(setOffers, (e: unknown) => setLoadError(e instanceof Error ? e.message : String(e)));
  }, [api]);
  useEffect(() => {
    load();
    setPromo(null);
    setPromoError(null);
    setTrialGone(changing || !!trialEnd);
    setError(null);
    setNotice(null);
    let current = true;
    void api.owned().then((o) => current && setOwned(o));
    return () => {
      current = false;
    };
  }, [api, load, changing, trialEnd]);

  const owner = refused === active ? false : owned?.includes(active);
  const name = organizations.find((o) => o.slug === active)?.name ?? active;
  const alternative = owned ? organizations.find((o) => o.slug !== active && owned.includes(o.slug)) ?? null : null;

  const closePayment = useCallback(() => {
    const checkout = payment.current;
    payment.current = null;
    checkout?.window?.close();
  }, []);
  useLayoutEffect(() => {
    setWaiting(null);
    return closePayment;
  }, [api, closePayment]);

  const done = useCallback((plan: Plan) => {
    closePayment();
    setWaiting(null);
    onPlan(plan);
  }, [closePayment, onPlan]);

  useEffect(() => {
    if (!waiting) return;
    let current = true;
    void (async () => {
      for (let attempt = 0; attempt < MAX_CHECKS && current; attempt++) {
        await wait(CHECK_EVERY);
        if (!current) return;
        const plan = await api.plan();
        if (current && paid(plan, waiting.offer, waiting.before)) return done(plan);
      }
    })();
    return () => {
      current = false;
    };
  }, [waiting, api, done, wait]);

  const notOwner = (e: unknown) => e instanceof BillingError && e.status === 403 && !e.code;

  const run = async (what: string, action: () => Promise<void>) => {
    if (busy || switching) return;
    setBusy(what);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      if (notOwner(e)) setRefused(active);
      else setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const contract = (offer: Offer) =>
    run(offer.code, async () => {
      const applies = promo && period === "MONTHLY" && promo.offers.includes(offer.code) ? promo.code : undefined;
      if (!site) throw new BillingError(503, "billing_unavailable", billingMessage(503, "billing_unavailable"));
      closePayment();
      setWindowClosed(false);
      const checkout: { window?: CheckoutWindow } = {};
      payment.current = checkout;
      const closed = async () => {
        if (payment.current !== checkout) return;
        checkout.window = undefined;
        setWindowClosed(true);
        const plan = await api.plan();
        if (payment.current !== checkout) return;
        if (paid(plan, offer.code, before)) done(plan);
      };
      const session = await api.checkoutSession(offer.code, period, applies);
      if (payment.current !== checkout) return;
      const url = checkoutUrl(site, session.id);
      if (!openCheckout) return setWaiting({ offer: offer.code, before, url });
      const opened = await openCheckout(url, `Contratar ${offer.name}`, () => void closed());
      if (payment.current !== checkout) return opened.close();
      checkout.window = opened;
      setWaiting({ offer: offer.code, before });
    });

  const trial = () =>
    run("trial", async () => {
      try {
        onPlan(await api.trial());
      } catch (e) {
        if (e instanceof BillingError && e.code && TRIAL_GONE.has(e.code)) setTrialGone(true);
        throw e;
      }
    });

  const checkPromo = (e: FormEvent) => {
    e.preventDefault();
    const value = code.trim();
    if (!value || busy) return;
    setPromoError(null);
    setBusy("promo");
    api.checkPromo(value).then(
      (p) => {
        setPromo(p);
        setCode("");
      },
      (err: unknown) => {
        if (notOwner(err)) setRefused(active);
        else setPromoError(err instanceof Error ? err.message : String(err));
      },
    ).finally(() => setBusy(null));
  };

  const checkNow = ({ offer, before }: WaitingCheckout) =>
    run("check", async () => {
      const checkout = payment.current;
      const plan = await api.plan();
      if (!checkout || payment.current !== checkout) return;
      if (paid(plan, offer, before)) done(plan);
      else setNotice(STILL_WAITING);
    });

  const canBuy = owner !== false;
  const switchTo = (slug: string) => onSwitch?.(slug);

  let body: ReactNode;
  if (waiting) {
    body = <Waiting url={waiting.url} closed={windowClosed} busy={!!busy} onBack={() => {
      closePayment();
      setWaiting(null);
    }} onCheck={() => void checkNow(waiting)} />;
  } else if (loadError) {
    body = (
      <div className="picker-waiting">
        <p className="dialog-error" role="alert">{loadError}</p>
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={load}>Reintentar</button>
        </div>
      </div>
    );
  } else if (!offers) {
    body = <output className="access-pending"><span className="dot busy" />Cargando planes</output>;
  } else {
    body = (
      <OfferList offers={offers} period={period} onPeriod={setPeriod} promo={promo} canBuy={canBuy} busy={busy ?? (switching ? "switch" : null)} onContract={(o) => void contract(o)} onEnterprise={() => open(ENTERPRISE_URL)}>
        {canBuy && (
          <Extras promo={promo} period={period} code={code} onCode={setCode} onCheck={checkPromo} onDrop={() => setPromo(null)} promoError={promoError}
            busy={busy} trial={trialGone ? null : () => void trial()} />
        )}
      </OfferList>
    );
  }

  return (
    <AccessFrame label="Elige tu plan" wide>
      <h1>{onClose ? "Cambiar plan" : "Elige tu plan"}</h1>
      <div className="picker-context">
        {waiting || !onSwitch ? (
          <p className="picker-org">Organización: <strong>{name}</strong></p>
        ) : (
          <OrganizationMenu organizations={organizations} active={active} owned={owned} busy={switching || !!busy} onPick={switchTo} />
        )}
        {!waiting && trialEnd === "ended" && <p className="picker-trial-ended">{TRIAL_ENDED}</p>}
        {!waiting && owner === false && <MemberNote name={name} alternative={onSwitch ? alternative : null} onSwitch={switchTo} />}
      </div>
      {body}
      {notice && <output className="dialog-description signin-notice">{notice}</output>}
      {error && <p className="dialog-error signin-error" role="alert">{error}</p>}
      <div className="signin-links">
        {onClose && <button type="button" className="link" onClick={onClose}>Volver</button>}
        {onSignOut && <button type="button" className="link" onClick={() => {
          closePayment();
          onSignOut();
        }}>Cerrar sesión</button>}
      </div>
    </AccessFrame>
  );
}
