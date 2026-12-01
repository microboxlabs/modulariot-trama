import { produce } from "immer";
import { platformConfigured } from "../platform/config";
import { boardsRefusal, editRefusal, refreshFloor, type Refusal } from "../platform/limits";
import { TIER_LABEL, type Plan as OrgPlan } from "../platform/plan";
import { emptyBoard, isLive, isQueryNode, MIN_REFRESH_S, summarize, type BoardDoc, type BoardNode, type BoardQuery, type BoardSummary, type QueryKind } from "../board/document";
import { queryTitle, sourceOf, viewsOf } from "../board/query";
import { boardFeed } from "../board/feed";
import { conditionText, filterSpecOf, isActive, isFilterNode } from "../board/filter";
import { describeLive } from "../board/live";
import { shownStatus, type QueryState } from "../live/client";
import { snapshot } from "../board/paint";
import type { BoardStore } from "../board/store";
import { agentName } from "./activity";
import { MAX_TITLE, applyPlan, planOrder, planPatch, revision, touchedNodes, type Catalog, type Plan, type RefreshFloor } from "./patch";

export interface Call {
  tool: string;
  args: Record<string, unknown>;
  client: string;
  /** Working directory of the bridge, i.e. where the agent runs. */
  cwd?: string;
}

export interface ProjectRef {
  id: string;
  name: string;
  path: string;
}

export type Reply = { ok: unknown } | { error: { code: string; message: string; [k: string]: unknown } };

export interface AgentEdit {
  agent: string;
  boardId: string;
  summary: string;
  touched: string[];
  /** board_patch on the board shown in the window: the board before the patch and the ids it names, in operation order. */
  playback?: { before: BoardDoc; order: string[] };
}

/** What the dispatcher needs from the app. */
export interface AgentHost {
  /** The project open in the window; every tool acts on it. */
  project(): ProjectRef;
  /** The registered project whose folder contains `dir`, if any. */
  projectAt(dir: string | undefined): ProjectRef | null;
  list(): Promise<BoardSummary[]>;
  /** The store of the board shown in the window, if any. */
  current(): BoardStore | null;
  load(id: string): Promise<BoardDoc>;
  save(doc: BoardDoc): Promise<void>;
  remove(id: string, verify: (stored: BoardDoc | null) => void): Promise<boolean>;
  /** Shows the board in the window and returns its live store. */
  open(id: string): Promise<BoardStore>;
  /** Saves and shows a new board. */
  show(doc: BoardDoc): Promise<BoardStore>;
  onCall(agent: string, tool: string): void;
  onEdit(edit: AgentEdit): void;
  /** Connections of this computer, with the query kind their type runs. */
  connections(): Promise<{ id: string; kind?: QueryKind }[]>;
  /** Latest state and rows of a query, live or cached. */
  liveRead(query: BoardQuery): Promise<QueryState | null>;
  /** The board's share on the sharing server, null when not shared or when sharing is unavailable. Read-only. */
  shareStatus?(boardId: string): Promise<ShareStatus | null>;
  /** The active organisation's plan in force; null when unknown, which limits nothing. */
  plan?(): OrgPlan | null;
  /** Boards on this computer that are not archived, in every project. */
  boardCount?(): Promise<number>;
}

export interface ShareStatus {
  shareId: string;
  url: string;
  access: string;
  invites: number;
  version: number;
  updatedAt: string;
}

export const SAMPLE_ROWS = 50;
export const MAX_SAMPLE_ROWS = 500;

const ID = /^[A-Za-z0-9_-]{1,64}$/;

const fail = (code: string, message: string, extra: Record<string, unknown> = {}): Reply => ({
  error: { code, message, ...extra },
});

class ToolError extends Error {
  constructor(readonly reply: Reply) {
    super("tool error");
  }
}

function boardId(args: Record<string, unknown>): string {
  const id = args.boardId;
  if (typeof id !== "string" || !ID.test(id)) {
    throw new ToolError(fail("invalid_arguments", "boardId must be a board id from board_list or board_create."));
  }
  return id;
}

function expectedRevision(args: Record<string, unknown>): string {
  if (typeof args.ifMatch !== "string") {
    throw new ToolError(fail("invalid_arguments", "ifMatch is required: pass the revision from board_get."));
  }
  return args.ifMatch;
}

const MAX_FOCUS = 50;
const MAX_NOTE = 140;

function regionOf(raw: unknown): { x: number; y: number; w: number; h: number } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const ok = typeof raw === "object" && [r.x, r.y, r.w, r.h].every((v) => typeof v === "number" && Number.isFinite(v)) && (r.w as number) > 0 && (r.h as number) > 0;
  if (!ok || Object.keys(r).some((k) => !["x", "y", "w", "h"].includes(k))) {
    throw new ToolError(fail("invalid_arguments", "region needs finite x, y and positive w, h."));
  }
  return { x: r.x as number, y: r.y as number, w: r.w as number, h: r.h as number };
}

const missingBoard = (id: string) => new ToolError(fail("board_not_found", `No board with id ${id}. Call board_list.`));

const revisionConflict = (currentRevision: string) => new ToolError(
  fail("revision_conflict", "The board changed since that revision. Call board_get and plan again.", { currentRevision }),
);

function checkRevision(doc: BoardDoc, expected: string) {
  const current = revision(doc);
  if (expected !== current) throw revisionConflict(current);
}

function title(args: Record<string, unknown>): string {
  const t = typeof args.title === "string" ? args.title.trim() : "";
  if (!t || t.length > MAX_TITLE) throw new ToolError(fail("invalid_arguments", `title must be 1 to ${MAX_TITLE} characters.`));
  return t;
}

const LIMIT_TEXT: Record<string, (n: number) => string> = {
  boards: (n) => `${n} boards on this computer`,
  nodesPerBoard: (n) => `${n} data (query) nodes per board`,
};

/** Names the limit and the plan of the active organization only. */
const limitError = (r: Refusal) => {
  const plan = TIER_LABEL[r.tier];
  const what = LIMIT_TEXT[r.limit]?.(r.allowed) ?? `${r.allowed} ${r.limit}`;
  return new ToolError(
    fail("plan_limit", `The ${plan} plan of the active organization allows ${what}. Nothing was changed and existing content stays as it is. Ask the person to open Tu plan in Trama to upgrade.`, { limit: r.limit, allowed: r.allowed, plan }),
  );
};

const floorOf = (plan: OrgPlan | null): RefreshFloor | null => {
  const seconds = refreshFloor(plan);
  return plan && seconds > MIN_REFRESH_S ? { seconds, plan: TIER_LABEL[plan.tier] } : null;
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Spanish one-line description of a step, used when the agent gives no summary. */
export function describe(plan: Plan): string {
  const count = (op: string) => plan.steps.filter((s) => s.op === op).length;
  const added = count("add_node");
  const notes = plan.steps.filter((s) => s.op === "add_node" && s.node.kind === "note").length;
  const parts = [
    notes && `añadió ${plural(notes, "nota", "notas")}`,
    added - notes && `añadió ${plural(added - notes, "nodo", "nodos")}`,
    count("update_node") && `cambió ${plural(count("update_node"), "nodo", "nodos")}`,
    count("remove_node") && `quitó ${plural(count("remove_node"), "nodo", "nodos")}`,
    count("add_edge") && `conectó ${plural(count("add_edge"), "par", "pares")}`,
    count("remove_edge") && `quitó ${plural(count("remove_edge"), "conexión", "conexiones")}`,
    count("set_title") && "renombró la pizarra",
    count("add_query") && `añadió ${plural(count("add_query"), "consulta", "consultas")}`,
    count("update_query") && `cambió ${plural(count("update_query"), "consulta", "consultas")}`,
    count("remove_query") && `quitó ${plural(count("remove_query"), "consulta", "consultas")}`,
  ].filter(Boolean) as string[];
  const text = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} y ${parts[parts.length - 1]}` : (parts[0] ?? "editó la pizarra");
  return text[0].toUpperCase() + text.slice(1);
}

export class AgentDispatcher {
  private queue: Promise<unknown> = Promise.resolve();
  private paused = false;

  constructor(private host: AgentHost) {}

  async pause(): Promise<void> {
    this.paused = true;
    await this.queue;
  }

  resume(): void {
    this.paused = false;
  }

  /** Runs calls one at a time so two agents cannot interleave inside a step. */
  handle(call: Call): Promise<Reply> {
    if (this.paused) {
      return Promise.resolve(fail("project_busy", "Wait for Trama to finish removing the project."));
    }
    const run = this.queue.then(() => this.run(call));
    this.queue = run.catch(() => {});
    return run;
  }

  private async run(call: Call): Promise<Reply> {
    const args = call.args && typeof call.args === "object" ? call.args : {};
    const agent = agentName(call.client);
    const open = this.host.project();
    const theirs = this.host.projectAt(call.cwd);
    if (theirs && theirs.id !== open.id) {
      return fail(
        "wrong_project",
        `Trama has the project "${open.name}" open, but you are working in "${theirs.name}". Ask the person to open "${theirs.name}" in Trama, or work from ${open.path}.`,
        { openProject: { name: open.name, path: open.path }, yourProject: { name: theirs.name, path: theirs.path } },
      );
    }
    this.host.onCall(agent, call.tool);
    try {
      return { ok: await this.tool(call.tool, args, agent) };
    } catch (e) {
      if (e instanceof ToolError) return e.reply;
      return fail("internal", e instanceof Error ? e.message : String(e));
    }
  }

  private async read(id: string): Promise<BoardDoc> {
    const live = this.host.current();
    if (live?.get().id === id) return live.get();
    return this.readStored(id);
  }

  private async readStored(id: string): Promise<BoardDoc> {
    try {
      return await this.host.load(id);
    } catch {
      throw missingBoard(id);
    }
  }

  private async tool(name: string, args: Record<string, unknown>, agent: string): Promise<unknown> {
    switch (name) {
      case "project_info": {
        const { name, path } = this.host.project();
        return { project: { name, path }, platform: platformConfigured() };
      }
      case "board_list": {
        const list = await this.host.list();
        const open = this.host.current()?.get();
        const boards = list.map((b) => (b.id === open?.id ? summarize(open) : b));
        const { name, path } = this.host.project();
        return { project: { name, path }, openBoardId: open?.id ?? null, boards };
      }
      case "board_get": {
        const doc = await this.read(boardId(args));
        const { id, title, nodes, edges, frames, queries, updatedAt } = doc;
        return { revision: revision(doc), open: this.host.current()?.get().id === id, board: { id, title, nodes, edges, frames, queries, updatedAt } };
      }
      case "board_create": {
        const name = title(args);
        const refused = boardsRefusal(this.host.plan?.() ?? null, (await this.host.boardCount?.()) ?? 0);
        if (refused) throw limitError(refused);
        const store = await this.host.show(emptyBoard(name));
        const doc = store.get();
        this.host.onEdit({ agent, boardId: doc.id, summary: `Creó «${doc.title}»`, touched: [] });
        return { boardId: doc.id, title: doc.title, revision: revision(doc), open: true };
      }
      case "board_open": {
        const id = boardId(args);
        await this.read(id);
        const store = await this.host.open(id);
        return { boardId: id, title: store.get().title, revision: revision(store.get()), open: true };
      }
      case "board_patch":
        return this.patch(args, agent);
      case "board_delete":
        return this.deleteBoard(args, agent);
      case "live_node_read":
        return this.liveNode(args);
      case "board_snapshot":
        return this.snapshot(args);
      case "board_focus":
        return this.focus(args);
      case "board_share_status": {
        const id = boardId(args);
        await this.read(id);
        const share = (await this.host.shareStatus?.(id).catch(() => null)) ?? null;
        return share ? { boardId: id, shared: true, ...share } : { boardId: id, shared: false };
      }
      default:
        throw new ToolError(fail("unknown_tool", `Trama has no tool named ${name}.`));
    }
  }

  private async snapshot(args: Record<string, unknown>) {
    const doc = await this.read(boardId(args));
    const region = args.region === undefined ? undefined : regionOf(args.region);
    const max = typeof args.maxSize === "number" ? Math.min(2048, Math.max(256, Math.round(args.maxSize))) : 1400;
    const shown = Object.values(doc.nodes).filter((n) => isLive(n) || isQueryNode(n) || isFilterNode(n));
    const labels = Object.fromEntries(await Promise.all(shown.map(async (n) => [n.id, (await this.describeNode(doc, n)).summary] as const)));
    return snapshot(doc, region, max, labels);
  }

  private async focus(args: Record<string, unknown>) {
    const extra = Object.keys(args).filter((k) => !["boardId", "nodeIds", "region", "note"].includes(k));
    if (extra.length) throw new ToolError(fail("invalid_arguments", `Unknown argument(s): ${extra.join(", ")}.`));
    const doc = await this.read(boardId(args));
    const ids = args.nodeIds;
    if (ids !== undefined && (!Array.isArray(ids) || !ids.length || ids.length > MAX_FOCUS || ids.some((id) => typeof id !== "string" || !doc.nodes[id]))) {
      throw new ToolError(fail("node_not_found", `nodeIds must be 1 to ${MAX_FOCUS} node ids of this board. Call board_get.`));
    }
    if (args.region !== undefined) regionOf(args.region);
    if (args.note !== undefined && (typeof args.note !== "string" || args.note.length > MAX_NOTE)) {
      throw new ToolError(fail("invalid_arguments", `note must be a string of at most ${MAX_NOTE} characters.`));
    }
    if (ids === undefined && args.region === undefined) throw new ToolError(fail("invalid_arguments", "Give nodeIds or region."));
    return { boardId: doc.id, focused: true };
  }

  /** The query a query or live node shows, its latest state and a one-line summary. */
  private async describeNode(doc: BoardDoc, node: BoardNode) {
    const source = isQueryNode(node) ? node : sourceOf(doc, node.id);
    const query = source ? doc.queries[source.queryId] : undefined;
    const read = query ? await this.host.liveRead(query) : null;
    const state = isQueryNode(node) ? read : (boardFeed(doc, node.id, read ?? undefined) ?? null);
    let summary: string;
    if (isLive(node)) summary = describeLive(node, state ?? undefined, undefined, !source);
    else if (isFilterNode(node)) {
      const conditions = filterSpecOf(node).conditions.filter(isActive).map((c) => conditionText(c));
      const passed = state?.reading ? `, ${state.reading.rows.length} filas pasan` : "";
      const list = conditions.length ? ` (${conditions.join("; ")})` : " sin condiciones";
      summary = `Filtro${list}${source ? "" : ", sin consulta"}${passed}.`;
    } else {
      const n = state?.reading?.rowCount;
      const rows = n === undefined ? "" : `, ${n} filas`;
      summary = `Consulta «${queryTitle(query)}»: ${shownStatus(state ?? undefined)}${rows}.`;
    }
    return { source, query, state, summary };
  }

  private async liveNode(args: Record<string, unknown>) {
    const extra = Object.keys(args).filter((k) => !["boardId", "nodeId", "limit"].includes(k));
    if (extra.length) throw new ToolError(fail("invalid_arguments", `Unknown argument(s): ${extra.join(", ")}.`));
    const doc = await this.read(boardId(args));
    const node = typeof args.nodeId === "string" ? doc.nodes[args.nodeId] : undefined;
    if (!node || !(isLive(node) || isQueryNode(node) || isFilterNode(node))) throw new ToolError(fail("node_not_found", "nodeId must be a query, filter or live node of this board. Call board_get."));
    const limit = args.limit ?? SAMPLE_ROWS;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_SAMPLE_ROWS) {
      throw new ToolError(fail("invalid_arguments", `limit must be an integer from 1 to ${MAX_SAMPLE_ROWS}.`));
    }
    const { source, query, state, summary } = await this.describeNode(doc, node);
    const rows = state?.reading?.rows ?? [];
    const sample = rows.slice(-limit);
    return {
      nodeId: node.id,
      kind: node.kind,
      queryNodeId: source?.id ?? null,
      queryId: source?.queryId ?? null,
      ...(isLive(node) ? { view: node.view } : { views: viewsOf(doc, node.id).map((v) => v.id) }),
      ...(isFilterNode(node) ? { filter: filterSpecOf(node) } : {}),
      query: query ?? null,
      summary,
      status: shownStatus(state ?? undefined),
      paused: !!query?.paused,
      readingAt: state?.readingAt ?? null,
      fromCache: state?.origin === "cache",
      error: state?.error ?? null,
      runningSince: state?.runningSince ?? null,
      columns: state?.reading?.columns ?? [],
      rows: sample,
      rowCount: state?.reading?.rowCount ?? 0,
      truncated: sample.length < (state?.reading?.rowCount ?? 0),
    };
  }

  /** Connections of this computer and their query kinds, so planning can check queries. */
  private async catalog(): Promise<Catalog> {
    const list = await this.host.connections().catch(() => []);
    return new Map(list.map((c) => [c.id, c.kind]));
  }

  private async deleteBoard(args: Record<string, unknown>, agent: string) {
    const id = boardId(args);
    const expected = expectedRevision(args);
    const deleted = await this.host.remove(id, (stored) => {
      if (!stored) throw missingBoard(id);
      checkRevision(stored, expected);
      const live = this.host.current()?.get();
      if (live?.id === id) checkRevision(live, expected);
    });
    if (!deleted) throw revisionConflict(revision(await this.readStored(id)));
    this.host.onEdit({ agent, boardId: id, summary: "Eliminó una pizarra", touched: [] });
    return { boardId: id, deleted: true };
  }

  private async patch(args: Record<string, unknown>, agent: string) {
    const id = boardId(args);
    const expected = expectedRevision(args);
    const doc = await this.read(id);
    checkRevision(doc, expected);
    const catalog = await this.catalog();
    const orgPlan = this.host.plan?.() ?? null;
    const planned = planPatch(doc, args.ops, undefined, catalog, floorOf(orgPlan));
    if ("problems" in planned) {
      throw new ToolError(
        fail("invalid_patch", `${planned.problems.length} invalid operation(s); nothing was applied.`, { problems: planned.problems }),
      );
    }
    const { plan } = planned;
    const given = typeof args.summary === "string" ? args.summary.trim().slice(0, 140) : "";
    const summary = given || describe(plan);
    let after = produce(doc, (d) => applyPlan(d, plan));
    const refused = editRefusal(orgPlan, doc, after);
    if (refused) throw limitError(refused);
    const live = this.host.current();
    const shown = live?.get().id === id;
    if (shown) {
      const done = live!.edit((d) => applyPlan(d, plan), { agent, summary });
      const late = done.length ? null : editRefusal(this.host.plan?.() ?? null, doc, after);
      if (late) throw limitError(late);
      after = live!.get();
    } else {
      await this.host.save({ ...after, updatedAt: new Date().toISOString() });
    }
    const playback = shown ? { before: doc, order: planOrder(plan, after) } : undefined;
    this.host.onEdit({ agent, boardId: id, summary, touched: touchedNodes(plan, after), playback });
    return { revision: revision(after), created: plan.created, applied: plan.steps.length, open: live?.get().id === id };
  }
}

export async function listenForAgents(dispatcher: AgentDispatcher): Promise<() => void> {
  const [{ listen }, { invoke }] = await Promise.all([import("@tauri-apps/api/event"), import("@tauri-apps/api/core")]);
  const off = await listen<Call & { id: number }>("mcp-call", async (e) => {
    const { id, ...call } = e.payload;
    const reply = await dispatcher.handle(call);
    await invoke("mcp_reply", { id, reply });
  });
  await invoke("mcp_ready");
  return off;
}
