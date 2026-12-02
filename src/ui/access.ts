import type { AuthState } from "../auth/useAuth";
import { hasAccess, type Plan } from "../platform/plan";

/** Set on the first session; a device that ever had one skips the splash. Not a secret. */
export const HAD_SESSION = "trama:had-session";

export type Gate = "app" | "loading" | "splash" | "signIn" | "verifyEmail" | "choosePlan";

/** What the window shows. A build without sign-in opens the app directly. */
export function gateOf(status: AuthState["status"], configured: boolean, hadSession: boolean, started: boolean, planMissing = false): Gate {
  if (!configured) return "app";
  if (status === "signedIn") return planMissing ? "choosePlan" : "app";
  if (status === "loading") return "loading";
  if (status === "verifyEmail") return "verifyEmail";
  return hadSession || started ? "signIn" : "splash";
}

/** The organisation needs a plan: the platform answered now and gives no access. A plan kept from before, or none read, never blocks. */
export function planMissing(state: { plan: Plan | null; stale: boolean }, now = new Date()): boolean {
  return !!state.plan && !state.stale && !hasAccess(state.plan, now);
}
