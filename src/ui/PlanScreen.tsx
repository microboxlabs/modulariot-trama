import { useEffect, useState } from "react";
import { TIER_LABEL, type Limit, type Plan, type Tier } from "../platform/plan";
import { openExternal } from "./external";

/** The "Mejorar plan" address; the button is left out when the build has none. */
export const planUrl = (env: { MIOT_PLAN_URL?: string } = import.meta.env): string | null => {
  const url = env.MIOT_PLAN_URL?.trim();
  return url && /^https?:\/\//i.test(url) ? url : null;
};

interface Row {
  limit: Limit;
  label: string;
  /** The usage counter it is measured against. */
  used?: string;
}

const ROWS: Row[] = [
  { limit: "boards", label: "Pizarras", used: "boards" },
  { limit: "nodesPerBoard", label: "Nodos de datos por pizarra", used: "maxConnectionNodesPerBoard" },
  { limit: "sharedBoards", label: "Pizarras compartidas", used: "sharedBoards" },
  { limit: "invitedReaders", label: "Lectores invitados" },
  { limit: "members", label: "Miembros" },
  { limit: "minRefreshSeconds", label: "Actualización más frecuente" },
];

const UNLIMITED = "Sin límite";

const day = (iso: string, now = new Date()) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const year = d.getFullYear() === now.getFullYear() ? undefined : "numeric";
  return d.toLocaleDateString("es", { day: "numeric", month: "long", year });
};

/** Where the plan comes from, when it says something: "Promoción hasta el 31 de marzo". */
export function sourceText(plan: Plan, now = new Date()): string | null {
  const until = plan.validUntil ? day(plan.validUntil, now) : null;
  const suffix = until ? ` hasta el ${until}` : "";
  if (plan.source === "PROMO") return `Promoción${suffix}`;
  if (plan.source === "MANUAL") return `Asignado por ModularIoT${suffix}`;
  if (plan.source === "PAYMENT") return `Suscripción${suffix}`;
  return until ? `Vigente hasta el ${until}` : null;
}

/** The value shown for a limit: "2 de 3", "hasta 5", "cada 60 s" or "Sin límite". */
export function limitText(row: Row, allowed: number | null, used: number | undefined): string {
  if (allowed === null) return UNLIMITED;
  if (row.limit === "minRefreshSeconds") return `cada ${allowed} s`;
  if (row.limit === "nodesPerBoard" || used === undefined || !row.used) return `hasta ${allowed}`;
  return `${used} de ${allowed}`;
}

function UsageRow({ row, allowed, used }: Readonly<{ row: Row; allowed: number | null; used: number | undefined }>) {
  const measured = allowed !== null && allowed > 0 && row.used !== undefined && used !== undefined;
  const share = measured ? Math.min(1, used / allowed) : 0;
  const hint = row.limit === "nodesPerBoard" && used !== undefined && used > 0 ? `La pizarra con más tiene ${used}.` : null;
  return (
    <li className="plan-row">
      <span className="plan-row-label">{row.label}</span>
      <span className="plan-row-value">{limitText(row, allowed, used)}</span>
      {measured && (
        <span className="plan-bar" aria-hidden="true">
          <span style={{ width: `${Math.round(share * 100)}%` }} />
        </span>
      )}
      {hint && <span className="plan-row-hint">{hint}</span>}
    </li>
  );
}

export interface PlanScreenProps {
  plan: Plan | null;
  /** The plan shown is the last known, not one read now. */
  stale: boolean;
  organization: string | null;
  usage: () => Promise<Record<string, number>>;
  upgradeUrl: string | null;
  /** Every tier with its limits, when the platform lists them. */
  tiers?: readonly Plan[];
}

export function PlanScreen({ plan, stale, organization, usage, upgradeUrl, tiers = [] }: Readonly<PlanScreenProps>) {
  const [counters, setCounters] = useState<Record<string, number> | null>(null);
  useEffect(() => {
    let current = true;
    usage().then((c) => current && setCounters(c), () => {});
    return () => {
      current = false;
    };
  }, [usage]);

  if (!organization) return <p className="plan-note">Elige una organización para ver su plan.</p>;
  if (!plan) return <p className="plan-note">No se pudo leer tu plan. Revisa tu conexión e inténtalo más tarde.</p>;
  const source = sourceText(plan);
  return (
    <div className="plan">
      <div className="plan-head">
        <div>
          <div className="plan-tier">{TIER_LABEL[plan.tier]}</div>
          {source && <div className="plan-source">{source}</div>}
        </div>
        {upgradeUrl && plan.tier !== "ENTERPRISE" && (
          <button type="button" className="secondary plan-upgrade" onClick={() => openExternal(upgradeUrl)}>
            Mejorar plan
          </button>
        )}
      </div>
      {stale && <p className="plan-note">Sin conexión. Se muestra el último plan conocido.</p>}
      <ul className="plan-rows" aria-label="Uso del plan">
        {ROWS.map((row) => (
          <UsageRow key={row.limit} row={row} allowed={plan.limits[row.limit]} used={row.used ? counters?.[row.used] : undefined} />
        ))}
      </ul>
      <TierTable tiers={tiers} current={plan.tier} upgradeUrl={upgradeUrl} />
    </div>
  );
}

const COLUMNS: Tier[] = ["FREE", "STANDARD", "MAX"];

/** Free, Standard and Max side by side, Enterprise apart; nothing until the platform lists every tier. */
export function TierTable({ tiers, current, upgradeUrl }: Readonly<{ tiers: readonly Plan[]; current: Tier; upgradeUrl: string | null }>) {
  const columns = COLUMNS.map((t) => tiers.find((p) => p.tier === t)).filter((p): p is Plan => !!p);
  if (columns.length < COLUMNS.length) return null;
  return (
    <section className="tiers" aria-label="Niveles">
      <table className="tier-table">
        <thead>
          <tr>
            <th scope="col"><span className="sr-only">Límite</span></th>
            {columns.map((p) => (
              <th key={p.tier} scope="col" aria-current={p.tier === current ? "true" : undefined}>
                {TIER_LABEL[p.tier]}
                {p.tier === current && <span className="tier-current">Tu plan</span>}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ROWS.map((row) => (
            <tr key={row.limit}>
              <th scope="row">{row.label}</th>
              {columns.map((p) => (
                <td key={p.tier}>{limitText({ ...row, used: undefined }, p.limits[row.limit], undefined)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="tier-enterprise">
        <div>
          <div className="tier-enterprise-name">{TIER_LABEL.ENTERPRISE}</div>
          <div className="plan-source">Límites a la medida de tu organización.</div>
        </div>
        {upgradeUrl && (
          <button type="button" className="secondary" onClick={() => openExternal(upgradeUrl)}>
            Hablemos
          </button>
        )}
      </div>
    </section>
  );
}
