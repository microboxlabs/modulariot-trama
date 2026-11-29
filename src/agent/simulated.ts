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

/** The simulated connection `id` when it exists, else the first SQL one. */
async function sqlConnection(id?: string): Promise<string> {
  const list = await localServer().listConnections();
  const named = list.find((c) => c.id === id);
  if (named) return named.id;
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
  const connectionId = await sqlConnection("sim-sensores");
  await s.think();
  await s.call("board_focus", { boardId: s.board, region: { x, y, w: 760, h: 320 }, note: "Preparo una consulta de pedidos" });
  await s.think(700);
  await s.call("connection_schema", { connectionId }, true);
  await s.think(600);
  const made = await s.patch([
    { op: "add_query", ref: "q", connectionId, statement: "select ts, pedidos from pedidos_por_intervalo", title: "Pedidos por intervalo" },
    { op: "add_node", ref: "qn", kind: "query", x, y, queryId: "q" },
  ]);
  const created = made.created as Record<string, string>;
  const qn = created.qn;
  await s.think();
  await s.patch([{ op: "update_query", id: created.q, statement: "select ts, pedidos\nfrom pedidos_por_intervalo\norder by ts" }]);
  await s.think(500);
  await s.call("query_run", { connectionId, statement: "select ts, pedidos\nfrom pedidos_por_intervalo\norder by ts" }, true);
  await sleep(500);
  const views = await s.patch([
    { op: "add_node", ref: "v", kind: "live", x: x + 380, y: y - 40, w: 360, h: 220, view: { kind: "timeseries", spec: { time: "ts", value: "pedidos", label: "Pedidos" } } },
    { op: "add_edge", from: qn, to: "v" },
  ]);
  const v = (views.created as Record<string, string>).v;
  await s.think();
  const noted = await s.patch([
    { op: "add_node", ref: "n", x: x + 380, y: y + 220, text: "Los pedidos bajan de noche; revisar turnos." },
    { op: "add_edge", from: v, to: "n" },
  ]);
  const note = (noted.created as Record<string, string>).n;
  await s.think();
  await s.patch([{ op: "update_node", id: v, w: 480, h: 260 }]);
  await s.think(700);
  await s.patch([{ op: "update_node", id: v, view: { kind: "indicator", spec: { value: "pedidos", time: "ts", label: "Pedidos" } } }]);
  await s.think(600);
  await s.call("live_node_read", { boardId: s.board, nodeId: v });
  await s.think(700);
  await s.patch([{ op: "update_node", id: note, x: x + 900, y: y + 40 }, { op: "update_query", id: created.q, everySeconds: 60 }]);
  await d3Views(s, connectionId, x, y + 420);
  if (many) await burst(s, x, y + 1100);
  await warnBrokenViews(s);
  deps.presence.session(AGENT, { status: "done", app: "claude-code", text: null });
}

/** Logs live views whose spec names columns their query lacks, so the script never leaves a broken board. */
async function warnBrokenViews(s: Script) {
  const got = await s.call("board_get", { boardId: s.board });
  const nodes = Object.values((got.board as { nodes: Record<string, { id: string; kind: string }> }).nodes);
  const reads = await Promise.all(nodes.filter((x) => x.kind === "live").map((n) => s.call("live_node_read", { boardId: s.board, nodeId: n.id, limit: 1 })));
  for (const read of reads) {
    if (String(read.summary).includes("falta la columna")) console.warn("simulated agent left a broken view:", read.summary);
  }
}

/** A map and a state matrix on their own queries: created, configured and resized. */
async function d3Views(s: Script, connectionId: string, x: number, y: number) {
  await s.think();
  await s.call("board_focus", { boardId: s.board, region: { x, y, w: 1300, h: 600 }, note: "Agrego la flota en un mapa" });
  const fleet = "select unidad, lat, lon, velocidad, limite, estado, viaje, proveedor, ts\nfrom posiciones_flota";
  const sheet = "select modelo, anio, patente, conductor\nfrom fichas_unidad\nwhere unidad = :unidad";
  await s.call("query_run", { connectionId, statement: fleet }, true);
  await s.think(600);
  const made = await s.patch([
    { op: "add_query", ref: "q", connectionId, statement: fleet, title: "Flota", everySeconds: 10 },
    { op: "add_node", ref: "qn", kind: "query", x, y, queryId: "q" },
    { op: "add_node", ref: "m", kind: "live", x: x + 340, y, view: { kind: "map", spec: { key: "unidad", lat: "lat", lon: "lon", time: "ts", state: "estado", value: "velocidad", label: "Flota" } } },
    { op: "add_edge", from: "qn", to: "m" },
    { op: "add_query", ref: "f", connectionId, statement: sheet, title: "Ficha del vehículo", everySeconds: 300, parameters: [{ name: "unidad", type: "string", required: true, value: "V-1001" }] },
    { op: "add_node", ref: "fn", kind: "query", x, y: y + 120, queryId: "f" },
  ]);
  const ids = made.created as Record<string, string>;
  await s.think(900);
  const card = {
    label: "Flota en ruta",
    unit: "km/h",
    trail: 16,
    states: [{ value: "sin señal", state: "inactivo" }, { value: "detenido", state: "aviso" }],
    detail: { columns: ["viaje", "velocidad", "limite", "proveedor", "ts"], lookup: { query: ids.f, parameter: "unidad" } },
    actions: [{ label: "Copiar unidad", kind: "copy", text: "{unidad}" }],
  };
  await s.patch([{ op: "update_node", id: ids.m, w: 720, h: 460, view: { kind: "map", spec: card } }]);
  await s.think();
  const units = "select equipo, area, carga, estado\nfrom estado_equipos";
  const matrix = await s.patch([
    { op: "add_query", ref: "q", connectionId, statement: units, title: "Equipos", everySeconds: 10 },
    { op: "add_node", ref: "qn", kind: "query", x, y: y + 500, queryId: "q" },
    { op: "add_node", ref: "v", kind: "live", x: x + 340, y: y + 500, view: { kind: "matrix", spec: { key: "equipo", category: "area", state: "estado", value: "carga", label: "Equipos por área" } } },
    { op: "add_edge", from: "qn", to: "v" },
  ]);
  const v = (matrix.created as Record<string, string>).v;
  await s.think(800);
  await s.patch([{ op: "update_node", id: v, x: x + 1100, y, w: 520, h: 460 }]);
  await s.think(700);
  await s.call("live_node_read", { boardId: s.board, nodeId: ids.m });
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
