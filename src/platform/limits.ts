// What the plan lets this computer create: boards, data nodes per board and the refresh floor. Existing content is never touched.
import { isQueryNode, MAX_REFRESH_S, MIN_REFRESH_S, type BoardDoc } from "../board/document";
import type { KeyValue } from "../sharing/organizations";
import { parsePlan, TIER_LABEL, type Limit, type Plan } from "./plan";

export interface Refusal {
  limit: Limit;
  allowed: number;
  tier: Plan["tier"];
  /** For the person, in Spanish. */
  message: string;
}

const NOUN: Partial<Record<Limit, [string, string]>> = {
  boards: ["pizarra", "pizarras"],
  nodesPerBoard: ["nodo de datos por pizarra", "nodos de datos por pizarra"],
};

function refusal(plan: Plan, limit: Limit, allowed: number): Refusal {
  const [one, many] = NOUN[limit] ?? [limit, limit];
  const message = `Tu plan ${TIER_LABEL[plan.tier]} permite ${allowed} ${allowed === 1 ? one : many}. Mejora tu plan para crear más.`;
  return { limit, allowed, tier: plan.tier, message };
}

/** Null when `adding` more fit, or when nothing grows; a plan already exceeded keeps what it has. */
function check(plan: Plan | null, limit: Limit, current: number, adding: number): Refusal | null {
  const allowed = plan?.limits[limit] ?? null;
  if (!plan || allowed === null || adding <= 0 || current + adding <= allowed) return null;
  return refusal(plan, limit, allowed);
}

export const boardsRefusal = (plan: Plan | null, activeBoards: number, adding = 1) => check(plan, "boards", activeBoards, adding);

export const dataNodeCount = (doc: BoardDoc) => Object.values(doc.nodes).filter(isQueryNode).length;

export const dataNodesRefusal = (plan: Plan | null, doc: BoardDoc, adding: number) => check(plan, "nodesPerBoard", dataNodeCount(doc), adding);

/** Refuses an edit that leaves the board with more data nodes than before and than the plan allows. */
export function editRefusal(plan: Plan | null, before: BoardDoc, after: BoardDoc): Refusal | null {
  const was = dataNodeCount(before);
  return check(plan, "nodesPerBoard", was, dataNodeCount(after) - was);
}

/** The shortest refresh interval new queries may use. */
export const refreshFloor = (plan: Plan | null) => Math.min(MAX_REFRESH_S, Math.max(MIN_REFRESH_S, plan?.limits.minRefreshSeconds ?? 0));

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
  const kept = lastPlan(store, organization);
  return { plan: kept, stale: true };
}
