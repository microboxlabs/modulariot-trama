import { produce } from "immer";
import { platformConfigured } from "../platform/config";
import { refreshFloor } from "../platform/limits";
import { planName, type Plan as OrgPlan } from "../platform/plan";
import { emptyBoard, isLive, isQueryNode, MIN_REFRESH_S, summarize, type BoardDoc, type BoardNode, type BoardQuery, type BoardSummary, type QueryKind } from "../board/document";
import { queryTitle, sourceOf, viewsOf } from "../board/query";
import { boardFeed } from "../board/feed";
import { conditionText, filterSpecOf, isActive, isFilterNode } from "../board/filter";
import { describeLive } from "../board/live";
import { shownStatus, type QueryState } from "../live/client";
import type { BoardStore } from "../board/store";
import { typeOf } from "../connections/registry";
import type { Connection } from "../dashboard/server";
import { isDataNode } from "../board/presentation";
import { isPrepNode, PREP_LABEL, prepName, type PrepNode } from "../board/prep";
import type { PrepClient } from "../prep/client";
import type { RecipeBackend } from "../recipes/types";
import { prepError } from "../prep/transport";
import type { FileOptions, PrepState, Recipe, RowsTab } from "../prep/types";
import { boardImage, boardSnapshot, nodeLabel, type ImageFormat } from "../export/exporter";
import { pictureSize, type BoardSource, type Quality } from "../export/render";
import { fileName } from "../export/save";
import { storyHtml, type StoryFormat } from "../story/export";
import { parseStory, type Story } from "../story/story";
import { boardStory, planBoardOf } from "../story/transform";
import { agentName } from "./activity";
import { MAX_TITLE, applyPlan, planOrder, planPatch, revision, touchedNodes, type Catalog, type Plan, type RefreshFloor } from "./patch";
import { recipeTool, type BoardTools } from "./recipes";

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
  /** One connection of this computer with its credential summary, null when no connection has that id. */
  connection?(id: string): Promise<Connection | null>;
  /** Shows the Connections window on one connection: its credential form or its details. */
  openConnection?(id: string, focus: ConnectionFocus): void;
  /** Latest state and rows of a query, live or cached. */
  liveRead(query: BoardQuery): Promise<QueryState | null>;
  /** The board's share on the sharing server, null when not shared or when sharing is unavailable. Read-only. */
  shareStatus?(boardId: string): Promise<ShareStatus | null>;
  /** What an export of `doc` reads: the window's session when it is the open board, the rows this computer last read otherwise; `problems` says what is missing. */
  exportSource?(doc: BoardDoc): Promise<{ src: BoardSource; problems: string[] }>;
  /** Writes an export into the project's exports folder without replacing a file; returns the absolute path. */
  saveExport?(name: string, bytes: Uint8Array): Promise<string>;
  /** The active organisation's plan in force; null when unknown, which limits nothing. */
  plan?(): OrgPlan | null;
  planRequired?(): boolean;
  /** The data preparation of the open project. */
  prep?(): PrepClient | null;
  /** The recipe catalog and the open project's recetas.json. */
  recipes?(): RecipeBackend | null;
}

export type ConnectionFocus = "credential" | "details";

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
export const MAX_PREP_ROWS = 200;
const PREVIEW_ROWS = 5;
const TAB = /^(result|in|out|check:\d+)$/;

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

function nodeId(args: Record<string, unknown>): string {
  const id = args.nodeId;
  if (typeof id !== "string" || !ID.test(id)) throw new ToolError(fail("invalid_arguments", "nodeId must be a node id from board_get."));
  return id;
}

/** A path relative to the project folder; the app refuses one that leaves it. */
function projectPath(args: Record<string, unknown>): string {
  const p = args.path;
  if (typeof p !== "string" || !p.trim()) throw new ToolError(fail("invalid_arguments", "path must be a file path relative to the project folder."));
  return p;
}

function fileOptions(raw: unknown): FileOptions | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ToolError(fail("invalid_arguments", "options must be an object."));
  const o = raw as Record<string, unknown>;
  only(o, ["sheet", "headerRow", "delimiter", "encoding"]);
  if (o.headerRow !== undefined && (typeof o.headerRow !== "number" || !Number.isInteger(o.headerRow) || o.headerRow < 1)) {
    throw new ToolError(fail("invalid_arguments", "headerRow counts from 1."));
  }
  for (const k of ["sheet", "delimiter", "encoding"]) {
    if (o[k] !== undefined && typeof o[k] !== "string") throw new ToolError(fail("invalid_arguments", `${k} must be text.`));
  }
  return o as FileOptions;
}

/** Per prep node its state in a few fields, and the board's run. */
function prepStatus(doc: BoardDoc, recipe: Recipe, state: PrepState) {
  const nodes = recipe.nodes.map((n) => {
    const s = state.nodes[n.id];
    const failed = (s?.checks ?? []).flatMap((c, index) => (c.ok ? [] : [{ index, failing: c.failing }]));
    const title = doc.nodes[n.id]?.spec.title;
    return {
      id: n.id,
      name: n.name,
      ...(typeof title === "string" && title ? { title } : {}),
      kind: n.kind,
      status: s?.status ?? "stale",
      ...(s?.quality ? { quality: s.quality } : {}),
      ...(s?.rowsIn === undefined ? {} : { rowsIn: s.rowsIn }),
      ...(s?.rowsOut === undefined ? {} : { rowsOut: s.rowsOut }),
      ...(s?.rowsLeftOut === undefined ? {} : { leftOut: s.rowsLeftOut }),
      ...(s?.duplicates === undefined ? {} : { duplicates: s.duplicates }),
      ...(failed.length ? { failedChecks: failed } : {}),
      ...(s?.error ? { error: s.error } : {}),
    };
  });
  const r = state.run;
  const seconds = r?.finishedAt ? Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 100) / 10 : undefined;
  const run = r ? { id: r.id, status: r.status, pass: r.pass, ...(r.current ? { current: r.current } : {}), ...(seconds === undefined ? {} : { seconds }) } : null;
  return { boardId: recipe.board, engine: state.engine, nodes, run };
}

function prepSummary(node: PrepNode): string {
  const title = typeof node.spec.title === "string" && node.spec.title.trim() ? ` «${node.spec.title.trim()}»` : "";
  return `${PREP_LABEL[node.kind]}${title} (${prepName(node)}).`;
}

function filterSummary(node: BoardNode, hasSource: boolean, passing: number | undefined): string {
  const conditions = filterSpecOf(node).conditions.filter(isActive).map((c) => conditionText(c));
  const passed = passing === undefined ? "" : `, ${passing} filas pasan`;
  const list = conditions.length ? ` (${conditions.join("; ")})` : " sin condiciones";
  return `Filtro${list}${hasSource ? "" : ", sin consulta"}${passed}.`;
}

function only(args: Record<string, unknown>, keys: string[]) {
  const extra = Object.keys(args).filter((k) => !keys.includes(k));
  if (extra.length) throw new ToolError(fail("invalid_arguments", `Unknown argument(s): ${extra.join(", ")}.`));
}

const SCALES = new Set([1, 2, 4]);
const DPIS = new Set([150, 300]);
const STORY_SUFFIX: Record<StoryFormat, string> = { slides: " - presentación", page: "", report: " - informe" };

/** The PNG quality the arguments ask for; throws on a combination exports do not take. */
function imageQuality(args: Record<string, unknown>, format: ImageFormat): Quality {
  if (args.scale !== undefined && args.dpi !== undefined) throw new ToolError(fail("invalid_arguments", "Give scale or dpi, not both."));
  if (format === "svg" && (args.scale !== undefined || args.dpi !== undefined)) throw new ToolError(fail("invalid_arguments", "scale and dpi apply to png only; an SVG has no pixel size."));
  if (args.scale !== undefined && !SCALES.has(args.scale as number)) throw new ToolError(fail("invalid_arguments", "scale must be 1, 2 or 4."));
  if (args.dpi !== undefined && !DPIS.has(args.dpi as number)) throw new ToolError(fail("invalid_arguments", "dpi must be 150 or 300."));
  return args.dpi === undefined ? { scale: (args.scale as number | undefined) ?? 2 } : { dpi: args.dpi as number };
}
const MAX_EXPORT_NODES = 200;

/** `raw` as node ids of `doc` that exports draw; errors name `field` and the index. */
function nodeList(doc: BoardDoc, raw: unknown, field: string): string[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_EXPORT_NODES) {
    throw new ToolError(fail("invalid_arguments", `${field} must list 1 to ${MAX_EXPORT_NODES} node ids.`));
  }
  raw.forEach((id, i) => {
    const node = typeof id === "string" && Object.hasOwn(doc.nodes, id) ? doc.nodes[id] : undefined;
    if (!node) throw new ToolError(fail("node_not_found", `${field}.${i}: the board has no node ${JSON.stringify(id)}. Call board_get.`));
    if (isDataNode(node)) throw new ToolError(fail("invalid_arguments", `${field}.${i}: ${id} is a ${node.kind} node; exports draw notes and views only.`));
  });
  return raw as string[];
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

const floorOf = (plan: OrgPlan | null): RefreshFloor | null => {
  const seconds = refreshFloor(plan);
  const name = planName(plan);
  return name && seconds > MIN_REFRESH_S ? { seconds, plan: name } : null;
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
    if (this.host.planRequired?.()) return fail("plan_required", "Choose a plan in Trama to use this project.");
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
      case "board_create":
        return this.newBoard(title(args), agent, true);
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
      case "connection_open":
        return this.openConnection(args);
      case "board_export":
        return this.exportImage(args);
      case "story_get": {
        only(args, ["boardId"]);
        const doc = await this.read(this.boardOrOpen(args));
        const plan = await planBoardOf(doc, { list: () => this.host.list(), load: (id) => this.host.load(id) });
        return { boardId: doc.id, story: boardStory(doc, { plan }) };
      }
      case "story_export":
        return this.exportStory(args);
      case "prep_file_profile":
      case "prep_load_file":
      case "prep_run":
      case "prep_status":
      case "prep_rows":
      case "prep_profile":
      case "prep_tables":
        return this.prepTool(name, args).catch((e: unknown) => {
          if (e instanceof ToolError) throw e;
          const { code, message } = prepError(e);
          throw new ToolError(fail(code, message));
        });
      case "recipe_list":
      case "recipe_install":
        return this.recipe(name, args, agent);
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
    if (!this.host.exportSource) throw new ToolError(fail("unavailable", "This window cannot draw boards."));
    const data = Object.values(doc.nodes).filter(isDataNode);
    const labels = Object.fromEntries(await Promise.all(data.map(async (n) => [n.id, (await this.describeNode(doc, n)).summary] as const)));
    const { src, problems } = await this.host.exportSource(doc);
    const shot = await boardSnapshot(src, labels, region, max);
    return { ...shot, problems: [...problems, ...shot.problems] };
  }

  private boardOrOpen(args: Record<string, unknown>): string {
    if (args.boardId !== undefined) return boardId(args);
    const open = this.host.current()?.get().id;
    if (!open) throw new ToolError(fail("invalid_arguments", "No board is open in the window: pass boardId."));
    return open;
  }

  private async source(doc: BoardDoc) {
    if (!this.host.exportSource || !this.host.saveExport) throw new ToolError(fail("unavailable", "Exports are written by the desktop app only."));
    return this.host.exportSource(doc);
  }

  private async exportImage(args: Record<string, unknown>) {
    only(args, ["boardId", "format", "scale", "dpi", "nodeIds"]);
    const doc = await this.read(this.boardOrOpen(args));
    const format = args.format;
    if (format !== "png" && format !== "svg") throw new ToolError(fail("invalid_arguments", "format must be \"png\" or \"svg\"."));
    const quality = imageQuality(args, format);
    const ids = args.nodeIds === undefined ? undefined : nodeList(doc, args.nodeIds, "nodeIds");
    if (!pictureSize(doc, ids)) throw new ToolError(fail("nothing_to_export", "Nothing to draw: the board has no notes or views (exports leave out query and filter nodes)."));
    const { src, problems } = await this.source(doc);
    const img = await boardImage(src, format, quality, ids);
    let title = doc.title;
    if (ids?.length === 1) title = `${doc.title} - ${nodeLabel(doc, ids[0])}`;
    else if (ids) title = `${doc.title} - selección`;
    const path = await this.host.saveExport!(fileName(title, format), img.bytes);
    return {
      boardId: doc.id,
      path,
      format,
      width: img.width,
      height: img.height,
      ...(format === "png" ? quality : {}),
      bytes: img.bytes.length,
      ...(img.reduced ? { reduced: true } : {}),
      problems: [...problems, ...img.problems],
    };
  }

  private async exportStory(args: Record<string, unknown>) {
    only(args, ["boardId", "format", "story"]);
    const doc = await this.read(this.boardOrOpen(args));
    const format = args.format;
    if (format !== "slides" && format !== "page" && format !== "report") throw new ToolError(fail("invalid_arguments", "format must be \"slides\", \"page\" or \"report\"."));
    const parsed = parseStory(args.story);
    if ("error" in parsed) {
      const fields = parsed.error.split("; ").map((e) => (e.startsWith("story") ? e : `story.${e}`));
      throw new ToolError(fail("invalid_story", `The story is not valid: ${fields.join("; ")}.`));
    }
    const story: Story = parsed.story;
    story.sections.forEach((s, i) => s.figures?.forEach((f, j) => nodeList(doc, f.nodes, `story.sections.${i}.figures.${j}.nodes`)));
    const { src, problems } = await this.source(doc);
    const file = await storyHtml(format, story, src);
    const bytes = new TextEncoder().encode(file.html);
    const path = await this.host.saveExport!(fileName(`${story.title}${STORY_SUFFIX[format]}`, "html"), bytes);
    return {
      boardId: doc.id,
      path,
      format,
      bytes: bytes.length,
      selfContained: true,
      ...(format === "report" ? { note: "Print-ready HTML (A4). Trama does not print from here: the person opens the file in a browser and prints it to PDF, or uses Exportar > Informe PDF in Trama." } : {}),
      problems: [...problems, ...file.problems],
    };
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

  private async openConnection(args: Record<string, unknown>) {
    const extra = Object.keys(args).filter((k) => !["connectionId", "focus"].includes(k));
    if (extra.length) throw new ToolError(fail("invalid_arguments", `Unknown argument(s): ${extra.join(", ")}.`));
    if (typeof args.connectionId !== "string" || !args.connectionId) throw new ToolError(fail("invalid_arguments", "connectionId must be a connection id from connection_list."));
    if (args.focus !== undefined && args.focus !== "credential" && args.focus !== "details") {
      throw new ToolError(fail("invalid_arguments", "focus must be \"credential\" or \"details\"."));
    }
    const c = await this.host.connection?.(args.connectionId);
    if (!c) throw new ToolError(fail("connection_not_found", "No connection has that id. Call connection_list."));
    const kinds = typeOf(c.type).credentials.filter((k) => k !== "NONE");
    const editable = c.origin === "local" && !c.session && kinds.length > 0;
    const wanted: ConnectionFocus = (args.focus as ConnectionFocus | undefined) ?? (c.credential ? "details" : "credential");
    const opened: ConnectionFocus = wanted === "credential" && editable ? "credential" : "details";
    this.host.openConnection?.(c.id, opened);
    return {
      connectionId: c.id,
      name: c.name,
      opened,
      hasCredential: !!c.credential,
      status: c.status,
      ...(opened === "credential" ? { credentialKind: kinds[0] } : {}),
    };
  }

  /** The query a query or live node shows, its latest state and a one-line summary. */
  private async describeNode(doc: BoardDoc, node: BoardNode) {
    if (isPrepNode(node)) return { source: undefined, query: undefined, state: null, summary: prepSummary(node) };
    const source = isQueryNode(node) ? node : sourceOf(doc, node.id);
    const query = source ? doc.queries[source.queryId] : undefined;
    const read = query ? await this.host.liveRead(query) : null;
    const state = isQueryNode(node) ? read : (boardFeed(doc, node.id, read ?? undefined) ?? null);
    let summary: string;
    if (isLive(node)) summary = describeLive(node, state ?? undefined, undefined, !source);
    else if (isFilterNode(node)) summary = filterSummary(node, !!source, state?.reading?.rows.length);
    else {
      const n = state?.reading?.rowCount;
      const rows = n === undefined ? "" : `, ${n} filas`;
      summary = `Consulta «${queryTitle(query)}»: ${shownStatus(state ?? undefined)}${rows}.`;
    }
    return { source, query, state, summary };
  }

  private async prepTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    const prep = this.host.prep?.();
    if (!prep) throw new ToolError(fail("unsupported", "Data preparation needs the Trama desktop app."));
    const int = (key: string, min: number, max: number, fallback: number): number => {
      const v = args[key] ?? fallback;
      if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ToolError(fail("invalid_arguments", `${key} must be an integer from ${min} to ${max}.`));
      return v;
    };
    const ids = (key: string): string[] | undefined => {
      const v = args[key];
      if (v === undefined) return undefined;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string")) throw new ToolError(fail("invalid_arguments", `${key} must be a list of node ids.`));
      return v as string[];
    };
    switch (name) {
      case "prep_file_profile": {
        only(args, ["path", "options"]);
        const profile = await prep.fileProfile({ path: projectPath(args) }, fileOptions(args.options));
        return { ...profile, preview: profile.preview.slice(0, PREVIEW_ROWS) };
      }
      case "prep_load_file": {
        only(args, ["boardId", "nodeId", "path"]);
        const { doc, recipe } = await this.prepBoard(prep, args);
        const state = await prep.loadInto(recipe, nodeId(args), { path: projectPath(args) });
        return prepStatus(doc, recipe, state);
      }
      case "prep_run": {
        only(args, ["boardId", "nodes", "reload", "sample"]);
        if (args.sample !== undefined && typeof args.sample !== "boolean") throw new ToolError(fail("invalid_arguments", "sample must be true or false."));
        const { recipe } = await this.prepBoard(prep, args);
        const nodes = ids("nodes");
        const reload = ids("reload");
        const options = { ...(nodes ? { nodes } : {}), ...(reload ? { reload } : {}), ...(typeof args.sample === "boolean" ? { sample: args.sample } : {}) };
        const { runId } = await prep.runRecipe(recipe, options);
        return { boardId: recipe.board, runId };
      }
      case "prep_status": {
        only(args, ["boardId"]);
        const { doc, recipe, problems } = await this.prepBoard(prep, args);
        return { ...prepStatus(doc, recipe, await prep.stateOf(recipe)), ...(problems.length ? { problems } : {}) };
      }
      case "prep_rows": {
        only(args, ["boardId", "nodeId", "tab", "offset", "limit"]);
        const tab = args.tab ?? "result";
        if (typeof tab !== "string" || !TAB.test(tab)) throw new ToolError(fail("invalid_arguments", "tab must be result, in, out or check:<i>."));
        const offset = int("offset", 0, Number.MAX_SAFE_INTEGER, 0);
        const limit = int("limit", 1, MAX_PREP_ROWS, SAMPLE_ROWS);
        const page = await prep.rows(boardId(args), nodeId(args), tab as RowsTab, offset, limit);
        return { columns: page.columns.map((c) => ({ name: c.name, type: c.type })), rows: page.rows.slice(0, limit), offset, total: page.total };
      }
      case "prep_profile":
        only(args, ["boardId", "nodeId"]);
        return { columns: await prep.profile(boardId(args), nodeId(args)) };
      default: {
        only(args, []);
        const tables = await prep.tables();
        return { tables: tables.map(({ recipe: _recipe, bytes: _bytes, ...t }) => t) };
      }
    }
  }

  private async prepBoard(prep: PrepClient, args: Record<string, unknown>) {
    const doc = await this.read(boardId(args));
    const { recipe, problems } = prep.recipeOf(doc);
    if (!recipe.nodes.length) throw new ToolError(fail("no_prep", `Board ${doc.id} has no sources, steps or tables.`));
    return { doc, recipe, problems };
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
      ...(state?.reading?.quality ? { quality: state.reading.quality } : {}),
      rows: sample,
      rowCount: state?.reading?.rowCount ?? 0,
      truncated: sample.length < (state?.reading?.rowCount ?? 0),
    };
  }

  /** A new empty board; `show` opens it in the window, else it is only saved. */
  private async newBoard(boardTitle: string, agent: string, show: boolean) {
    const doc = show ? (await this.host.show(emptyBoard(boardTitle))).get() : emptyBoard(boardTitle);
    if (!show) await this.host.save(doc);
    this.host.onEdit({ agent, boardId: doc.id, summary: `Creó «${doc.title}»`, touched: [] });
    return { boardId: doc.id, title: doc.title, revision: revision(doc), open: show };
  }

  /** Installed boards are not shown: board_patch saves a hidden board itself, and the window's autosave can miss an edit to a board shown a moment before. */
  private async recipe(name: string, args: Record<string, unknown>, agent: string) {
    const tools: BoardTools = {
      create: (boardTitle) => this.newBoard(boardTitle, agent, false),
      patch: (id, ifMatch, ops, summary) => this.patch({ boardId: id, ifMatch, ops, summary }, agent),
      remove: async (id, ifMatch) => {
        await this.deleteBoard({ boardId: id, ifMatch }, agent);
      },
      runPrep: async (id) => (await this.tool("prep_run", { boardId: id }, agent)) as { runId: string },
      catalog: () => this.catalog(),
      floor: () => floorOf(this.host.plan?.() ?? null),
    };
    const reply = await recipeTool(name, args, this.host, tools);
    if ("error" in reply) throw new ToolError(reply);
    return reply.ok;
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
    const planned = planPatch(doc, args.ops, undefined, await this.catalog(), floorOf(this.host.plan?.() ?? null));
    if ("problems" in planned) {
      throw new ToolError(
        fail("invalid_patch", `${planned.problems.length} invalid operation(s); nothing was applied.`, { problems: planned.problems }),
      );
    }
    const { plan } = planned;
    const given = typeof args.summary === "string" ? args.summary.trim().slice(0, 140) : "";
    const summary = given || describe(plan);
    const live = this.host.current();
    let after: BoardDoc;
    const shown = live?.get().id === id;
    if (shown) {
      live!.edit((d) => applyPlan(d, plan), { agent, summary });
      after = live!.get();
    } else {
      after = produce(doc, (d) => applyPlan(d, plan));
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
