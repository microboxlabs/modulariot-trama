import { isLive, type BoardDoc, type BoardQuery } from "../board/document";
import { browserTransport } from "./browser";
import type { Reading } from "./data";

export type LiveStatus = "cargando" | "vivo" | "atrasado" | "sin_conexion" | "error" | "falta_credencial";

export interface LiveFailure {
  at: string;
  kind: string;
  stage?: string;
  status?: number;
  engineCode?: string;
  message: string;
  detail?: string;
}

/** What the runtime sends for one query key. `reading` only comes when the rows changed. */
export interface LiveUpdate {
  key: string;
  status: LiveStatus;
  paused: boolean;
  everySeconds: number;
  origin: "live" | "cache" | "none";
  reading?: Reading;
  readingAt?: string;
  lastRunAt?: string;
  nextRunAt?: string;
  error?: LiveFailure;
}

export type QueryState = LiveUpdate;

export interface WatchedQuery {
  key: string;
  connectionId: string;
  operationId: string;
  parameters: BoardQuery["parameters"];
  everySeconds: number;
  visible: boolean;
}

export interface WatchRequest {
  board: { id: string; title: string };
  pageVisible: boolean;
  queries: WatchedQuery[];
}

/** How the webview reaches a query runtime: the native poller, or a stand-in in the browser build. */
export interface LiveTransport {
  watch(request: WatchRequest): Promise<LiveUpdate[]>;
  refresh(key: string): Promise<void>;
  pause(key: string, paused: boolean): Promise<void>;
  read(key: string): Promise<LiveUpdate | null>;
  listen(fn: (u: LiveUpdate) => void): Promise<() => void>;
}

/** Same reference, same key: nodes and boards that read the same rows share one run. */
export function queryKey(q: Pick<BoardQuery, "connectionId" | "operationId" | "parameters">): string {
  const params = Object.keys(q.parameters).sort().map((k) => [k, q.parameters[k]]);
  return JSON.stringify([q.connectionId, q.operationId, params]);
}

/** A live state turns late once it misses two and a half intervals. */
export function shownStatus(s: QueryState | undefined, now = Date.now()): LiveStatus {
  if (!s) return "cargando";
  if (s.status === "vivo" && s.readingAt && now - Date.parse(s.readingAt) > (s.everySeconds * 2.5 + 5) * 1000) return "atrasado";
  return s.status;
}

export const STATUS_LABEL: Record<LiveStatus, string> = {
  cargando: "Cargando",
  vivo: "En vivo",
  atrasado: "Atrasado",
  sin_conexion: "Sin conexión",
  error: "Error",
  falta_credencial: "Falta la credencial",
};

const SYNC_MS = 150;

/** Keeps the runtime watching the open board's queries and holds their latest state. */
export class LiveClient {
  private states = new Map<string, QueryState>();
  private listeners = new Set<() => void>();
  private doc: BoardDoc | null = null;
  private visible = new Set<string>();
  private pageVisible = typeof document === "undefined" || document.visibilityState !== "hidden";
  private timer = 0;
  private lastRequest = "";
  private off: () => void = () => {};
  private onPage = () => {
    this.pageVisible = document.visibilityState !== "hidden";
    this.schedule();
  };
  /** Bumped on every change, so a renderer can tell when to rebuild. */
  version = 0;

  constructor(private transport: LiveTransport) {
    void transport.listen((u) => this.apply(u)).then((off) => (this.off = off));
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onPage);
  }

  dispose() {
    this.off();
    clearTimeout(this.timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onPage);
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };

  setDoc(doc: BoardDoc | null) {
    if (doc === this.doc) return;
    this.doc = doc;
    this.schedule();
  }

  /** Query ids with at least one node in the viewport. */
  setVisible(queryIds: Iterable<string>) {
    const next = new Set(queryIds);
    if (next.size === this.visible.size && [...next].every((id) => this.visible.has(id))) return;
    this.visible = next;
    this.schedule();
  }

  state(queryId: string | undefined): QueryState | undefined {
    const q = queryId ? this.doc?.queries[queryId] : undefined;
    return q ? this.states.get(queryKey(q)) : undefined;
  }

  refresh(queryId: string) {
    const q = this.doc?.queries[queryId];
    if (q) void this.transport.refresh(queryKey(q));
  }

  pause(queryId: string, paused: boolean) {
    const q = this.doc?.queries[queryId];
    if (q) void this.transport.pause(queryKey(q), paused);
  }

  /** Latest state of a query of any board: this board's memory first, then the runtime and its cache. */
  async read(q: BoardQuery): Promise<QueryState | null> {
    const key = queryKey(q);
    const mine = this.states.get(key);
    if (mine?.reading) return mine;
    return (await this.transport.read(key)) ?? mine ?? null;
  }

  private apply(u: LiveUpdate) {
    const prev = this.states.get(u.key);
    if (!prev && !this.wanted().has(u.key)) return;
    this.states.set(u.key, { ...u, reading: u.reading ?? prev?.reading });
    this.version++;
    for (const fn of this.listeners) fn();
  }

  private wanted(): Map<string, WatchedQuery> {
    const out = new Map<string, WatchedQuery>();
    const doc = this.doc;
    if (!doc) return out;
    const shown = new Set(Object.values(doc.nodes).filter(isLive).map((n) => n.queryId));
    for (const [id, q] of Object.entries(doc.queries)) {
      if (!shown.has(id)) continue;
      const key = queryKey(q);
      const visible = this.visible.has(id);
      const old = out.get(key);
      out.set(key, {
        key,
        connectionId: q.connectionId,
        operationId: q.operationId,
        parameters: q.parameters,
        everySeconds: Math.min(old?.everySeconds ?? Infinity, q.refresh.everySeconds),
        visible: visible || !!old?.visible,
      });
    }
    return out;
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.sync(), SYNC_MS) as unknown as number;
  }

  private async sync() {
    const doc = this.doc;
    const queries = [...this.wanted().values()];
    const request: WatchRequest = { board: { id: doc?.id ?? "", title: doc?.title ?? "" }, pageVisible: this.pageVisible, queries };
    const text = JSON.stringify(request);
    if (text === this.lastRequest) return;
    this.lastRequest = text;
    const keys = new Set(queries.map((q) => q.key));
    let pruned = false;
    for (const key of this.states.keys()) {
      if (!keys.has(key)) {
        this.states.delete(key);
        pruned = true;
      }
    }
    try {
      const fresh = await this.transport.watch(request);
      for (const u of fresh) this.apply(u);
    } catch (e) {
      console.error("live_watch", e);
      this.lastRequest = "";
    }
    if (pruned) {
      this.version++;
      for (const fn of this.listeners) fn();
    }
  }
}

function nativeTransport(): LiveTransport {
  const call = async <T>(cmd: string, args: Record<string, unknown>) => (await import("@tauri-apps/api/core")).invoke<T>(cmd, args);
  return {
    watch: (request) => call("live_watch", { request }),
    refresh: (key) => call("live_refresh", { key }),
    pause: (key, paused) => call("live_pause", { key, paused }),
    read: (key) => call("live_read", { key }),
    async listen(fn) {
      const { listen } = await import("@tauri-apps/api/event");
      return listen<LiveUpdate>("live-update", (e) => fn(e.payload));
    },
  };
}

export const createTransport = (desktop: boolean): LiveTransport => (desktop ? nativeTransport() : browserTransport());
