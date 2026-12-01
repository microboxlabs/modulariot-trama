// Daily usage counts for the organisation's plan (`POST /api/v1/orgs/{slug}/products/trama/usage`).
// Only integers computed from the local boards leave the computer: no titles, queries, connections or rows.
import { isLive, isQueryNode, type BoardDoc } from "../board/document";
import type { KeyValue } from "../sharing/organizations";
import { orgPath, type PlatformClient } from "./client";

export type Platform = "macos" | "windows" | "linux";

export interface UsagePayload {
  installation: string;
  appVersion: string;
  platform: Platform;
  at: string;
  counters: Record<string, number>;
}

export interface UsageExtras {
  sharedBoards: number;
  sessionsWithAgent: number;
}

const ENABLED = "trama:usage-stats";
const INSTALLATION = "trama:installation";
const LAST = "trama:usage-sent:";
export const DAY_MS = 24 * 60 * 60_000;

export const usageEnabled = (store: KeyValue) => store.get(ENABLED) !== "off";

export const setUsageEnabled = (store: KeyValue, on: boolean) => store.set(ENABLED, on ? "on" : "off");

/** A random id made once per installation. */
export function installationId(store: KeyValue, make: () => string = () => crypto.randomUUID()): string {
  const kept = store.get(INSTALLATION);
  if (kept) return kept;
  const id = make();
  store.set(INSTALLATION, id);
  return id;
}

export function platformOf(userAgent: string): Platform {
  if (/Mac/i.test(userAgent)) return "macos";
  if (/Win/i.test(userAgent)) return "windows";
  return "linux";
}

const count = (n: number) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** The counters of the non-archived boards. `viewKinds` are the kinds the app knows; other kinds are not counted by name. */
export function usageCounters(boards: readonly BoardDoc[], extras: UsageExtras, viewKinds: readonly string[]): Record<string, number> {
  const views = new Map(viewKinds.map((k) => [k, 0]));
  let active = 0;
  let withQueries = 0;
  let maxQueryNodes = 0;
  let queryNodes = 0;
  let viewNodes = 0;
  let noteNodes = 0;
  let minRefresh = Infinity;
  for (const board of boards) {
    if (board.archivedAt) continue;
    active++;
    let onBoard = 0;
    for (const node of Object.values(board.nodes ?? {})) {
      if (isQueryNode(node)) {
        onBoard++;
        const every = board.queries?.[node.queryId]?.refresh?.everySeconds;
        if (typeof every === "number" && every > 0) minRefresh = Math.min(minRefresh, every);
      } else if (isLive(node)) {
        viewNodes++;
        const kind = node.view.kind;
        if (views.has(kind)) views.set(kind, views.get(kind)! + 1);
      } else if (node.kind === "note") noteNodes++;
    }
    queryNodes += onBoard;
    maxQueryNodes = Math.max(maxQueryNodes, onBoard);
    if (onBoard > 0) withQueries++;
  }
  return {
    boards: active,
    boardsWithQueries: withQueries,
    maxConnectionNodesPerBoard: maxQueryNodes,
    connectionNodes: queryNodes,
    viewNodes,
    noteNodes,
    sharedBoards: count(extras.sharedBoards),
    minRefreshSeconds: Number.isFinite(minRefresh) ? count(minRefresh) : 0,
    sessionsWithAgent: count(extras.sessionsWithAgent),
    ...Object.fromEntries([...views].map(([k, n]) => [`views.${k}`, n])),
  };
}

export interface ReportInput {
  store: KeyValue;
  client: PlatformClient;
  organization: string;
  /** The signed-in person on this installation. */
  user: string;
  appVersion: string;
  platform: Platform;
  /** Reads the local boards and extras; runs only when a report is due. */
  collect: (since: number | null) => Promise<{ boards: readonly BoardDoc[]; extras: UsageExtras; viewKinds: readonly string[] }>;
  now?: number;
}

let sentThisStart = false;

/** Test only. */
export const resetStart = () => {
  sentThisStart = false;
};

const lastKey = (installation: string, user: string) => `${LAST}${installation}:${user}`;

/** Sends the counters at most once per app start and once a day per installation and person. Never throws. */
export async function reportUsage(input: ReportInput): Promise<boolean> {
  const now = input.now ?? Date.now();
  if (sentThisStart || !usageEnabled(input.store)) return false;
  const installation = installationId(input.store);
  const key = lastKey(installation, input.user);
  const last = Number(input.store.get(key) ?? "");
  const since = Number.isFinite(last) && last > 0 ? last : null;
  if (since !== null && now - since < DAY_MS) return false;
  sentThisStart = true;
  try {
    const { boards, extras, viewKinds } = await input.collect(since);
    const payload: UsagePayload = {
      installation,
      appVersion: input.appVersion,
      platform: input.platform,
      at: new Date(now).toISOString(),
      counters: usageCounters(boards, extras, viewKinds),
    };
    const res = await input.client.send("POST", orgPath(input.organization, "/products/trama/usage"), payload);
    if (!res.ok) return false;
    input.store.set(key, String(now));
    return true;
  } catch {
    return false;
  }
}
