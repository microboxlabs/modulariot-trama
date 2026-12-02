import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { BillingError, clp, OWNER_ONLY, type Offer, type Period, type Plan, type PlanApi, type Promo } from "../platform/plan";
import { openExternal } from "./external";
import { ENTERPRISE_URL, FEATURE_LABEL, limitText, PER, priceOf, RECOMMENDED, ROWS } from "./planText";
import { AccessFrame } from "./SignInScreen";

const TRIAL_GONE = new Set(["trial_disabled", "trial_used", "trial_not_eligible"]);
const STILL_WAITING = "Aún no vemos el pago. Puede tardar unos minutos.";

/** Milliseconds before the `attempt`-th plan check after a checkout: 3 s growing to 30 s. */
export const waitBefore = (attempt: number) => Math.min(30_000, Math.round(3000 * 1.6 ** attempt));
/** Checks after a checkout before the screen stops on its own and waits for "Ya pagué". */
export const MAX_CHECKS = 40;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface PlanPickerProps {
  api: PlanApi;
  organization: string;
  onPlan: (plan: Plan) => void;
  /** First choice: the window has nothing behind it, so it offers to sign out. */
  onSignOut?: () => void;
  /** Change of plan from Tu plan. */
  onClose?: () => void;
  /** The plan in force when the screen opened; a checkout is done when the plan read differs from it. */
  current?: Plan | null;
  open?: (url: string) => void;
  wait?: (ms: number) => Promise<void>;
}

const same = (a: Plan, b: Plan) => a.status === b.status && a.offer?.code === b.offer?.code && a.source === b.source && a.validUntil === b.validUntil;

/** The plan read shows the offer just paid for, and is not the plan from before the checkout. */
export const paid = (plan: Plan | null, offer: string, before: Plan | null = null): plan is Plan =>
  plan?.status === "ACTIVE" && plan.offer?.code === offer && !(before && same(before, plan));

function OfferCard({ offer, period, promo, action }: Readonly<{ offer: Offer; period: Period; promo: Promo | null; action: ReactNode }>) {
  const price = priceOf(offer, period);
  const intro = promo && period === "MONTHLY" && promo.offers.includes(offer.code) ? promo : null;
  const recommended = offer.code === RECOMMENDED;
  return (
    <li className={recommended ? "offer recommended" : "offer"} aria-label={offer.name}>
      <div className="offer-head">
        <span className="offer-name">{offer.name}</span>
        {recommended && <span className="offer-badge">Recomendado</span>}
      </div>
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
            </>
          )}
        </div>
      )}
      <ul className="offer-items">
        {ROWS.map((row) => (
          <li key={row.limit}>
            {row.label}: {limitText(row, offer.limits[row.limit])}
          </li>
        ))}
        {FEATURE_LABEL.filter(([f]) => offer.features[f]).map(([f, label]) => (
          <li key={f}>{label}</li>
        ))}
      </ul>
      {action}
    </li>
  );
}

function Waiting({ busy, onBack, onCheck }: Readonly<{ busy: boolean; onBack: () => void; onCheck: () => void }>) {
  return (
    <div className="picker-waiting">
      <p className="dialog-description">Completa el pago en el navegador. Cuando termines, vuelve aquí.</p>
      <output className="access-pending"><span className="dot busy" />Esperando el pago</output>
      <div className="dialog-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onBack}>Elegir otro plan</button>
        <button type="button" className="signin" disabled={busy} onClick={onCheck}>Ya pagué</button>
      </div>
    </div>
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
      {promo ? (
        <p className="dialog-description picker-promo-on">
          Código {promo.code} aplicado{period === "ANNUAL" ? ". Vale solo para el pago mensual." : "."}{" "}
          <button type="button" className="link" onClick={onDrop}>Quitar</button>
        </p>
      ) : (
        <form className="picker-promo" onSubmit={onCheck}>
          <input className="dialog-input" aria-label="¿Tienes un código?" placeholder="¿Tienes un código?" value={code} onChange={(e) => onCode(e.target.value)} disabled={busy === "promo"} />
          <button type="submit" className="secondary" disabled={!code.trim() || !!busy}>Aplicar</button>
        </form>
      )}
      {promoError && <p className="dialog-error" role="alert">{promoError}</p>}
      {trial && <button type="button" className="link picker-trial" disabled={!!busy} onClick={trial}>Probar 14 días</button>}
    </div>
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
  children: ReactNode;
}

function OfferList({ offers, period, onPeriod, promo, canBuy, busy, onContract, children }: Readonly<OfferListProps>) {
  const onSale = offers.filter((o) => o.purchasable && priceOf(o, "MONTHLY") !== null);
  return (
    <>
      <div className="picker-period segmented" role="radiogroup" aria-label="Forma de pago">
        {(["MONTHLY", "ANNUAL"] as const).map((p) => (
          <button key={p} type="button" role="radio" aria-checked={period === p} className={period === p ? "on" : ""} onClick={() => onPeriod(p)}>
            {p === "MONTHLY" ? "Mensual" : "Anual"}
          </button>
        ))}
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
      {children}
    </>
  );
}

/** Offers on sale, monthly or annual, a promo code, the trial and Enterprise. Only an owner contracts. */
export function PlanPicker({ api, organization, onPlan, onSignOut, onClose, current: before = null, open = openExternal, wait = sleep }: Readonly<PlanPickerProps>) {
  const [offers, setOffers] = useState<Offer[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [owner, setOwner] = useState<boolean | null>(null);
  const [tab, setTab] = useState<"planes" | "enterprise">("planes");
  const [period, setPeriod] = useState<Period>("MONTHLY");
  const [code, setCode] = useState("");
  const [promo, setPromo] = useState<Promo | null>(null);
  const [promoError, setPromoError] = useState<string | null>(null);
  const [trialGone, setTrialGone] = useState(!!onClose);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoadError(null);
    api.offers().then(setOffers, (e: unknown) => setLoadError(e instanceof Error ? e.message : String(e)));
  }, [api]);
  useEffect(() => {
    load();
    let current = true;
    void api.owner().then((o) => current && setOwner(o));
    return () => {
      current = false;
    };
  }, [api, load]);

  useEffect(() => {
    if (!waiting) return;
    let current = true;
    void (async () => {
      for (let attempt = 0; attempt < MAX_CHECKS && current; attempt++) {
        await wait(waitBefore(attempt));
        if (!current) return;
        const plan = await api.plan();
        if (current && paid(plan, waiting, before)) return onPlan(plan);
      }
    })();
    return () => {
      current = false;
    };
  }, [waiting, api, onPlan, wait, before]);

  const fail = (e: unknown) => {
    if (e instanceof BillingError && e.status === 403 && !e.code) setOwner(false);
    setError(e instanceof Error ? e.message : String(e));
  };

  const run = async (what: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(what);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };

  const contract = (offer: Offer) =>
    run(offer.code, async () => {
      const applies = promo && period === "MONTHLY" && promo.offers.includes(offer.code) ? promo.code : undefined;
      const url = await api.checkout(offer.code, period, applies);
      open(url);
      setWaiting(offer.code);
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
        if (err instanceof BillingError && err.status === 403 && !err.code) setOwner(false);
        setPromoError(err instanceof Error ? err.message : String(err));
      },
    ).finally(() => setBusy(null));
  };

  const checkNow = (offer: string) =>
    run("check", async () => {
      const plan = await api.plan();
      if (paid(plan, offer, before)) onPlan(plan);
      else setNotice(STILL_WAITING);
    });

  const canBuy = owner !== false;

  let body: ReactNode;
  if (waiting) {
    body = <Waiting busy={!!busy} onBack={() => setWaiting(null)} onCheck={() => void checkNow(waiting)} />;
  } else if (tab === "enterprise") {
    body = (
      <div className="picker-enterprise">
        <p className="dialog-description">Límites a la medida, inicio de sesión SAML y factura. Te preparamos una cotización.</p>
        <div className="dialog-actions">
          <button type="button" className="signin" onClick={() => open(ENTERPRISE_URL)}>Hablemos</button>
        </div>
      </div>
    );
  } else if (loadError) {
    body = (
      <div className="picker-enterprise">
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
      <OfferList offers={offers} period={period} onPeriod={setPeriod} promo={promo} canBuy={canBuy} busy={busy} onContract={(o) => void contract(o)}>
        {canBuy ? (
          <Extras promo={promo} period={period} code={code} onCode={setCode} onCheck={checkPromo} onDrop={() => setPromo(null)} promoError={promoError}
            busy={busy} trial={trialGone ? null : () => void trial()} />
        ) : (
          <p className="dialog-description picker-member">{OWNER_ONLY}</p>
        )}
      </OfferList>
    );
  }

  return (
    <AccessFrame label="Elige tu plan" wide>
      <h1>{onClose ? "Cambiar plan" : "Elige tu plan"}</h1>
      <p className="dialog-description picker-org">{organization}</p>
      {!waiting && (
        <div className="segmented picker-tabs" role="tablist" aria-label="Planes">
          <button type="button" role="tab" aria-selected={tab === "planes"} className={tab === "planes" ? "on" : ""} onClick={() => setTab("planes")}>Planes</button>
          <button type="button" role="tab" aria-selected={tab === "enterprise"} className={tab === "enterprise" ? "on" : ""} onClick={() => setTab("enterprise")}>Enterprise</button>
        </div>
      )}
      {body}
      {notice && <output className="dialog-description signin-notice">{notice}</output>}
      {error && <p className="dialog-error signin-error" role="alert">{error}</p>}
      <div className="signin-links">
        {onClose && <button type="button" className="link" onClick={onClose}>Volver</button>}
        {onSignOut && <button type="button" className="link" onClick={onSignOut}>Cerrar sesión</button>}
      </div>
    </AccessFrame>
  );
}
