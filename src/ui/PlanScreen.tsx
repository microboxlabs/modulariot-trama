import { useEffect, useState } from "react";
import { clp, type Offer, type Plan, type PlanApi, type Subscription } from "../platform/plan";
import { openExternal } from "./external";
import { day, ENTERPRISE_URL, FEATURE_LABEL, introText, limitText, PER, ROWS, statusText, type Row } from "./planText";

function UsageRow({ row, allowed, used }: Readonly<{ row: Row; allowed: number | null; used: number | undefined }>) {
  const measured = allowed !== null && allowed > 0 && row.used !== undefined && used !== undefined;
  const share = measured ? Math.min(1, used / allowed) : 0;
  return (
    <li className="plan-row">
      <span className="plan-row-label">{row.label}</span>
      <span className="plan-row-value">{limitText(row, allowed, row.used ? used : undefined)}</span>
      {measured && (
        <span className="plan-bar" aria-hidden="true">
          <span style={{ width: `${Math.round(share * 100)}%` }} />
        </span>
      )}
    </li>
  );
}

/** "Próximo cobro: $450 el 1 de enero · luego $19.990 /mes". */
export function nextCharge(s: Subscription, now = new Date()): string | null {
  if (s.status !== "ACTIVE" || s.amount === null) return null;
  const when = day(s.validUntil, now);
  const parts = [`Próximo cobro: ${clp(s.amount)}`];
  if (when) parts.push(`el ${when}`);
  if (s.introPrice !== null && s.listAmount !== null && s.listAmount !== s.amount) parts.push(`· luego ${clp(s.listAmount)} ${PER[s.period]}`);
  return parts.join(" ");
}

export interface PlanScreenProps {
  plan: Plan | null;
  /** The plan shown is the last known, not one read now. */
  stale: boolean;
  organization: string | null;
  usage: () => Promise<Record<string, number>>;
  /** Null without a platform. */
  api: PlanApi | null;
  onChangePlan: () => void;
  onPlan: (plan: Plan) => void;
}

export function PlanScreen({ plan, stale, organization, usage, api, onChangePlan, onPlan }: Readonly<PlanScreenProps>) {
  const [counters, setCounters] = useState<Record<string, number> | null>(null);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [owner, setOwner] = useState(false);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    usage().then((c) => current && setCounters(c), () => {});
    return () => {
      current = false;
    };
  }, [usage]);

  useEffect(() => {
    setOwner(false);
    setSubscription(null);
    setConfirming(false);
    if (!api) return;
    let current = true;
    api.offers().then((o) => current && setOffers(o), () => {});
    void api.owner().then(async (o) => {
      if (!current || !o) return;
      setOwner(true);
      const s = await api.subscription().catch(() => null);
      if (current) setSubscription(s);
    });
    return () => {
      current = false;
    };
  }, [api]);

  if (!organization) return <p className="plan-note">Elige una organización para ver su plan.</p>;
  if (!plan) return <p className="plan-note">No se pudo leer tu plan. Revisa tu conexión e inténtalo más tarde.</p>;

  const cancel = async () => {
    if (!api) return;
    setBusy(true);
    setError(null);
    try {
      setSubscription(await api.cancel());
      setConfirming(false);
      const fresh = await api.plan();
      if (fresh) onPlan(fresh);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const status = statusText(plan);
  const intro = introText(plan);
  const charge = subscription && nextCharge(subscription);
  const cancellable = owner && (subscription?.status === "ACTIVE" || subscription?.status === "PAST_DUE");
  return (
    <div className="plan">
      <div className="plan-head">
        <div>
          <div className="plan-tier">{plan.offer?.name ?? "Sin plan"}</div>
          {status && <div className="plan-source">{status}</div>}
          {intro && <div className="plan-source">{intro}</div>}
          {charge && <div className="plan-source">{charge}</div>}
        </div>
        {owner && api && (
          <button type="button" className="secondary plan-upgrade" onClick={onChangePlan}>
            {plan.status === "TRIAL" ? "Elegir plan" : "Cambiar plan"}
          </button>
        )}
      </div>
      {stale && <p className="plan-note">Sin conexión. Se muestra el último plan conocido.</p>}
      {plan.limits && (
        <ul className="plan-rows" aria-label="Uso del plan">
          {ROWS.map((row) => (
            <UsageRow key={row.limit} row={row} allowed={plan.limits![row.limit]} used={row.used ? counters?.[row.used] : undefined} />
          ))}
        </ul>
      )}
      {cancellable && !confirming && (
        <div>
          <button type="button" className="link plan-cancel" onClick={() => setConfirming(true)}>Cancelar suscripción</button>
        </div>
      )}
      {confirming && (
        <fieldset className="plan-confirm" aria-label="Cancelar suscripción">
          <p className="plan-note">
            {subscription?.validUntil ? `Mantienes el acceso hasta el ${day(subscription.validUntil)}. Después tendrás que elegir un plan.` : "Después tendrás que elegir un plan."}
          </p>
          <div className="dialog-actions">
            <button type="button" className="secondary" disabled={busy} onClick={() => setConfirming(false)}>No, mantener</button>
            <button type="button" className="danger" disabled={busy} onClick={() => void cancel()}>Cancelar suscripción</button>
          </div>
        </fieldset>
      )}
      {error && <p className="dialog-error" role="alert">{error}</p>}
      <OfferTable offers={offers} current={plan.offer?.code ?? null} />
    </div>
  );
}

/** The offers sold online side by side, Enterprise apart; nothing until the platform lists them. */
export function OfferTable({ offers, current }: Readonly<{ offers: readonly Offer[]; current: string | null }>) {
  const columns = offers.filter((o) => o.purchasable && o.monthlyPrice !== null);
  if (!columns.length) return null;
  const enterprise = offers.find((o) => !o.purchasable);
  return (
    <section className="tiers" aria-label="Planes">
      <table className="tier-table">
        <thead>
          <tr>
            <th scope="col"><span className="sr-only">Límite</span></th>
            {columns.map((o) => (
              <th key={o.code} scope="col" aria-current={o.code === current ? "true" : undefined}>
                {o.name}
                {o.code === current && <span className="tier-current">Tu plan</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr>
            <th scope="row">Precio</th>
            {columns.map((o) => (
              <td key={o.code}>{clp(o.monthlyPrice!)} {PER.MONTHLY}</td>
            ))}
          </tr>
          {ROWS.map((row) => (
            <tr key={row.limit}>
              <th scope="row">{row.label}</th>
              {columns.map((o) => (
                <td key={o.code}>{limitText(row, o.limits[row.limit])}</td>
              ))}
            </tr>
          ))}
          {FEATURE_LABEL.filter(([f]) => columns.some((o) => o.features[f])).map(([f, label]) => (
            <tr key={f}>
              <th scope="row">{label}</th>
              {columns.map((o) => (
                <td key={o.code}>{o.features[f] ? "Sí" : "No"}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {enterprise && (
        <div className="tier-enterprise">
          <div>
            <div className="tier-enterprise-name">{enterprise.name}</div>
            <div className="plan-source">Límites a la medida de tu organización.</div>
          </div>
          <button type="button" className="secondary" onClick={() => openExternal(ENTERPRISE_URL)}>
            Hablemos
          </button>
        </div>
      )}
    </section>
  );
}
