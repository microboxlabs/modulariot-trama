// Live updates of a shared board over the server's event stream: the third LiveTransport, beside the native poller and the browser stand-in.
import type { LiveTransport, LiveUpdate, LookupAnswer, LookupRequest } from "../live/client";
import { ShareError, type SharingApi } from "./api";
import type { RevokedReason } from "./contract";

/** `shutdown` is not an end: the server restarts and the feed reconnects. */
export type EndReason = Exclude<RevokedReason, "shutdown"> | "expired" | "unverified" | "unauthenticated" | "forbidden" | "not_found";

export type FeedStatus =
  | { kind: "connecting" }
  | { kind: "live" }
  | { kind: "reconnecting"; attempt: number; inMs: number }
  | { kind: "ended"; reason: EndReason };

interface Source {
  addEventListener(name: string, fn: (e: Event) => void): void;
  close(): void;
  onerror: ((e: Event) => void) | null;
}

export interface FeedOptions {
  api: Pick<SharingApi, "ticket" | "eventsUrl"> & Partial<Pick<SharingApi, "lookup">>;
  shareId: string;
  onStatus?: (s: FeedStatus) => void;
  /** A new version replaced the published board: load the view document again. */
  onVersion?: (version: number) => void;
  open?: (url: string) => Source;
  delaysMs?: readonly number[];
  random?: () => number;
}

export const RETRY_MS = [1000, 2000, 5000, 10_000, 30_000] as const;

/** What a reader sees of an update: a run that failed on the server keeps the last rows and when they were read, never the failure. */
export function forReader(u: LiveUpdate, prev: LiveUpdate | undefined): LiveUpdate {
  if (u.status === "vivo" || u.status === "cargando") return u;
  const { error: _error, ...rest } = u;
  const reading = u.reading ?? prev?.reading;
  return { ...rest, status: "vivo", origin: "snapshot", ...(reading ? { reading, readingAt: reading.at } : {}) };
}

export class ShareFeed implements LiveTransport {
  private readonly states = new Map<string, LiveUpdate>();
  private readonly listeners = new Set<(u: LiveUpdate) => void>();
  private source: Source | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private stopped = false;
  status: FeedStatus = { kind: "connecting" };

  constructor(private readonly o: FeedOptions) {}

  start() {
    this.stopped = false;
    void this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.source?.close();
    this.source = null;
  }

  async watch(request: { queries: { key: string }[] }): Promise<LiveUpdate[]> {
    return request.queries.flatMap((q) => this.states.get(q.key) ?? []);
  }

  /** Viewers cannot run a shared query; the server's poller refreshes it. */
  refresh(): Promise<void> {
    return Promise.resolve();
  }

  async read(key: string) {
    return this.states.get(key) ?? null;
  }

  /** The server checks the node, the key against the map's latest reading, and a per-viewer budget. */
  async lookup(r: LookupRequest, signal: AbortSignal): Promise<LookupAnswer> {
    if (!this.o.api.lookup) throw new Error("Esta pizarra no puede consultar el detalle.");
    return this.o.api.lookup(this.o.shareId, r.nodeId, r.key, signal);
  }

  async listen(fn: (u: LiveUpdate) => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  private set(status: FeedStatus) {
    this.status = status;
    this.o.onStatus?.(status);
  }

  private end(reason: EndReason) {
    this.stop();
    this.set({ kind: "ended", reason });
  }

  private retry() {
    if (this.stopped) return;
    this.source?.close();
    this.source = null;
    const delays = this.o.delaysMs ?? RETRY_MS;
    const base = delays[Math.min(this.attempt, delays.length - 1)];
    const inMs = Math.round(base * (0.8 + 0.4 * (this.o.random ?? Math.random)()));
    this.attempt++;
    this.set({ kind: "reconnecting", attempt: this.attempt, inMs });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.connect(), inMs);
  }

  private async connect() {
    if (this.stopped) return;
    if (this.attempt === 0) this.set({ kind: "connecting" });
    let url: string;
    try {
      const { ticket } = await this.o.api.ticket(this.o.shareId);
      url = this.o.api.eventsUrl(this.o.shareId, ticket);
    } catch (e) {
      const status = e instanceof ShareError ? e.status : 0;
      if (e instanceof ShareError && e.code === "invalid_request") this.end("not_found");
      else if (status === 401) this.end("unauthenticated");
      else if (status === 403) this.end("forbidden");
      else if (status === 404) this.end("not_found");
      else this.retry();
      return;
    }
    if (this.stopped) return;
    const source = (this.o.open ?? ((u) => new EventSource(u)))(url);
    this.source = source;
    const data = (e: Event) => {
      try {
        return JSON.parse((e as MessageEvent<string>).data) as Record<string, unknown>;
      } catch {
        return {};
      }
    };
    source.addEventListener("ready", () => {
      this.attempt = 0;
      this.set({ kind: "live" });
    });
    source.addEventListener("update", (e) => {
      const raw = data(e) as unknown as LiveUpdate;
      if (typeof raw.key !== "string") return;
      const prev = this.states.get(raw.key);
      const u = forReader(raw, prev);
      this.states.set(u.key, { ...u, reading: u.reading ?? prev?.reading });
      for (const fn of this.listeners) fn(u);
    });
    source.addEventListener("version", (e) => {
      const v = Number(data(e).version);
      if (Number.isFinite(v)) this.o.onVersion?.(v);
    });
    source.addEventListener("revoked", (e) => {
      const reason = data(e).reason;
      if (reason === "shutdown") this.retry();
      else this.end(reason === "access" ? "access" : "unpublished");
    });
    source.addEventListener("expired", (e) => this.end(data(e).reason === "unverified" ? "unverified" : "expired"));
    source.onerror = () => {
      if (this.source === source) this.retry();
    };
  }
}
