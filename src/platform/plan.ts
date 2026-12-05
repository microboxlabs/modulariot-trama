// The Trama plan in force for the active organisation (`GET /api/v1/orgs/{slug}/products/trama/plan`) and the offers on sale.
import { codeOf } from "./organization";
import { orgPath, type PlatformClient } from "./client";

export const PRODUCT = "trama";

export const STATUSES = ["NONE", "TRIAL", "ACTIVE", "PAST_DUE", "CANCELED"] as const;
export type PlanStatus = (typeof STATUSES)[number];

export const LIMITS = ["members", "sharedBoards", "invitedReaders", "minRefreshSeconds"] as const;
export const FEATURES = ["platformConnection", "teams", "earlyAccess", "saml", "emailSupport", "prioritySupport", "invoice"] as const;

export type Limit = (typeof LIMITS)[number];
export type Feature = (typeof FEATURES)[number];
/** null: unlimited. */
export type Limits = Record<Limit, number | null>;
export type Features = Record<Feature, boolean>;

export interface Plan {
  product: string;
  status: PlanStatus;
  /** null with `NONE`, like `limits` and `features`. */
  offer: { code: string; name: string } | null;
  limits: Limits | null;
  features: Features | null;
  validUntil: string | null;
  trialEndsAt: string | null;
  introUntil: string | null;
  introPrice: number | null;
  /** `MANUAL`, `PROMO`, `SUBSCRIPTION` or `TRIAL`. */
  source: string | null;
}

export interface Offer {
  code: string;
  name: string;
  description: string | null;
  monthlyPrice: number | null;
  annualPrice: number | null;
  limits: Limits;
  features: Features;
  sortOrder: number;
  purchasable: boolean;
}

const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown) => (typeof v === "string" && v ? v : null);
const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

const limitsOf = (raw: unknown): Limits => {
  const r = record(raw);
  return Object.fromEntries(LIMITS.map((k) => [k, count(r[k])])) as Limits;
};

const featuresOf = (raw: unknown): Features => {
  const r = record(raw);
  return Object.fromEntries(FEATURES.map((k) => [k, r[k] === true])) as Features;
};

/** The plan in an answer, or null when the answer is not one. */
export function parsePlan(raw: unknown): Plan | null {
  const r = record(raw);
  const status = STATUSES.find((s) => s === r.status);
  if (!status) return null;
  const offer = record(r.offer);
  const code = text(offer.code);
  const none = status === "NONE";
  return {
    product: text(r.product) ?? PRODUCT,
    status,
    offer: !none && code ? { code, name: text(offer.name) ?? code } : null,
    limits: none || r.limits == null ? null : limitsOf(r.limits),
    features: none || r.features == null ? null : featuresOf(r.features),
    validUntil: text(r.validUntil),
    trialEndsAt: text(r.trialEndsAt),
    introUntil: text(r.introUntil),
    introPrice: count(r.introPrice),
    source: text(r.source),
  };
}

export function parseOffers(raw: unknown): Offer[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map(record)
    .filter((o) => text(o.code))
    .map((o) => ({
      code: o.code as string,
      name: text(o.name) ?? (o.code as string),
      description: text(typeof o.description === "string" ? o.description.trim() : null),
      monthlyPrice: count(o.monthlyPrice),
      annualPrice: count(o.annualPrice),
      limits: limitsOf(o.limits),
      features: featuresOf(o.features),
      sortOrder: typeof o.sortOrder === "number" ? o.sortOrder : 0,
      purchasable: o.purchasable === true,
    }))
    .sort((a, b) => a.sortOrder - b.sortOrder);
}

/** A valid date after `now`. */
const ahead = (iso: string | null, now: Date) => (iso ? Date.parse(iso) > now.getTime() : false);

/** Whether the plan lets the organisation use Trama now. PAST_DUE and CANCELED keep access until `validUntil`. */
export function hasAccess(plan: Plan, now = new Date()): boolean {
  if (plan.status === "NONE") return false;
  if (plan.status === "PAST_DUE" || plan.status === "CANCELED") return ahead(plan.validUntil, now);
  return true;
}

/** The organisation's plan; null (plan unknown) on 404, any other failure or no network. */
export async function readPlan(client: PlatformClient, slug: string): Promise<Plan | null> {
  try {
    const res = await client.send("GET", orgPath(slug, `/products/${PRODUCT}/plan`));
    return res.ok ? parsePlan(await res.json()) : null;
  } catch {
    return null;
  }
}

/** A refused billing call: the platform's `code` and the Spanish text to show. */
export class BillingError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
    message: string,
  ) {
    super(message);
  }
}

const BY_CODE: Record<string, string> = {
  billing_unavailable: "Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde.",
  card_checkout_unavailable: "Por ahora no se pueden contratar planes desde Trama. Inténtalo más tarde.",
  subscription_exists: "Tu organización ya tiene una suscripción. Cancélala antes de contratar otro plan.",
  offer_not_purchasable: "Ese plan no se vende en línea.",
  billing_provider_rejected: "El medio de pago rechazó la operación.",
  billing_provider_error: "El medio de pago no respondió. Inténtalo en un momento.",
  trial_disabled: "La prueba no está disponible.",
  trial_used: "Tu organización ya usó su prueba.",
  trial_not_eligible: "Tu organización ya tuvo una suscripción, así que no puede usar la prueba.",
  amount_below_minimum: "Ese precio queda bajo el mínimo que acepta el medio de pago. Prueba sin el código.",
  promo_code_invalid: "Ese código no es válido o ya venció.",
  promo_code_not_found: "Ese código no es válido o ya venció.",
  too_many_attempts: "Hiciste muchos intentos. Espera un rato y vuelve a intentarlo.",
  not_top_level: "El plan se contrata desde la organización principal.",
  subscription_not_found: "Tu organización no tiene una suscripción.",
  change_not_upgrade: "Ese plan cuesta menos que el tuyo: el cambio se hace en tu próximo cobro.",
  change_requires_payment: "Ese plan cuesta más que el tuyo: el cambio se paga ahora.",
  period_change_unsupported: "Un plan anual no puede pasar a pago mensual.",
  subscription_not_active: "Tu suscripción no está activa, así que no puedes cambiar de plan.",
  session_outdated: "Tu suscripción cambió mientras pagabas. Elige el plan otra vez en tu cuenta.",
};

export const OWNER_ONLY = "Solo el dueño de la organización puede contratar o cambiar el plan. Pídeselo a quien la administra.";
const FAILED = "No se pudo completar. Revisa tu conexión e inténtalo de nuevo.";

export function billingMessage(status: number, code: string | null): string {
  if (code && BY_CODE[code]) return BY_CODE[code];
  if (status === 403) return OWNER_ONLY;
  return FAILED;
}

async function call(client: PlatformClient, method: "GET" | "POST", path: string, body?: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await client.send(method, path, body);
  } catch {
    throw new BillingError(0, null, FAILED);
  }
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const code = codeOf(json);
    const reason = code === "billing_provider_rejected" && json && typeof json === "object" ? (json as { error?: unknown }).error : null;
    const message = billingMessage(res.status, code);
    throw new BillingError(res.status, code, typeof reason === "string" && reason ? `${message} (${reason})` : message);
  }
  return json;
}

export type Period = "MONTHLY" | "ANNUAL";

export interface Promo {
  code: string;
  offers: string[];
  introPrice: number;
  introMonths: number;
}

export interface ScheduledChange {
  offer: { code: string; name: string };
  amount: number;
  effectiveAt: string;
}

export interface Subscription {
  status: string;
  offer: { code: string; name: string } | null;
  period: Period;
  amount: number | null;
  listAmount: number | null;
  validUntil: string | null;
  introPrice: number | null;
  introUntil: string | null;
  /** A lower plan that starts at the next charge. */
  scheduledChange: ScheduledChange | null;
}

const parseScheduledChange = (raw: unknown): ScheduledChange | null => {
  const r = record(raw);
  const offer = record(r.offer);
  const code = text(offer.code);
  const amount = count(r.amount);
  const effectiveAt = text(r.effectiveAt);
  if (!code || amount === null || !effectiveAt || Number.isNaN(Date.parse(effectiveAt))) return null;
  return { offer: { code, name: text(offer.name) ?? code }, amount, effectiveAt };
};

const parseSubscription = (raw: unknown): Subscription | null => {
  const r = record(raw);
  const status = text(r.status);
  if (!status) return null;
  const offer = record(r.offer);
  const code = text(offer.code);
  return {
    status,
    offer: code ? { code, name: text(offer.name) ?? code } : null,
    period: r.period === "ANNUAL" ? "ANNUAL" : "MONTHLY",
    amount: count(r.amount),
    listAmount: count(r.listAmount),
    validUntil: text(r.validUntil),
    introPrice: count(r.introPrice),
    introUntil: text(r.introUntil),
    scheduledChange: parseScheduledChange(r.scheduledChange),
  };
};

export interface CheckoutSession {
  id: string;
  expiresAt: string | null;
}

/** Session ids go into the payment page's URL: plain tokens only. */
export const SESSION_ID = /^[A-Za-z0-9_-]{8,128}$/;

/** The platform calls of the plan screens, for one organisation. Every failure is a BillingError. */
export interface PlanApi {
  offers(): Promise<Offer[]>;
  plan(): Promise<Plan | null>;
  /** True when the caller is an owner; null when unknown. */
  owner(): Promise<boolean | null>;
  /** Slugs of every organisation the caller owns; null when unknown. */
  owned(): Promise<string[] | null>;
  /** A checkout session for the card payment page, valid 15 minutes. With an active subscription it pays an upgrade. */
  checkoutSession(offer: string, period: Period, promoCode?: string): Promise<CheckoutSession>;
  trial(): Promise<Plan>;
  checkPromo(code: string): Promise<Promo>;
  subscription(): Promise<Subscription | null>;
  cancel(): Promise<Subscription | null>;
  /** Schedules a lower plan for the next charge. */
  change(offer: string): Promise<Subscription | null>;
  /** Drops the scheduled change. */
  keepPlan(): Promise<Subscription | null>;
}

/** Role per organisation slug from `GET /api/v1/me/scopes`, upper case; null when unreadable. */
async function rolesOf(client: PlatformClient): Promise<Map<string, string> | null> {
  try {
    const res = await client.send("GET", "/api/v1/me/scopes");
    if (!res.ok) return null;
    const list: unknown = await res.json();
    if (!Array.isArray(list)) return null;
    const roles = new Map<string, string>();
    for (const item of list.map(record)) {
      if (typeof item.slug === "string" && typeof item.role === "string") roles.set(item.slug, item.role.toUpperCase());
    }
    return roles;
  } catch {
    return null;
  }
}

export function planApi(client: PlatformClient, slug: string): PlanApi {
  const product = (rest: string) => orgPath(slug, `/products/${PRODUCT}${rest}`);
  return {
    offers: async () => parseOffers(await call(client, "GET", `/api/v1/products/${PRODUCT}/offers`)),
    plan: () => readPlan(client, slug),
    async owner() {
      const roles = await rolesOf(client);
      const role = roles?.get(slug);
      return role === undefined ? null : role === "OWNER";
    },
    async owned() {
      const roles = await rolesOf(client);
      return roles && [...roles].filter(([, role]) => role === "OWNER").map(([s]) => s);
    },
    async checkoutSession(offer, period, promoCode) {
      const r = record(await call(client, "POST", product("/checkout-sessions"), { offer, period, ...(promoCode ? { promoCode } : {}) }));
      const id = text(r.id);
      if (!id || !SESSION_ID.test(id)) throw new BillingError(0, null, FAILED);
      return { id, expiresAt: text(r.expiresAt) };
    },
    async trial() {
      const plan = parsePlan(await call(client, "POST", product("/trial")));
      if (!plan) throw new BillingError(0, null, FAILED);
      return plan;
    },
    async checkPromo(code) {
      const r = record(await call(client, "POST", product("/promo-codes/check"), { code }));
      return {
        code: text(r.code) ?? code,
        offers: Array.isArray(r.offers) ? r.offers.filter((o): o is string => typeof o === "string") : [],
        introPrice: count(r.introPrice) ?? 0,
        introMonths: count(r.introMonths) ?? 0,
      };
    },
    async subscription() {
      try {
        return parseSubscription(await call(client, "GET", product("/subscription")));
      } catch (e) {
        if (e instanceof BillingError && (e.status === 404 || e.status === 403)) return null;
        throw e;
      }
    },
    cancel: async () => parseSubscription(await call(client, "POST", product("/subscription/cancel"))),
    change: async (offer) => parseSubscription(await call(client, "POST", product("/subscription/change"), { offer })),
    keepPlan: async () => parseSubscription(await call(client, "POST", product("/subscription/change/cancel"))),
  };
}

/** Whole pesos as `$19.990`. */
export function clp(amount: number): string {
  const digits = String(Math.round(Math.abs(amount)));
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) groups.unshift(digits.slice(Math.max(0, end - 3), end));
  return `${amount < 0 ? "-" : ""}$${groups.join(".")}`;
}

/** The limit, or null when it is unlimited or the plan is unknown. */
export const limitOf = (plan: Plan | null, key: Limit): number | null => plan?.limits?.[key] ?? null;

export const hasFeature = (plan: Plan | null, key: Feature): boolean => plan?.features?.[key] ?? false;

export const planName = (plan: Plan | null): string | null => plan?.offer?.name ?? null;
