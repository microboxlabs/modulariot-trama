// The Trama plan of the active organisation (`GET /api/v1/orgs/{slug}/products/trama/plan`). Nothing enforces it yet.
import { orgPath, type PlatformClient } from "./client";

export const TIERS = ["FREE", "STANDARD", "MAX", "ENTERPRISE"] as const;
export type Tier = (typeof TIERS)[number];

export const TIER_LABEL: Record<Tier, string> = { FREE: "Free", STANDARD: "Standard", MAX: "Max", ENTERPRISE: "Enterprise" };

const LIMITS = ["members", "boards", "nodesPerBoard", "minRefreshSeconds", "sharedBoards", "invitedReaders"] as const;
const FEATURES = ["platformConnection", "teams", "earlyAccess", "saml"] as const;

export type Limit = (typeof LIMITS)[number];
export type Feature = (typeof FEATURES)[number];

export interface Plan {
  product: string;
  tier: Tier;
  /** `DEFAULT`, `PROMO`, `MANUAL` or `PAYMENT`. */
  source: string | null;
  validUntil: string | null;
  /** null: unlimited. */
  limits: Record<Limit, number | null>;
  features: Record<Feature, boolean>;
}

const record = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const text = (v: unknown) => (typeof v === "string" ? v : null);

/** The plan in an answer, or null when the answer is not one. */
export function parsePlan(raw: unknown): Plan | null {
  const r = record(raw);
  const tier = TIERS.find((t) => t === r.tier);
  if (!tier) return null;
  const limits = record(r.limits);
  const features = record(r.features);
  const limit = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
  return {
    product: text(r.product) ?? "trama",
    tier,
    source: text(r.source),
    validUntil: text(r.validUntil),
    limits: Object.fromEntries(LIMITS.map((k) => [k, limit(limits[k])])) as Plan["limits"],
    features: Object.fromEntries(FEATURES.map((k) => [k, features[k] === true])) as Plan["features"],
  };
}

/** The organisation's plan; null (plan unknown) on 404, any other failure or no network. */
export async function readPlan(client: PlatformClient, slug: string): Promise<Plan | null> {
  try {
    const res = await client.send("GET", orgPath(slug, "/products/trama/plan"));
    return res.ok ? parsePlan(await res.json()) : null;
  } catch {
    return null;
  }
}

/** The limit, or null when it is unlimited or the plan is unknown. */
export const limitOf = (plan: Plan | null, key: Limit): number | null => plan?.limits[key] ?? null;

export const hasFeature = (plan: Plan | null, key: Feature): boolean => plan?.features[key] ?? false;

export const tierLabel = (plan: Plan | null): string | null => (plan ? TIER_LABEL[plan.tier] : null);
