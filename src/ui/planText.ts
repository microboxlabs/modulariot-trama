// Spanish text of the plan screens: dates, prices, limits and what each offer includes.
import { BRAND } from "../brand";
import { clp, type Feature, type Limit, type Offer, type Period, type Plan, type Subscription } from "../platform/plan";

/** The web's quote form; Enterprise is not sold online. */
export const ENTERPRISE_URL = `${BRAND.site}/contacto?intent=cotizar`;

export const RECOMMENDED = "PRO";

export function day(iso: string | null, now = new Date()): string | null {
  const d = iso ? new Date(iso) : null;
  if (!d || Number.isNaN(d.getTime())) return null;
  const year = d.getFullYear() === now.getFullYear() ? undefined : "numeric";
  return d.toLocaleDateString("es", { day: "numeric", month: "long", year });
}

export const PER: Record<Period, string> = { MONTHLY: "/mes", ANNUAL: "/año" };

export const priceOf = (offer: Offer, period: Period) => (period === "MONTHLY" ? offer.monthlyPrice : offer.annualPrice);

export interface Row {
  limit: Limit;
  label: string;
  /** The usage counter it is measured against. */
  used?: string;
}

export const ROWS: Row[] = [
  { limit: "sharedBoards", label: "Pizarras compartidas", used: "sharedBoards" },
  { limit: "invitedReaders", label: "Lectores invitados" },
  { limit: "members", label: "Miembros" },
  { limit: "minRefreshSeconds", label: "Actualización más frecuente" },
];

const UNLIMITED = "Sin límite";

/** The value shown for a limit: "2 de 3", "hasta 5", "cada 60 s" or "Sin límite". */
export function limitText(row: Row, allowed: number | null, used?: number): string {
  if (allowed === null) return UNLIMITED;
  if (row.limit === "minRefreshSeconds") return `cada ${allowed} s`;
  if (used === undefined || !row.used) return `hasta ${allowed}`;
  return `${used} de ${allowed}`;
}

export const FEATURE_LABEL: [Feature, string][] = [
  ["platformConnection", "Conexión a ModularIoT"],
  ["teams", "Equipos"],
  ["emailSupport", "Soporte por correo"],
  ["prioritySupport", "Soporte prioritario"],
  ["earlyAccess", "Acceso anticipado"],
  ["saml", "Inicio de sesión SAML"],
  ["invoice", "Factura"],
];

const DAY_MS = 86_400_000;

/** Whole days left of a trial, rounded up; null when the plan is not a trial or has no end. */
function trialDaysLeft(plan: Plan | null, now: Date): number | null {
  if (plan?.status !== "TRIAL") return null;
  const end = Date.parse(plan.trialEndsAt ?? plan.validUntil ?? "");
  return Number.isNaN(end) ? null : Math.max(0, Math.ceil((end - now.getTime()) / DAY_MS));
}

const left = (days: number) => {
  if (days === 0) return "termina hoy";
  return days === 1 ? "queda 1 día" : `quedan ${days} días`;
};

/** "Prueba · 12 días" while the plan is a trial; null otherwise. Short: it sits next to the organisation's name. */
export function trialText(plan: Plan | null, now = new Date()): string | null {
  if (plan?.status !== "TRIAL") return null;
  const days = trialDaysLeft(plan, now);
  if (days === null) return "Prueba";
  if (days === 0) return "Prueba · último día";
  return `Prueba · ${days} ${days === 1 ? "día" : "días"}`;
}

/** The line under the plan's name on Tu plan. */
export function statusText(plan: Plan, now = new Date()): string | null {
  const until = day(plan.validUntil, now);
  switch (plan.status) {
    case "NONE":
      return "Tu organización no tiene un plan.";
    case "TRIAL": {
      const end = day(plan.trialEndsAt ?? plan.validUntil, now);
      const days = trialDaysLeft(plan, now);
      if (!end || days === null) return "Prueba";
      return `Prueba hasta el ${end}, ${left(days)}`;
    }
    case "PAST_DUE":
      return until ? `Pago pendiente. Mantienes el acceso hasta el ${until}.` : "Pago pendiente.";
    case "CANCELED":
      return until ? `Cancelado. Mantienes el acceso hasta el ${until}.` : "Cancelado.";
    default:
      break;
  }
  if (plan.source === "PROMO") return until ? `Promoción hasta el ${until}` : "Promoción";
  if (plan.source === "MANUAL") return until ? `Asignado por ModularIoT hasta el ${until}` : "Asignado por ModularIoT";
  return until ? `Se renueva el ${until}` : null;
}

/** "Precio de lanzamiento $450 /mes hasta el 1 de marzo". */
export function introText(plan: Plan, now = new Date()): string | null {
  if (plan.introPrice === null) return null;
  const until = day(plan.introUntil, now);
  const text = `Precio de lanzamiento ${clp(plan.introPrice)} /mes`;
  return until ? `${text} hasta el ${until}` : text;
}

/** "2 meses gratis" when every annual price is a whole number of monthly ones less than 12; otherwise "Ahorra hasta 17 %". */
export function annualSaving(offers: readonly Offer[]): string | null {
  const priced = offers.filter((o) => o.monthlyPrice && o.annualPrice !== null);
  if (!priced.length) return null;
  const free = priced.map((o) => 12 - o.annualPrice! / o.monthlyPrice!);
  const whole = Math.round(free[0]);
  if (whole >= 1 && free.every((m) => Math.abs(m - whole) < 0.05)) return whole === 1 ? "1 mes gratis" : `${whole} meses gratis`;
  const share = Math.max(...priced.map((o) => 1 - o.annualPrice! / (12 * o.monthlyPrice!)));
  return share >= 0.01 ? `Ahorra hasta ${Math.floor(share * 100)} %` : null;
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
