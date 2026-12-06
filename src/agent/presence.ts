import { appForAgent, type AppId } from "../ai/apps";
import { isQueryNode, queryText, type BoardDoc, type Rect } from "../board/document";
import { agentName } from "../mcp/activity";
import type { SessionState } from "../session/session";
import { nodeName } from "./playback";

export type PresenceState = "idle" | "thinking" | "reading" | "editing";
export type Target = { nodes: string[] } | { region: Rect } | null;

/** One agent on the board. Lives only in memory: never in the document or in undo. */
export interface Presence {
  key: string;
  agent: string;
  app: AppId | null;
  state: PresenceState;
  label: string;
  target: Target;
  boardId: string | null;
  /** Last activity, ms. */
  at: number;
  /** Bumped on every change, so the view can tell a new target from the same one. */
  seq: number;
  /** The latest change is a read of the target: the view sweeps it. */
  scan: boolean;
  calls: number;
}

/** What the native side sends around each tool call (src-tauri/src/mcp/presence.rs). */
export interface PresenceEvent {
  id: number;
  phase: "start" | "end";
  tool: string;
  client: string;
  boardId?: string;
  nodeIds?: string[];
  edgeIds?: string[];
  ops?: string[];
  connectionId?: string;
  text?: string;
  note?: string;
  region?: Rect;
  ok?: boolean;
  error?: string;
}

export interface HistoryEntry {
  id: number;
  at: number;
  agent: string;
  app: AppId | null;
  text: string;
  boardId: string;
  ids: string[];
}

export const SETTLE_MS = 1200;
export const GONE_MS = 20_000;
const MAX_HISTORY = 20;

type Start = Pick<Presence, "state" | "label" | "target" | "scan">;

const READS: Record<string, string> = {
  board_list: "mirando las pizarras",
  board_get: "leyendo la pizarra",
  board_snapshot: "revisando cómo quedó",
  board_open: "abriendo una pizarra",
  board_share_status: "revisando si está compartida",
  board_export: "exportando una imagen",
  story_get: "leyendo lo encontrado",
  story_export: "preparando un documento",
  connection_types: "mirando las conexiones",
  credential_list: "mirando las credenciales",
  connection_list: "mirando las conexiones",
  connection_test: "probando la conexión",
  connection_open: "abriendo una conexión",
  operation_list: "mirando las operaciones",
  operation_run: "ejecutando una operación",
};

const EDITS: Record<string, string> = {
  board_patch: "editando",
  board_create: "creando una pizarra",
  board_delete: "eliminando una pizarra",
  connection_create: "creando una conexión",
  operation_save: "guardando una operación",
};

/** Query nodes of the board that run `text` on `connectionId`; any on that connection when no text matches. */
function queryNodesFor(doc: BoardDoc | null, connectionId: string | undefined, text?: string): string[] {
  if (!doc || !connectionId) return [];
  const on = Object.values(doc.nodes).filter(isQueryNode).filter((n) => doc.queries[n.queryId]?.connectionId === connectionId);
  const exact = text === undefined ? [] : on.filter((n) => queryText(doc.queries[n.queryId]).trim() === text.trim());
  return (exact.length ? exact : on).slice(0, 1).map((n) => n.id);
}

function nodesOn(doc: BoardDoc | null, ids: string[] | undefined): Target {
  const known = (ids ?? []).filter((id) => doc?.nodes[id]);
  return known.length ? { nodes: known } : null;
}

/** State, label and target an agent gets when one of its calls starts. */
export function onStart(e: PresenceEvent, doc: BoardDoc | null): Start {
  const board = doc && (!e.boardId || e.boardId === doc.id) ? doc : null;
  switch (e.tool) {
    case "live_node_read": {
      const n = board?.nodes[e.nodeIds?.[0] ?? ""];
      return { state: "reading", label: n ? `leyendo «${nodeName(board!, n)}»` : "leyendo un nodo", target: nodesOn(board, e.nodeIds), scan: true };
    }
    case "query_run": {
      const ids = queryNodesFor(board ?? doc, e.connectionId, e.text);
      return { state: "reading", label: "ejecutando consulta", target: ids.length ? { nodes: ids } : null, scan: true };
    }
    case "connection_schema": {
      const ids = queryNodesFor(board ?? doc, e.connectionId);
      return { state: "reading", label: "leyendo el esquema", target: ids.length ? { nodes: ids } : null, scan: false };
    }
    case "board_focus": {
      const target = e.region ? { region: e.region } : nodesOn(board, e.nodeIds);
      return { state: "reading", label: e.note?.trim() || "mirando aquí", target, scan: false };
    }
    case "board_patch":
      return { state: "editing", label: "editando", target: nodesOn(board, e.nodeIds), scan: false };
    default:
      if (EDITS[e.tool]) return { state: "editing", label: EDITS[e.tool], target: null, scan: false };
      return { state: "reading", label: READS[e.tool] ?? "trabajando", target: null, scan: false };
  }
}

/** Label for an in-Trama session between tool calls, from its hooks. */
export function sessionLabel(s: SessionState): { state: PresenceState; label: string } | null {
  if (s.status === "working") {
    const tool = s.tool?.replace(/^mcp__trama__/, "") ?? null;
    if (tool === "board_patch") return { state: "thinking", label: "preparando un cambio" };
    if (tool && tool !== s.tool) return { state: "thinking", label: READS[tool] ?? EDITS[tool] ?? "pensando" };
    return { state: "thinking", label: "pensando" };
  }
  if (s.status === "starting") return { state: "thinking", label: "iniciando" };
  if (s.status === "waiting") return { state: "idle", label: s.reason === "permission" ? "espera tu permiso" : "espera tu respuesta" };
  return null;
}

/** Every agent that is on the board now, and the last things they did. */
export class PresenceHub {
  private readonly map = new Map<string, Presence>();
  private log: HistoryEntry[] = [];
  private readonly listeners = new Set<() => void>();
  private snapshot: Presence[] = [];
  private timer = 0;
  private seq = 0;
  private readonly playing = new Map<string, number>();

  constructor(
    private readonly doc: () => BoardDoc | null,
    private readonly clock: () => number = Date.now,
  ) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  list = () => this.snapshot;
  history = () => this.log;
  get = (key: string) => this.map.get(key);

  event(e: PresenceEvent) {
    const agent = agentName(e.client);
    const p = this.presence(agent);
    if (e.boardId) p.boardId = e.boardId;
    if (e.phase === "start") {
      p.calls++;
      Object.assign(p, onStart(e, this.doc()));
    } else {
      p.calls = Math.max(0, p.calls - 1);
      p.scan = false;
      if (e.ok === false) p.label = e.tool === "board_patch" ? "no se aplicó el cambio" : "no pudo terminar";
    }
    this.touch(p);
  }

  /** An in-Trama session reported what it does through hooks. */
  session(agent: string, s: SessionState) {
    const next = sessionLabel(s);
    const p = this.map.get(agent);
    if (!next) {
      if (p?.state === "thinking") {
        p.state = "idle";
        this.touch(p);
      }
      return;
    }
    if (next.state === "thinking" && !p) return this.touch(Object.assign(this.presence(agent), next, { scan: false }));
    if (!p || p.calls > 0 || this.isPlaying(agent)) return;
    Object.assign(p, next, { scan: false });
    this.touch(p);
  }

  /** The view plays a step of a patch: the label follows it. */
  step(agent: string, label: string, target: Target, until: number) {
    const p = this.presence(agent);
    this.playing.set(agent, until);
    Object.assign(p, { state: "editing", label, target, scan: false });
    this.touch(p);
  }

  record(entry: Omit<HistoryEntry, "id" | "at" | "app">) {
    this.log = [{ ...entry, id: ++this.seq, at: this.clock(), app: appForAgent(entry.agent) }, ...this.log].slice(0, MAX_HISTORY);
    this.emit();
  }

  private isPlaying(agent: string) {
    return (this.playing.get(agent) ?? 0) > this.clock();
  }

  private presence(agent: string): Presence {
    let p = this.map.get(agent);
    if (!p) {
      p = { key: agent, agent, app: appForAgent(agent), state: "idle", label: "", target: null, boardId: this.doc()?.id ?? null, at: 0, seq: 0, scan: false, calls: 0 };
      this.map.set(agent, p);
    }
    return p;
  }

  private touch(p: Presence) {
    p.at = this.clock();
    p.seq = ++this.seq;
    this.emit();
  }

  /** Settles busy agents to idle and removes the ones that have been quiet for a while. */
  tick() {
    const now = this.clock();
    let changed = false;
    for (const p of this.map.values()) {
      const quiet = now - p.at;
      if (p.calls === 0 && !this.isPlaying(p.key) && (p.state === "reading" || p.state === "editing") && quiet >= SETTLE_MS) {
        p.state = "idle";
        p.scan = false;
        p.seq = ++this.seq;
        changed = true;
      }
      if (p.state === "idle" && quiet >= GONE_MS) {
        this.map.delete(p.key);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = 0;
    if (!this.map.size) return;
    const now = this.clock();
    let next = Infinity;
    for (const p of this.map.values()) {
      const settle = Math.max(p.at + SETTLE_MS, this.playing.get(p.key) ?? 0);
      if (p.state === "reading" || p.state === "editing") next = Math.min(next, settle);
      else if (p.state === "idle") next = Math.min(next, p.at + GONE_MS);
    }
    if (next === Infinity) return;
    this.timer = window.setTimeout(() => {
      this.tick();
      this.schedule();
    }, Math.max(50, next - now));
  }

  private emit() {
    this.snapshot = [...this.map.values()].map((p) => ({ ...p }));
    if (typeof window !== "undefined") this.schedule();
    for (const fn of this.listeners) fn();
  }

  dispose() {
    clearTimeout(this.timer);
    this.listeners.clear();
  }
}

/** Feeds the hub with the native side's events; desktop only. */
export async function listenForPresence(hub: PresenceHub): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen<PresenceEvent>("agent-presence", (e) => hub.event(e.payload));
}
