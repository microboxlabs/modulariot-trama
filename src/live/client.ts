import { isQueryNode, MAX_TIMEOUT_S, ORGANIZATION_SCOPED, queryKey, takesStatement, timeoutOf, type BoardDoc, type BoardQuery } from "../board/document";
import { isDefined } from "../board/query";
import { typeOf } from "../connections/registry";
import type { Connection } from "../dashboard/server";
import type { Reading, Row } from "./data";

/** `al_preparar`: only data preparation reads the query, because of its connection or because its nodes feed only preparation sources, so it never runs live. */
export type LiveStatus = "cargando" | "vivo" | "atrasado" | "sin_conexion" | "error" | "falta_credencial" | "falta_conexion" | "sin_definir" | "al_preparar";

export interface LiveFailure {
  at: string;
  kind: string;
  stage?: string;
  status?: number;
  engineCode?: string;
  message: string;
  detail?: string;
  /** 1-based character offset of the error in the statement, when the engine gives one. */
  position?: number;
}

/** Any run failure as the editor shows it: the runtime's shape, or a plain error from the browser build. */
export function toFailure(e: unknown): LiveFailure {
  const at = new Date().toISOString();
  if (e && typeof e === "object" && typeof (e as LiveFailure).message === "string") {
    const f = e as Partial<LiveFailure> & { message: string };
    return { at: f.at ?? at, kind: f.kind ?? "upstream", message: f.message, ...(f.stage ? { stage: f.stage } : {}), ...(f.status ? { status: f.status } : {}), ...(f.engineCode ? { engineCode: f.engineCode } : {}), ...(f.detail ? { detail: f.detail } : {}), ...(f.position ? { position: f.position } : {}) };
  }
  return { at, kind: "upstream", message: String(e) };
}

/** The whole failure as text, for the error box and its copy button. */
export function errorText(e: LiveFailure): string {
  const facts = [e.stage && `etapa ${e.stage}`, e.engineCode && `código ${e.engineCode}`, e.status && `HTTP ${e.status}`, `tipo ${e.kind}`].filter(Boolean).join(" · ");
  return [failureMessage(e), facts, e.detail, `a las ${new Date(e.at).toLocaleTimeString("es")}`].filter(Boolean).join("\n");
}

export const isTimeout = (e: LiveFailure | undefined) => e?.kind === "limit" && e.stage === "timeout";

/** The failure in words for the person, and what to do; a timeout says its limit and how to raise it. */
export function failureLines(e: LiveFailure, timeoutSeconds?: number): [string, string?] {
  if (!isTimeout(e)) return [e.message];
  const n = Number(/(?<!\d)(\d+) seconds/.exec(e.message)?.[1] ?? timeoutSeconds);
  const limit = Number.isFinite(n) ? `${n} s` : "el límite de tiempo";
  if (n >= MAX_TIMEOUT_S) return [`La consulta no terminó en ${limit}, el máximo`, "Acota la consulta o resume los datos en la base"];
  return [`La consulta no terminó en ${limit}`, `Sube el límite de tiempo en el nodo de consulta, hasta ${MAX_TIMEOUT_S} s`];
}

export function failureMessage(e: LiveFailure, timeoutSeconds?: number): string {
  const [what, todo] = failureLines(e, timeoutSeconds);
  return todo ? `${what}. ${todo}.` : what;
}

/** What the runtime sends for one query key. `reading` only comes when the rows changed. */
export interface LiveUpdate {
  key: string;
  status: LiveStatus;
  paused: boolean;
  everySeconds: number;
  /** `snapshot`: rows the author's desktop read, on a shared board. */
  origin: "live" | "cache" | "none" | "snapshot";
  reading?: Reading;
  readingAt?: string;
  lastRunAt?: string;
  nextRunAt?: string;
  error?: LiveFailure;
  timeoutSeconds?: number;
  /** Start of the run in progress. */
  runningSince?: string;
  /** Waiting for a free slot on its connection. */
  queued?: boolean;
}

export type QueryState = LiveUpdate;

/** How long a read waits for the first run of a query. */
export const FIRST_RUN_WAIT_MS = 15_000;

/** The query has rows, or its last run ended without them. */
const ran = (s: QueryState | null | undefined): boolean => !!s && (!!s.reading || (s.status !== "cargando" && !s.runningSince && !s.queued));

/** A run shows its elapsed time once it passes this many seconds. */
const SHOW_RUN_S = 3;

/** Seconds the run in progress has taken, once it is long enough to show. */
export function runningFor(s: QueryState | undefined, now = Date.now()): number | null {
  if (!s?.runningSince) return null;
  const secs = Math.floor((now - Date.parse(s.runningSince)) / 1000);
  return secs >= SHOW_RUN_S ? secs : null;
}

/** "Consultando… 14 s", "En cola…", or null when nothing worth showing is in progress. */
export function runText(s: QueryState | undefined, now = Date.now()): string | null {
  if (s?.queued) return "En cola…";
  const secs = runningFor(s, now);
  return secs === null ? null : `Consultando… ${secs} s`;
}

export interface WatchedQuery extends Pick<BoardQuery, "connectionId" | "kind" | "statement" | "path" | "rows" | "paging" | "parameters" | "title"> {
  key: string;
  everySeconds: number;
  timeoutSeconds: number;
  visible: boolean;
  paused: boolean;
}

export interface WatchRequest {
  board: { id: string; title: string };
  pageVisible: boolean;
  queries: WatchedQuery[];
}

/**
 * A one-off run of a board query with one parameter bound to a unit's key, for a map's detail card.
 * On this computer the query travels with the request; on a shared board the server finds it from `nodeId`.
 */
export interface LookupRequest {
  board: { id: string; title: string };
  nodeId: string;
  key: string;
  parameter: string;
  query?: Omit<WatchedQuery, "key" | "everySeconds" | "visible" | "paused">;
}

/** The lookup's columns and first row; `row` is null when the query returned none. */
export interface LookupAnswer {
  columns: string[];
  row: Row | null;
  at: string;
}

/** How the webview reaches a query runtime: the native poller, or a stand-in in the browser build. */
export interface LiveTransport {
  watch(request: WatchRequest): Promise<LiveUpdate[]>;
  refresh(key: string): Promise<void>;
  read(key: string): Promise<LiveUpdate | null>;
  listen(fn: (u: LiveUpdate) => void): Promise<() => void>;
  lookup?(request: LookupRequest, signal: AbortSignal): Promise<LookupAnswer>;
}

/** Lookup answers are reused this long for the same query and key, as the runtime does. */
export const LOOKUP_TTL_MS = 30_000;

export { queryKey };

/** A live state turns late once it misses two and a half intervals. */
export function shownStatus(s: QueryState | undefined, now = Date.now()): LiveStatus {
  if (!s) return "cargando";
  if (s.status === "vivo" && s.origin !== "snapshot" && s.readingAt && now - Date.parse(s.readingAt) > (s.everySeconds * 2.5 + 5) * 1000) return "atrasado";
  return s.status;
}

export const STATUS_LABEL: Record<LiveStatus, string> = {
  cargando: "Cargando",
  vivo: "En vivo",
  atrasado: "Atrasado",
  sin_conexion: "Sin conexión",
  error: "Error",
  falta_credencial: "Falta la credencial",
  falta_conexion: "Falta la conexión",
  sin_definir: "Sin definir",
  al_preparar: "Se lee al preparar los datos",
};

/** Statuses of a query that does not run here, which are neither a problem nor live. */
export const isIdle = (s: LiveStatus) => s === "sin_definir" || s === "al_preparar";

/** One line for a whole board: paused, failing, late, loading or live; null without queries. */
/** Queries whose every node feeds preparation sources and nothing else. */
export function preparedQueries(doc: BoardDoc): Set<string> {
  const targets = new Map<string, string[]>();
  for (const e of Object.values(doc.edges)) targets.set(e.from, [...(targets.get(e.from) ?? []), e.to]);
  const prepared = new Set<string>();
  const live = new Set<string>();
  for (const n of Object.values(doc.nodes)) {
    if (!isQueryNode(n)) continue;
    const to = targets.get(n.id) ?? [];
    (to.length && to.every((id) => doc.nodes[id]?.kind === "source") ? prepared : live).add(n.queryId);
  }
  for (const id of live) prepared.delete(id);
  return prepared;
}

export function boardStatus(queries: readonly { status: LiveStatus; paused: boolean }[]): { label: string; tone: "ok" | "bad" | "idle" } | null {
  const running = queries.filter((q) => !q.paused && !isIdle(q.status));
  if (!queries.length) return null;
  if (!running.length) return { label: queries.some((q) => q.paused) ? "En pausa" : "Sin definir", tone: "idle" };
  const failing = running.filter((q) => q.status !== "vivo" && q.status !== "atrasado" && q.status !== "cargando").length;
  if (failing) return { label: failing === 1 ? "1 consulta con problemas" : `${failing} consultas con problemas`, tone: "bad" };
  if (running.some((q) => q.status === "atrasado")) return { label: "Atrasado", tone: "bad" };
  if (running.some((q) => q.status === "cargando")) return { label: "Cargando", tone: "idle" };
  return { label: "En vivo", tone: "ok" };
}

const SYNC_MS = 150;

/** Keeps the runtime watching the open board's queries and holds their latest state. */
const textOf = (q: BoardQuery) =>
  takesStatement(q.kind) ? { statement: q.statement } : { path: q.path, ...(q.rows ? { rows: q.rows } : {}), ...(q.paging ? { paging: q.paging } : {}) };

function lookupQuery(q: BoardQuery): NonNullable<LookupRequest["query"]> {
  return { connectionId: q.connectionId, kind: q.kind, ...textOf(q), parameters: q.parameters, ...(q.title ? { title: q.title } : {}), timeoutSeconds: timeoutOf(q) };
}

export class LiveClient {
  private readonly states = new Map<string, QueryState>();
  private readonly firstRuns = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private doc: BoardDoc | null = null;
  private prepared: { doc: BoardDoc; ids: Set<string> } | null = null;
  private visible = new Set<string>();
  private known: Connection[] | null = null;
  private loading: Promise<void> | null = null;
  private pageVisible = typeof document === "undefined" || document.visibilityState !== "hidden";
  private timer = 0;
  private lastRequest = "";
  private off: () => void = () => {};
  private readonly onPage = () => {
    this.pageVisible = document.visibilityState !== "hidden";
    this.schedule();
  };
  private readonly onFocus = () => void this.reloadConnections();
  private readonly lookups = new Map<string, { at: number; answer: Promise<LookupAnswer> }>();
  /** Bumped on every change, so a renderer can tell when to rebuild. */
  version = 0;

  private constructor(
    private readonly transport: LiveTransport,
    private readonly loadConnections: () => Promise<Connection[]>,
    private readonly remote: boolean,
    private onRows: ((connectionType: string) => void) | undefined,
    private readonly project: string | null,
  ) {}

  /**
   * A client listening to the transport's updates, page visibility, and window focus to reload the connections.
   * `remote`: a shared board whose queries run on the sharing server, keyed by query id, with no statement here.
   * `onRows`: called once, the first time a run on one of this computer's connections returns rows.
   * `project`: the open project, whose tables the project connection reads.
   */
  static create(transport: LiveTransport, loadConnections: () => Promise<Connection[]>, { remote = false, onRows, project = null }: { remote?: boolean; onRows?: (connectionType: string) => void; project?: string | null } = {}): LiveClient {
    const client = new LiveClient(transport, loadConnections, remote, onRows, project);
    void transport.listen((u) => client.apply(u)).then((off) => (client.off = off));
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", client.onPage);
    if (typeof window !== "undefined") window.addEventListener("focus", client.onFocus);
    void client.reloadConnections();
    return client;
  }

  dispose() {
    this.off();
    clearTimeout(this.timer);
    if (typeof document !== "undefined") document.removeEventListener("visibilitychange", this.onPage);
    if (typeof window !== "undefined") window.removeEventListener("focus", this.onFocus);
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

  /** The connections of this computer; null until the first load. */
  get connections(): Connection[] | null {
    return this.known;
  }

  /** Reads the connection list again, for example after Conexiones changed it. */
  reloadConnections(): Promise<void> {
    this.loading ??= this.loadConnections()
      .then(
        (list) => {
          this.known = list;
          this.changed();
          this.schedule();
        },
        (e) => console.error("connections", e),
      )
      .finally(() => (this.loading = null));
    return this.loading;
  }

  /** The active organisation of the ModularIoT connection, as the runtime reports it. */
  get organization(): string | null {
    return this.known?.find((c) => c.id === ORGANIZATION_SCOPED)?.session?.organization ?? null;
  }

  /** The runtime's key of `q`: its text, and the organisation or project its connection reads. */
  keyOf(q: Pick<BoardQuery, "connectionId" | "kind" | "statement" | "path" | "parameters"> & Partial<BoardQuery>): string {
    return queryKey(q, this.organization, this.project);
  }

  /** Query ids with a node of theirs in the viewport. */
  setVisible(queryIds: Iterable<string>) {
    const next = new Set(queryIds);
    if (next.size === this.visible.size && [...next].every((id) => this.visible.has(id))) return;
    this.visible = next;
    this.schedule();
  }

  /** The state of a query: the runtime's, or why it does not run. */
  state(queryId: string | undefined): QueryState | undefined {
    const q = queryId ? this.doc?.queries[queryId] : undefined;
    if (!q) return undefined;
    if (this.remote) return this.states.get(queryId!);
    const key = this.keyOf(q);
    const idle = (status: LiveStatus): QueryState => ({ key, status, paused: !!q.paused, everySeconds: q.refresh.everySeconds, timeoutSeconds: timeoutOf(q), origin: "none" });
    if (!isDefined(q)) return idle("sin_definir");
    if (this.known && !this.known.some((c) => c.id === q.connectionId)) return idle("falta_conexion");
    if (this.preparationOnly(q.connectionId) || this.feedsPreparation(queryId!)) return idle("al_preparar");
    const s = this.states.get(key);
    return s && { ...s, paused: !!q.paused };
  }

  refresh(queryId: string) {
    const q = this.doc?.queries[queryId];
    if (q) void this.transport.refresh(this.remote ? queryId : this.keyOf(q));
  }

  /** Latest state of a query of any board: this board's memory first, then the runtime and its cache. */
  async read(q: BoardQuery): Promise<QueryState | null> {
    if (this.remote) return null;
    const key = this.keyOf(q);
    const mine = this.states.get(key);
    if (mine?.reading) return mine;
    return (await this.transport.read(key)) ?? mine ?? null;
  }

  /**
   * `read` for a reader that cannot bring a node into view: a query of this board that never ran runs
   * once, as Refresh does, and the answer waits for that run up to `waitMs`. A paused query does not run.
   */
  async readOrRun(q: BoardQuery, waitMs = FIRST_RUN_WAIT_MS): Promise<QueryState | null> {
    const first = await this.read(q);
    const key = this.keyOf(q);
    if (this.remote || q.paused || ran(first) || !this.wanted().has(key)) return first;
    let run = this.firstRuns.get(key);
    if (!run) {
      run = this.firstRun(key, waitMs).finally(() => this.firstRuns.delete(key));
      this.firstRuns.set(key, run);
    }
    await run;
    return this.read(q);
  }

  private async firstRun(key: string, waitMs: number): Promise<void> {
    clearTimeout(this.timer);
    await this.sync();
    const now = this.states.get(key);
    if (ran(now)) return;
    if (!now?.runningSince && !now?.queued) await this.transport.refresh(key);
    await new Promise<void>((resolve) => {
      const finish = () => {
        off();
        clearTimeout(timer);
        resolve();
      };
      const off = this.subscribe(() => {
        if (ran(this.states.get(key))) finish();
      });
      const timer = setTimeout(finish, waitMs);
    });
  }

  /**
   * Runs query `queryId` once with `parameter` bound to `key`, for the detail card of map node `nodeId`.
   * The stored query and its values do not change. Aborting `signal` cancels the run when no other card waits for it.
   */
  lookup(queryId: string, parameter: string, nodeId: string, key: string, signal: AbortSignal): Promise<LookupAnswer> {
    const doc = this.doc;
    const q = doc?.queries[queryId];
    if (!doc || !q) return Promise.reject(new Error("La consulta de detalle ya no está en la pizarra."));
    if (!this.transport.lookup) return Promise.reject(new Error("Esta pizarra no puede consultar el detalle."));
    if (!this.remote && !q.parameters.some((p) => p.name === parameter)) return Promise.reject(new Error(`La consulta de detalle no tiene el parámetro «${parameter}».`));
    const id = this.remote ? `${nodeId}\u0000${key}` : `${this.keyOf(q)}\u0000${parameter}\u0000${key}`;
    const now = Date.now();
    this.dropOldLookups(now);
    const hit = this.lookups.get(id);
    if (hit) return hit.answer;
    const request: LookupRequest = {
      board: { id: doc.id, title: doc.title },
      nodeId,
      key,
      parameter,
      ...(this.remote ? {} : { query: lookupQuery(q) }),
    };
    const answer = this.transport.lookup(request, signal);
    this.lookups.set(id, { at: now, answer });
    answer.catch(() => this.lookups.delete(id));
    return answer;
  }

  private dropOldLookups(now: number) {
    for (const [k, v] of this.lookups) if (now - v.at > LOOKUP_TTL_MS) this.lookups.delete(k);
  }

  private changed() {
    this.version++;
    for (const fn of this.listeners) fn();
  }

  private apply(u: LiveUpdate) {
    const prev = this.states.get(u.key);
    if (!prev && !this.wanted().has(u.key)) return;
    const reading = u.reading ?? prev?.reading;
    this.states.set(u.key, { ...u, reading });
    this.reportRows(u, reading);
    this.changed();
  }

  private reportRows(u: LiveUpdate, reading = u.reading) {
    if (!this.onRows || this.remote || u.origin !== "live" || !reading?.rows.length) return;
    const id = this.wanted().get(u.key)?.connectionId;
    const type = this.known?.find((c) => c.id === id)?.type;
    if (!type) return;
    const report = this.onRows;
    this.onRows = undefined;
    report(type);
  }

  /** A run's first event can arrive before the answer to watch; that newer state stays and takes the rows. */
  private applyFresh(u: LiveUpdate) {
    const cur = this.states.get(u.key);
    if (!cur) return this.apply(u);
    if (cur.reading || !u.reading) return;
    this.states.set(u.key, { ...cur, reading: u.reading, readingAt: cur.readingAt ?? u.readingAt, origin: cur.origin === "none" ? u.origin : cur.origin });
    this.reportRows(u);
    this.changed();
  }

  private feedsPreparation(queryId: string): boolean {
    const doc = this.doc;
    if (!doc) return false;
    if (this.prepared?.doc !== doc) this.prepared = { doc, ids: preparedQueries(doc) };
    return this.prepared.ids.has(queryId);
  }

  /** The connection's type is read only by data preparation. */
  private preparationOnly(connectionId: string): boolean {
    const type = this.known?.find((c) => c.id === connectionId)?.type;
    return !!type && !!typeOf(type).preparationOnly;
  }

  /** Defined queries of query nodes on a connection of this computer that runs them live. */
  private wanted(): Map<string, WatchedQuery> {
    const doc = this.doc;
    const known = this.known;
    if (doc && this.remote) return this.wantedRemote(doc);
    if (!doc || !known) return new Map();
    return this.wantedLocal(doc, known);
  }

  private wantedRemote(doc: BoardDoc): Map<string, WatchedQuery> {
    const out = new Map<string, WatchedQuery>();
    for (const n of Object.values(doc.nodes)) {
      const q = isQueryNode(n) ? doc.queries[n.queryId] : undefined;
      if (!q || !isQueryNode(n)) continue;
      const old = out.get(n.queryId);
      out.set(n.queryId, { key: n.queryId, connectionId: "", kind: q.kind, parameters: [], everySeconds: q.refresh.everySeconds, timeoutSeconds: timeoutOf(q), visible: this.visible.has(n.queryId) || !!old?.visible, paused: !!q.paused });
    }
    return out;
  }

  private wantedLocal(doc: BoardDoc, known: readonly Connection[]): Map<string, WatchedQuery> {
    const out = new Map<string, WatchedQuery>();
    for (const n of Object.values(doc.nodes)) {
      const q = isQueryNode(n) ? doc.queries[n.queryId] : undefined;
      if (!isDefined(q) || !known.some((c) => c.id === q.connectionId) || this.preparationOnly(q.connectionId) || this.feedsPreparation(n.queryId!)) continue;
      const key = this.keyOf(q);
      const old = out.get(key);
      out.set(key, {
        key,
        connectionId: q.connectionId,
        kind: q.kind,
        ...textOf(q),
        parameters: q.parameters,
        ...(q.title ? { title: q.title } : {}),
        everySeconds: Math.min(old?.everySeconds ?? Infinity, q.refresh.everySeconds),
        timeoutSeconds: Math.max(old?.timeoutSeconds ?? 0, timeoutOf(q)),
        visible: this.visible.has(n.queryId!) || !!old?.visible,
        paused: !!q.paused && (old?.paused ?? true),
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
      for (const u of fresh) this.applyFresh(u);
    } catch (e) {
      console.error("live_watch", e);
      this.lastRequest = "";
    }
    if (pruned) this.changed();
  }
}
