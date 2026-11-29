// The browser build has no native side: this stand-in runs queries against
// the simulated server with the same rules as the native poller, without a cache.
import { queryBody, valuesOf } from "../board/query";
import { localServer } from "../dashboard/server";
import type { LiveFailure, LiveStatus, LiveTransport, LiveUpdate, WatchedQuery } from "./client";

const MIN_S = 10;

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
  const err = e as Error & { stage?: string; kind?: string };
  const stage = err.stage;
  let status: LiveStatus = "error";
  if (err.kind === "credential") status = "falta_credencial";
  else if (stage === "tcp" || stage === "dns") status = "sin_conexion";
  return { status, error: { at: new Date().toISOString(), kind: err.kind ?? "upstream", stage, message: err.message ?? String(e) } };
}

export function browserTransport(): LiveTransport {
  const entries = new Map<string, Entry>();
  const listeners = new Set<(u: LiveUpdate) => void>();
  const emit = (u: LiveUpdate) => listeners.forEach((fn) => fn(u));
  const every = (e: Entry) => Math.max(MIN_S, e.q.everySeconds) * 1000 * Math.min(2 ** e.failures, 30);

  const run = async (key: string) => {
    const e = entries.get(key);
    if (!e) return;
    if (!e.state.reading && e.state.status !== "cargando") {
      e.state = { ...e.state, status: "cargando" };
      emit(e.state);
    }
    let next: LiveUpdate;
    try {
      const r = await localServer().runQuery(e.q.connectionId, queryBody(e.q), valuesOf(e.q), 5000);
      const at = new Date().toISOString();
      const hash = JSON.stringify([r.columns, r.rows]);
      const changed = hash !== e.hash;
      e.hash = hash;
      e.failures = 0;
      const reading = { ...r, at };
      next = { ...e.state, status: "vivo", origin: "live", readingAt: at, error: undefined, reading: changed ? reading : undefined };
      e.state = { ...next, reading };
    } catch (err) {
      e.failures++;
      const f = failureOf(err);
      next = { ...e.state, status: f.status, error: f.error, reading: undefined };
      e.state = { ...next, reading: e.state.reading };
    }
    e.last = Date.now();
    next.lastRunAt = new Date(e.last).toISOString();
    next.nextRunAt = new Date(e.last + every(e)).toISOString();
    e.state = { ...e.state, lastRunAt: next.lastRunAt, nextRunAt: next.nextRunAt };
    if (entries.get(key) === e) emit(next);
    plan(key);
  };

  const plan = (key: string) => {
    const e = entries.get(key);
    if (!e) return;
    clearTimeout(e.timer);
    if (!e.q.visible || !e.page || e.paused) return;
    const wait = Math.max(0, e.last + every(e) - Date.now());
    e.timer = window.setTimeout(() => void run(key), wait);
  };

  return {
    async watch(request) {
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
        if (old) {
          const seconds = Math.max(MIN_S, q.everySeconds);
          const moved = seconds !== old.state.everySeconds || q.paused !== old.paused;
          Object.assign(old, { q, page: request.pageVisible, paused: q.paused });
          old.state = { ...old.state, paused: q.paused, everySeconds: seconds };
          if (old.last) old.state.nextRunAt = new Date(old.last + every(old)).toISOString();
          if (moved) emit({ ...old.state, reading: undefined });
        } else {
          const state: LiveUpdate = { key: q.key, status: "cargando", paused: q.paused, everySeconds: Math.max(MIN_S, q.everySeconds), origin: "none" };
          entries.set(q.key, { q, page: request.pageVisible, paused: q.paused, failures: 0, timer: 0, last: 0, state, hash: "" });
          fresh.push(state);
        }
        plan(q.key);
      }
      return fresh;
    },
    async refresh(key) {
      await run(key);
    },
    async read(key) {
      return entries.get(key)?.state ?? null;
    },
    async listen(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
