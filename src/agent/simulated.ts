// Browser dev build only (imported behind import.meta.env.DEV): a scripted agent that drives
// the real dispatcher and sends the same presence events as the native side, to judge the
// playback. Run it from the console with `__tramaSimular()` or open the page with ?simular-agente.
import { localServer } from "../dashboard/server";
import type { BoardView } from "../board/view";
import { kindOfConnection } from "../ui/live/catalog";
import type { AgentDispatcher, Call } from "../mcp/agent";
import type { PresenceEvent, PresenceHub } from "./presence";

interface Deps {
  dispatcher: AgentDispatcher;
  presence: PresenceHub;
  view: () => BoardView | null;
}

const CLIENT = "claude-code";
const AGENT = "Claude Code";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** Node and edge ids a call names, as the native side collects them. */
function targetsOf(a: Record<string, unknown>, ops: Record<string, unknown>[]) {
  const nodeIds = new Set<string>();
  const edgeIds: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string") nodeIds.add(v);
  };
  add(a.nodeId);
  if (Array.isArray(a.nodeIds)) a.nodeIds.forEach(add);
  for (const op of ops) {
    if (op.op === "remove_edge" && typeof op.id === "string") edgeIds.push(op.id);
    if (op.op === "update_node" || op.op === "remove_node") add(op.id);
    if (op.op === "add_edge") [op.from, op.to].forEach(add);
  }
  return { nodeIds: [...nodeIds], edgeIds };
}

/** Same fields as src-tauri/src/mcp/presence.rs `start`. */
function startEvent(id: number, call: Call): PresenceEvent {
  const a = call.args;
  const ops = Array.isArray(a.ops) ? (a.ops as Record<string, unknown>[]) : [];
  return {
    id,
    phase: "start",
    tool: call.tool,
    client: CLIENT,
    boardId: str(a.boardId),
    ...targetsOf(a, ops),
    ops: ops.map((o) => str(o.op) ?? ""),
    connectionId: str(a.connectionId),
    text: call.tool === "query_run" ? str(a.statement) : undefined,
    note: str(a.note),
    region: a.region as PresenceEvent["region"],
  };
}

class Script {
  private id = 0;
  private revision = "";
  board = "";
  stopped = false;

  constructor(private readonly deps: Deps) {}

  async call(tool: string, args: Record<string, unknown>, nativeOnly = false): Promise<Record<string, unknown>> {
    if (this.stopped) throw new Error("detenido");
    const call: Call = { tool, args, client: CLIENT };
    const start = startEvent(++this.id, call);
    this.deps.presence.event(start);
    const reply = nativeOnly ? { ok: {} } : await this.deps.dispatcher.handle(call);
    const ok = "ok" in reply;
    this.deps.presence.event({ ...start, phase: "end", ok, error: ok ? undefined : reply.error.code });
    if (!ok) throw new Error(`${tool}: ${reply.error.message}`);
    const out = reply.ok as Record<string, unknown>;
    if (typeof out.revision === "string") this.revision = out.revision;
    return out;
  }

  patch(ops: Record<string, unknown>[], summary?: string) {
    return this.call("board_patch", { boardId: this.board, ifMatch: this.revision, ops, ...(summary ? { summary } : {}) });
  }

  async think(ms = 900) {
    this.deps.presence.session(AGENT, { status: "working", app: "claude-code", tool: null });
    await sleep(ms);
  }
}

async function sqlConnection(): Promise<string> {
  const list = await localServer().listConnections();
  const sql = list.find((c) => kindOfConnection(c) === "SQL") ?? list[0];
  if (!sql) throw new Error("No hay conexiones simuladas");
  return sql.id;
}

async function run(deps: Deps, s: Script, many: boolean) {
  const listed = await s.call("board_list", {});
  s.board = str(listed.openBoardId) ?? "";
  if (!s.board) throw new Error("Abre una pizarra primero");
  await s.call("board_get", { boardId: s.board });
  const c = deps.view()?.center() ?? { x: 0, y: 0 };
  const x = Math.round(c.x - 380);
  const y = Math.round(c.y - 160);
  const connectionId = await sqlConnection();
  await s.think();
  await s.call("board_focus", { boardId: s.board, region: { x, y, w: 760, h: 320 }, note: "Preparo una consulta de viajes" });
  await s.think(700);
  await s.call("connection_schema", { connectionId }, true);
  await s.think(600);
  const made = await s.patch([
    { op: "add_query", ref: "q", connectionId, statement: "select day, trips from trips_by_day", title: "Viajes por día" },
    { op: "add_node", ref: "qn", kind: "query", x, y, queryId: "q" },
  ]);
  const created = made.created as Record<string, string>;
  const qn = created.qn;
  await s.think();
  await s.patch([{ op: "update_query", id: created.q, statement: "select day as ts, trips as valor\nfrom trips_by_day\norder by day" }]);
  await s.think(500);
  await s.call("query_run", { connectionId, statement: "select day as ts, trips as valor\nfrom trips_by_day\norder by day" }, true);
  await sleep(500);
  const views = await s.patch([
    { op: "add_node", ref: "v", kind: "live", x: x + 380, y: y - 40, w: 360, h: 220, view: { kind: "timeseries", spec: { time: "ts", value: "valor", label: "Serie" } } },
    { op: "add_edge", from: qn, to: "v" },
  ]);
  const v = (views.created as Record<string, string>).v;
  await s.think();
  const noted = await s.patch([
    { op: "add_node", ref: "n", x: x + 380, y: y + 220, text: "Los viajes bajan los domingos; revisar turnos." },
    { op: "add_edge", from: v, to: "n" },
  ]);
  const note = (noted.created as Record<string, string>).n;
  await s.think();
  await s.patch([{ op: "update_node", id: v, w: 480, h: 260 }]);
  await s.think(700);
  await s.patch([{ op: "update_node", id: v, view: { kind: "indicator", spec: { value: "valor", time: "ts", label: "Viajes" } } }]);
  await s.think(600);
  await s.call("live_node_read", { boardId: s.board, nodeId: v });
  await s.think(700);
  await s.patch([{ op: "update_node", id: note, x: x + 900, y: y + 40 }, { op: "update_query", id: created.q, everySeconds: 60 }]);
  if (many) await burst(s, x, y + 420);
  deps.presence.session(AGENT, { status: "done", app: "claude-code", text: null });
}

async function burst(s: Script, x: number, y: number) {
  await s.think();
  const ops = Array.from({ length: 16 }, (_, i) => ({ op: "add_node", ref: `m${i}`, x: x + (i % 8) * 240, y: y + Math.floor(i / 8) * 170, text: `Paso ${i + 1}` }));
  const made = await s.patch(ops, "Añadí dieciséis notas");
  await s.think();
  const ids = Object.values(made.created as Record<string, string>);
  await s.patch(ids.map((id) => ({ op: "remove_node", id })), "Quité las notas");
}

export function installSimulatedAgent(deps: Deps): () => void {
  let current: Script | null = null;
  const start = (opts: { many?: boolean } = {}) => {
    if (current) current.stopped = true;
    const s = new Script(deps);
    current = s;
    return run(deps, s, opts.many ?? true).catch((e) => console.warn("simulated agent:", e));
  };
  const w = window as unknown as { __tramaSimular?: typeof start; __tramaLlamar?: (tool: string, args: Record<string, unknown>) => unknown; __tramaVista?: () => BoardView | null };
  w.__tramaSimular = start;
  w.__tramaLlamar = (tool, args) => deps.dispatcher.handle({ tool, args, client: CLIENT });
  w.__tramaVista = deps.view;
  const timer = new URLSearchParams(location.search).has("simular-agente") ? window.setTimeout(() => start(), 1500) : 0;
  return () => {
    clearTimeout(timer);
    if (current) current.stopped = true;
    delete w.__tramaSimular;
    delete w.__tramaLlamar;
    delete w.__tramaVista;
  };
}
