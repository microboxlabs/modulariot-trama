import { useEffect, useState } from "react";
import type { Plan, PlanApi, Subscription } from "../platform/plan";
import { configuredServer } from "../sharing/api";
import { openAccount } from "./ChoosePlan";
import { openExternal } from "./external";
import { introText, limitText, nextCharge, ROWS, statusText, type Row } from "./planText";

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

export interface PlanScreenProps {
  plan: Plan | null;
  /** The plan shown is the last known, not one read now. */
  stale: boolean;
  organization: string | null;
  usage: () => Promise<Record<string, number>>;
  /** Null without a platform. */
  api: PlanApi | null;
  open?: (url: string) => void;
  /** The product site that serves the account page. */
  site?: string | null;
}

export function PlanScreen({ plan, stale, organization, usage, api, open = openExternal, site = configuredServer() }: Readonly<PlanScreenProps>) {
  const [counters, setCounters] = useState<Record<string, number> | null>(null);
  const [owner, setOwner] = useState(false);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    usage().then((c) => current && setCounters(c), () => {});
    return () => {
      current = false;
    };
  }, [usage]);

  const offerCode = plan?.offer?.code;
  useEffect(() => {
    setOwner(false);
    setSubscription(null);
    setError(null);
    if (!api) return;
    let current = true;
    void api.owner().then(async (o) => {
      if (!current || !o) return;
      setOwner(true);
      const s = await api.subscription().catch(() => null);
      if (current) setSubscription(s);
    });
    return () => {
      current = false;
    };
  }, [api, offerCode]);

  if (!organization) return <p className="plan-note">Elige una organización para ver su plan.</p>;
  if (!plan) return <p className="plan-note">No se pudo leer tu plan. Revisa tu conexión e inténtalo más tarde.</p>;

  const status = statusText(plan);
  const intro = introText(plan, subscription?.listAmount != null ? { amount: subscription.listAmount, period: subscription.period } : null);
  const charge = subscription && nextCharge(subscription);
  return (
    <div className="plan">
      <div className="plan-head">
        <div>
          <div className="plan-tier">{plan.offer?.name ?? "Sin plan"}</div>
          {status && <div className="plan-source">{status}</div>}
          {intro && <div className="plan-source">{intro}</div>}
          {charge && <div className="plan-source">{charge}</div>}
        </div>
        {owner && organization && (
          <button type="button" className="secondary plan-upgrade" onClick={() => setError(openAccount(site, organization, open))}>
            {plan.status === "NONE" || plan.status === "TRIAL" ? "Elegir plan" : "Administrar plan"}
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
      {error && <p className="dialog-error" role="alert">{error}</p>}
    </div>
  );
}
