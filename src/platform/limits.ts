// The plan's refresh floor and the last plan known on this computer, so the app opens offline.
import { MAX_REFRESH_S, MIN_REFRESH_S } from "../board/document";
import type { KeyValue } from "../sharing/organizations";
import { parsePlan, type Plan } from "./plan";

/** The shortest refresh interval new queries may use. */
export const refreshFloor = (plan: Plan | null) => Math.min(MAX_REFRESH_S, Math.max(MIN_REFRESH_S, plan?.limits?.minRefreshSeconds ?? 0));

const KEY = "trama:plan:";

export function rememberPlan(store: KeyValue, organization: string, plan: Plan) {
  store.set(KEY + organization, JSON.stringify(plan));
}

export function lastPlan(store: KeyValue, organization: string): Plan | null {
  try {
    return parsePlan(JSON.parse(store.get(KEY + organization) ?? "null"));
  } catch {
    return null;
  }
}

/** The plan read now, or the last one known for the organisation; `stale` when it is the last known. */
export function planInForce(store: KeyValue, organization: string, read: Plan | null): { plan: Plan | null; stale: boolean } {
  if (read) {
    rememberPlan(store, organization, read);
    return { plan: read, stale: false };
  }
  return { plan: lastPlan(store, organization), stale: true };
}
