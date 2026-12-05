import type { AuthState } from "../auth/useAuth";
import { hasAccess, type Plan } from "../platform/plan";

/** Set on the first session; a device that ever had one skips the splash. Not a secret. */
export const HAD_SESSION = "trama:had-session";

/** Where a signed-in person lands: the app, or the screen that comes before it. */
export type Destination = "app" | "choosePlan" | "askOwner" | "createOrganization";

/** Why the trial is not offered at entry: the organisation used it, or the platform does not offer it. */
export type TrialEnd = "ended" | "unavailable";

export interface Entry {
  organization: string | null;
  destination: Destination;
  trial?: TrialEnd;
}

export type Gate = "loading" | "splash" | "signIn" | "verifyEmail" | "preparing" | Destination;

/** What the window shows. A build without sign-in opens the app directly. `entry`: the decision after sign-in, while it is made, or none. */
export function gateOf(status: AuthState["status"], configured: boolean, hadSession: boolean, started: boolean, planMissing = false, entry: Entry | "preparing" | null = null): Gate {
  if (!configured) return "app";
  if (status === "signedIn") {
    if (entry === "preparing") return "preparing";
    if (entry && entry.destination !== "app") return entry.destination;
    return planMissing ? "choosePlan" : "app";
  }
  if (status === "loading") return "loading";
  if (status === "verifyEmail") return "verifyEmail";
  return hadSession || started ? "signIn" : "splash";
}

/** The organisation needs a plan: the platform answered now and gives no access. A plan kept from before, or none read, never blocks. */
export function planMissing(state: { plan: Plan | null; stale: boolean }, now = new Date()): boolean {
  return !!state.plan && !state.stale && !hasAccess(state.plan, now);
}

/** A plan that could not be read (null) opens the app, like `planMissing`. */
export function destinationOf(plan: Plan | null, owner: boolean, now = new Date()): Destination {
  if (!plan || hasAccess(plan, now)) return "app";
  return owner ? "choosePlan" : "askOwner";
}

export interface EntryFacts {
  organizations: readonly { slug: string }[];
  owned: readonly string[];
  /** The organisation last used on this computer by this account. */
  lastUsed: string | null;
  /** The organisation the sign-in named: the one active in the web app. */
  hint: string | null;
  /** Plans read now, by slug; absent or null when unknown. */
  plans: ReadonlyMap<string, Plan | null>;
}

/** The organisation to open after sign-in and what to show for it. */
export function entryOf(facts: EntryFacts, now = new Date()): Entry {
  const slugs = facts.organizations.map((o) => o.slug);
  if (!slugs.length) return { organization: null, destination: "createOrganization" };
  const owns = (slug: string) => facts.owned.includes(slug);
  const plan = (slug: string) => facts.plans.get(slug) ?? null;
  const active = (slug: string) => {
    const p = plan(slug);
    return !!p && hasAccess(p, now);
  };
  const welcome = (slug: string | null): slug is string => !!slug && slugs.includes(slug) && (!plan(slug) || active(slug) || owns(slug));
  const ownedFirst = [...slugs.filter(owns), ...slugs.filter((s) => !owns(s))];
  const organization = [facts.lastUsed, facts.hint].find(welcome)
    ?? ownedFirst.find(active)
    ?? slugs.find(owns)
    ?? (facts.hint && slugs.includes(facts.hint) ? facts.hint : slugs[0]);
  return { organization, destination: destinationOf(plan(organization), owns(organization), now) };
}
