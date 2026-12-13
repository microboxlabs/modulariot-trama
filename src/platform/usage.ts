// Daily usage counts for the organisation's plan (`POST /api/v1/orgs/{slug}/products/trama/usage`).
// Only integers computed from the local boards leave the computer: no titles, queries, connections or rows.
import { isLive, isQueryNode, PROJECT_SCOPED, type BoardDoc, type QueryNode } from "../board/document";
import type { PrepUsage } from "../prep/types";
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
  /** The day's data-preparation runs. */
  prep: PrepUsage;
}

export const NO_PREP_USAGE: PrepUsage = { runs: 0, seconds: 0, rowsRead: 0, bytesRead: 0, bytesStored: 0 };

const ENABLED = "trama:usage-stats";
const INSTALLATION = "trama:installation";
const LAST = "trama:usage-sent:";
export const DAY_MS = 24 * 60 * 60_000;

/** The platform's rules for a report (`ProductUsage`): field formats, counter range, view kinds, body size. */
export const INSTALLATION_FORMAT = /^[A-Za-z0-9-]{8,64}$/;
const APP_VERSION_FORMAT = /^[A-Za-z0-9.+-]{1,32}$/;
const VIEW_KIND_FORMAT = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
export const MAX_VIEW_KINDS = 32;
export const MAX_COUNTER = 1_000_000_000;
export const MAX_BODY_BYTES = 8192;

/** Whole megabytes (1,000,000 bytes), rounded up. */
const megabytes = (bytes: number) => Math.ceil(bytes / 1_000_000);

/** The app version as the platform accepts it: other characters become `-`, at most 32. */
export function appVersionOf(raw: string): string {
  const v = raw.replace(/[^A-Za-z0-9.+-]/g, "-").slice(0, 32);
  return APP_VERSION_FORMAT.test(v) ? v : "0";
}

export const usageEnabled = (store: KeyValue) => store.get(ENABLED) !== "off";

export const setUsageEnabled = (store: KeyValue, on: boolean) => store.set(ENABLED, on ? "on" : "off");

/** A random id made once per installation; one in another format is replaced. */
export function installationId(store: KeyValue, make: () => string = () => crypto.randomUUID()): string {
  const kept = store.get(INSTALLATION);
  if (kept && INSTALLATION_FORMAT.test(kept)) return kept;
  const id = make();
  store.set(INSTALLATION, id);
  return id;
}

export function platformOf(userAgent: string): Platform {
  if (/Mac/i.test(userAgent)) return "macos";
  if (/Win/i.test(userAgent)) return "windows";
  return "linux";
}

const count = (n: number) => (Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), MAX_COUNTER) : 0);

interface NodeTally {
  views: Map<string, number>;
  viewNodes: number;
  noteNodes: number;
  minRefresh: number;
  prep: { source: number; step: number; table: number };
  readingProject: number;
}

/** Lowers `tally.minRefresh` to the query's refresh; true when the query reads the project. */
function tallyQuery(board: BoardDoc, node: QueryNode, tally: NodeTally): boolean {
  const q = board.queries?.[node.queryId];
  const every = q?.refresh?.everySeconds;
  if (typeof every === "number" && every > 0) tally.minRefresh = Math.min(tally.minRefresh, every);
  return q?.connectionId === PROJECT_SCOPED;
}

function tallyView(kind: string, views: Map<string, number>) {
  if (views.has(kind)) views.set(kind, views.get(kind)! + 1);
}

/** Adds the board's view and note nodes to `tally` and returns its query node count. */
function tallyBoard(board: BoardDoc, tally: NodeTally): number {
  let queries = 0;
  let project = false;
  for (const node of Object.values(board.nodes ?? {})) {
    if (node.kind === "source" || node.kind === "step" || node.kind === "table") tally.prep[node.kind]++;
    if (isQueryNode(node)) {
      queries++;
      project = tallyQuery(board, node, tally) || project;
    } else if (isLive(node)) {
      tally.viewNodes++;
      tallyView(node.view.kind, tally.views);
    } else if (node.kind === "note") tally.noteNodes++;
  }
  if (project) tally.readingProject++;
  return queries;
}

/** The counters of the non-archived boards. `viewKinds` are the kinds the app knows; other kinds are not counted by name. */
export function usageCounters(boards: readonly BoardDoc[], extras: UsageExtras, viewKinds: readonly string[]): Record<string, number> {
  const views = new Map(viewKinds.filter((k) => VIEW_KIND_FORMAT.test(k)).slice(0, MAX_VIEW_KINDS).map((k) => [k, 0]));
  let active = 0;
  let withQueries = 0;
  let maxQueryNodes = 0;
  let queryNodes = 0;
  const nodes: NodeTally = { views, viewNodes: 0, noteNodes: 0, minRefresh: Infinity, prep: { source: 0, step: 0, table: 0 }, readingProject: 0 };
  for (const board of boards) {
    if (board.archivedAt) continue;
    active++;
    const onBoard = tallyBoard(board, nodes);
    queryNodes += onBoard;
    maxQueryNodes = Math.max(maxQueryNodes, onBoard);
    if (onBoard > 0) withQueries++;
  }
  const { viewNodes, noteNodes, minRefresh, prep, readingProject } = nodes;
  const runs = extras.prep;
  return {
    boards: count(active),
    boardsWithQueries: count(withQueries),
    maxConnectionNodesPerBoard: count(maxQueryNodes),
    connectionNodes: count(queryNodes),
    viewNodes: count(viewNodes),
    noteNodes: count(noteNodes),
    sharedBoards: count(extras.sharedBoards),
    minRefreshSeconds: Number.isFinite(minRefresh) ? count(minRefresh) : 0,
    sessionsWithAgent: count(extras.sessionsWithAgent),
    prepSources: count(prep.source),
    prepSteps: count(prep.step),
    prepTables: count(prep.table),
    boardsReadingProject: count(readingProject),
    prepRuns: count(runs.runs),
    prepRunSeconds: count(runs.seconds),
    prepRowsRead: count(runs.rowsRead),
    prepReadMb: count(megabytes(runs.bytesRead)),
    prepStoredMb: count(megabytes(runs.bytesStored)),
    ...Object.fromEntries([...views].map(([k, n]) => [`views.${k}`, count(n)])),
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

/** Sends the counters at most once per app start and once a day per installation and person. Never throws;
 * a refusal (4xx, including 429 after 30 reports an hour) is dropped silently. */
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
    if (!usageEnabled(input.store)) return false;
    const payload: UsagePayload = {
      installation,
      appVersion: appVersionOf(input.appVersion),
      platform: input.platform,
      at: new Date(now).toISOString(),
      counters: usageCounters(boards, extras, viewKinds),
    };
    if (new TextEncoder().encode(JSON.stringify(payload)).length > MAX_BODY_BYTES) return false;
    const res = await input.client.send("POST", orgPath(input.organization, "/products/trama/usage"), payload);
    if (!res.ok) return false;
    input.store.set(key, String(now));
    return true;
  } catch {
    return false;
  }
}
