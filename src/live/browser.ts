// The browser build has no native side: this stand-in runs queries against
// the simulated server with the same rules as the native poller, without a cache.
import { DEFAULT_TIMEOUT_S } from "../board/document";
import { queryBody, valuesOf } from "../board/query";
import { localServer } from "../dashboard/server";
import { LOOKUP_TTL_MS, type LiveFailure, type LiveStatus, type LiveTransport, type LiveUpdate, type LookupAnswer, type WatchedQuery } from "./client";
import { onSeed } from "./seed";

const MIN_S = 10;
/** Runs at once on a connection without a pool size, as in the native poller. */
export const PER_CONNECTION = 2;

interface Entry {
  q: WatchedQuery;
  page: boolean;
  paused: boolean;
  failures: number;
  timer: number;
  last: number;
  state: LiveUpdate;
  hash: string;
}

function failureOf(e: unknown): { status: LiveStatus; error: LiveFailure } {
  const err = e as Error & { stage?: string; kind?: string; engineCode?: string };
  const stage = err.stage;
  let status: LiveStatus = "error";
  if (err.kind === "credential") status = "falta_credencial";
  else if (stage === "tcp" || stage === "dns") status = "sin_conexion";
  return { status, error: { at: new Date().toISOString(), kind: err.kind ?? "upstream", stage, message: err.message ?? String(e), ...(err.engineCode ? { engineCode: err.engineCode } : {}) } };
}

export function browserTransport(): LiveTransport {
  const entries = new Map<string, Entry>();
  const listeners = new Set<(u: LiveUpdate) => void>();
  const busy = new Map<string, number>();
  const sizes = new Map<string, number>();
  const line = new Map<string, (() => void)[]>();
  /** Keys with a run waiting or in progress, kept while the board drops and re-adds them. */
  const inflight = new Set<string>();
  const admit = (conn: string) => {
    const n = busy.get(conn) ?? 0;
    if (n >= (sizes.get(conn) ?? PER_CONNECTION)) return false;
    busy.set(conn, n + 1);
    return true;
  };
  /** Wakes waiters while the connection's current size has room; each one wakes with its slot taken. */
  const drain = (conn: string) => {
    const waiting = line.get(conn);
    while (waiting?.length && admit(conn)) waiting.shift()?.();
  };
  const learnSizes = () =>
    Promise.resolve()
      .then(() => localServer().listConnections())
      .then((all) => all.forEach((c) => sizes.set(c.id, Number(c.settings?.poolMaxConnections ?? PER_CONNECTION))))
      .then(() => [...line.keys()].forEach(drain))
      .catch(() => undefined);
  const emit = (u: LiveUpdate) => listeners.forEach((fn) => fn(u));
  const every = (e: Entry) => Math.max(MIN_S, e.q.everySeconds) * 1000 * Math.min(2 ** e.failures, 30);
  const update = (key: string, e: Entry, patch: Partial<LiveUpdate>, withReading = false) => {
    e.state = { ...e.state, ...patch };
    if (entries.get(key) === e) emit(withReading ? e.state : { ...e.state, reading: undefined });
  };

  const acquire = async (conn: string, onQueue: () => void) => {
    if (!admit(conn)) {
      onQueue();
      await new Promise<void>((go) => line.set(conn, [...(line.get(conn) ?? []), go]));
    }
    return () => {
      busy.set(conn, (busy.get(conn) ?? 1) - 1);
      drain(conn);
    };
  };
  const slot = (key: string, e: Entry) => acquire(e.q.connectionId, () => update(key, e, { queued: true }));
  const lookups = new Map<string, { at: number; answer: LookupAnswer }>();

  /** `manual` runs a paused or hidden query too. */
  const run = async (key: string, manual: boolean) => {
    const e = entries.get(key);
    if (!e || inflight.has(key)) return;
    inflight.add(key);
    const release = await slot(key, e);
    if (entries.get(key) !== e || (!manual && (!e.q.visible || !e.page || e.paused))) {
      release();
      inflight.delete(key);
      update(key, e, { queued: false });
      plan(key);
      return;
    }
    update(key, e, { queued: false, status: e.state.status, runningSince: new Date().toISOString() });
    let reading: LiveUpdate["reading"];
    let changed = false;
    try {
      const r = await localServer().runQuery(e.q.connectionId, queryBody(e.q), valuesOf(e.q), 5000, { timeoutSeconds: e.q.timeoutSeconds });
      const at = new Date().toISOString();
      const hash = JSON.stringify([r.columns, r.rows]);
      changed = hash !== e.hash;
      e.hash = hash;
      e.failures = 0;
      reading = { ...r, at };
      e.state = { ...e.state, status: "vivo", origin: "live", readingAt: at, error: undefined };
    } catch (err) {
      e.failures++;
      const f = failureOf(err);
      e.state = { ...e.state, status: f.status === "error" && e.state.reading ? "atrasado" : f.status, error: f.error };
    } finally {
      release();
      inflight.delete(key);
    }
    e.last = Date.now();
    e.state = { ...e.state, reading: reading ?? e.state.reading, runningSince: undefined, lastRunAt: new Date(e.last).toISOString(), nextRunAt: new Date(e.last + every(e)).toISOString() };
    if (entries.get(key) === e) emit(changed ? e.state : { ...e.state, reading: undefined });
    plan(key);
  };

  const plan = (key: string) => {
    const e = entries.get(key);
    if (!e) return;
    clearTimeout(e.timer);
    if (!e.q.visible || !e.page || e.paused) return;
    const wait = Math.max(0, e.last + every(e) - Date.now());
    e.timer = window.setTimeout(() => {
      run(key, false).catch((err: unknown) => console.error("Trama live", err));
    }, wait);
  };

  onSeed((key, r) => {
    const e = entries.get(key);
    if (!e) return;
    const at = new Date().toISOString();
    e.hash = JSON.stringify([r.columns, r.rows]);
    e.failures = 0;
    update(key, e, { status: "vivo", origin: "live", readingAt: at, error: undefined, reading: { ...r, at } }, true);
  });

  return {
    async watch(request) {
      await learnSizes();
      const fresh: LiveUpdate[] = [];
      const keys = new Set(request.queries.map((q) => q.key));
      for (const [key, e] of entries) {
        if (!keys.has(key)) {
          clearTimeout(e.timer);
          entries.delete(key);
        }
      }
      for (const q of request.queries) {
        const old = entries.get(q.key);
        const timeoutSeconds = q.timeoutSeconds ?? DEFAULT_TIMEOUT_S;
        if (old) {
          const seconds = Math.max(MIN_S, q.everySeconds);
          const moved = seconds !== old.state.everySeconds || q.paused !== old.paused || timeoutSeconds !== old.state.timeoutSeconds;
          Object.assign(old, { q, page: request.pageVisible, paused: q.paused });
          old.state = { ...old.state, paused: q.paused, everySeconds: seconds, timeoutSeconds };
          if (old.last) old.state.nextRunAt = new Date(old.last + every(old)).toISOString();
          if (moved) emit({ ...old.state, reading: undefined });
        } else {
          const state: LiveUpdate = { key: q.key, status: "cargando", paused: q.paused, everySeconds: Math.max(MIN_S, q.everySeconds), timeoutSeconds, origin: "none" };
          entries.set(q.key, { q, page: request.pageVisible, paused: q.paused, failures: 0, timer: 0, last: 0, state, hash: "" });
          fresh.push(state);
        }
        plan(q.key);
      }
      return fresh;
    },
    async refresh(key) {
      await run(key, true);
    },
    async read(key) {
      return entries.get(key)?.state ?? null;
    },
    async lookup(r, signal) {
      const q = r.query!;
      const values = { ...valuesOf(q), [r.parameter]: r.key };
      const id = JSON.stringify([q, values]);
      const hit = lookups.get(id);
      if (hit && Date.now() - hit.at < LOOKUP_TTL_MS) return hit.answer;
      await learnSizes();
      const release = await acquire(q.connectionId, () => {});
      try {
        if (signal.aborted) throw new DOMException("Lookup cancelled", "AbortError");
        const res = await localServer().runQuery(q.connectionId, queryBody(q), values, 1, { timeoutSeconds: q.timeoutSeconds });
        const answer: LookupAnswer = { columns: res.columns, row: res.rows[0] ?? null, at: new Date().toISOString() };
        lookups.set(id, { at: Date.now(), answer });
        return answer;
      } finally {
        release();
      }
    },
    async listen(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
