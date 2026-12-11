// Product events for the sharing server (`POST /api/telemetry`), under the usage statistics switch.
// Only event names and values from the closed sets below leave the computer.
import { TYPES, type TypeId } from "../connections/registry";
import type { ImageFormat } from "../export/exporter";
import { platformConfigured } from "../platform/config";
import { appVersionOf, installationId, platformOf, usageEnabled, type Platform } from "../platform/usage";
import { configuredServer, sharingApi } from "../sharing/api";
import { browserStorage, type KeyValue } from "../sharing/organizations";
import type { StoryFormat } from "../story/export";

export type ConnectionKind = TypeId | "other";

const CONNECTION_KINDS: readonly ConnectionKind[] = [...TYPES.filter((t) => t.available).map((t) => t.id), "other"];
const PROVIDERS = ["google", "microsoft", "github", "passwordless", "other"] as const;
const EXPORT_FORMATS = ["png", "svg", "slides", "page", "report"] as const satisfies readonly (ImageFormat | StoryFormat)[];

/** Version 1 of the events; trama-server keeps the same list (`telemetry::EVENTS`). */
export const EVENTS = {
  first_open: {},
  app_opened: {},
  signed_in: { provider: PROVIDERS },
  sign_in_failed: {},
  connection_tested: { kind: CONNECTION_KINDS, ok: "boolean" },
  first_rows: { kind: CONNECTION_KINDS },
  board_published: {},
  board_exported: { format: EXPORT_FORMATS },
  app_error: { source: ["exception", "rejection"] },
} as const;

type Events = typeof EVENTS;
export type EventName = keyof Events;
type Value<S> = S extends "boolean" ? boolean : S extends readonly (infer V)[] ? V : never;
export type Props<N extends EventName> = { [K in keyof Events[N]]: Value<Events[N][K]> };
type PropsArg<N extends EventName> = keyof Events[N] extends never ? [] : [Props<N>];

/** Whether this build sends usage statistics anywhere: the platform's daily counts or these events. */
export const usageStatsConfigured = () => platformConfigured() || configuredServer() !== null;

/** A connection type the app ships, or `other`. */
export const connectionKind = (type: string): ConnectionKind => CONNECTION_KINDS.find((k) => k === type) ?? "other";

export interface TelemetryEvent {
  name: EventName;
  at: string;
  props: Record<string, unknown>;
}

export interface Batch {
  installation: string;
  appVersion: string;
  platform: Platform;
  events: TelemetryEvent[];
}

export const MAX_EVENTS = 50;
export const FLUSH_MS = 30_000;
const FIRST_OPEN = "trama:telemetry-first-open";
const FIRST_ROWS = "trama:telemetry-first-rows";

export class Telemetry {
  private queue: TelemetryEvent[] = [];

  /** `send`: null when the build has no sharing server; then nothing is kept or sent. */
  constructor(
    private readonly store: KeyValue,
    private readonly send: ((batch: Batch, keepalive: boolean) => Promise<void>) | null,
    private readonly appVersion: string,
    private readonly platform: Platform,
    private readonly now: () => number = Date.now,
  ) {}

  track = <N extends EventName>(name: N, ...props: PropsArg<N>): void => {
    if (!this.send) return;
    if (!usageEnabled(this.store)) {
      this.queue = [];
      return;
    }
    if (this.queue.length >= MAX_EVENTS) return;
    this.queue.push({ name, at: new Date(this.now()).toISOString(), props: (props[0] ?? {}) as Record<string, unknown> });
  };

  /** Tracks `name` the first time `flag` is seen on this installation. */
  private once<N extends EventName>(flag: string, name: N, ...props: PropsArg<N>): void {
    if (!this.send || this.store.get(flag)) return;
    this.store.set(flag, "1");
    this.track(name, ...props);
  }

  firstOpen() {
    this.once(FIRST_OPEN, "first_open");
  }

  firstRows(kind: ConnectionKind) {
    this.once(FIRST_ROWS, "first_rows", { kind });
  }

  /** Sends what is queued in one batch. A failed send drops the batch. */
  async flush(keepalive = false): Promise<void> {
    if (!this.send || !this.queue.length) return;
    const events = this.queue;
    this.queue = [];
    if (!usageEnabled(this.store)) return;
    const batch: Batch = { installation: installationId(this.store), appVersion: appVersionOf(this.appVersion), platform: this.platform, events };
    await this.send(batch, keepalive).catch(() => {});
  }

  clear() {
    this.queue = [];
  }

  pending(): number {
    return this.queue.length;
  }
}

type Session = { token: () => string | null; organization: () => string | null };

let session: Session = { token: () => null, organization: () => null };

/** The token and organisation sent with each batch; none before sign-in. */
export function setTelemetrySession(next: Partial<Session>) {
  session = { ...session, ...next };
}

function sender(): ((batch: Batch, keepalive: boolean) => Promise<void>) | null {
  const server = configuredServer();
  if (!server) return null;
  const api = sharingApi(server, () => session.token(), undefined, () => session.organization());
  return (batch, keepalive) => api.telemetry(batch, keepalive);
}

export const telemetry = new Telemetry(browserStorage, sender(), __APP_VERSION__, platformOf(navigator.userAgent));

export const track = telemetry.track;

let started = false;

/** Records the app start and sends the queue every 30 s and when the window is hidden or closed. */
export function startTelemetry() {
  if (started) return;
  started = true;
  telemetry.firstOpen();
  track("app_opened");
  window.addEventListener("error", () => track("app_error", { source: "exception" }));
  window.addEventListener("unhandledrejection", () => track("app_error", { source: "rejection" }));
  window.setInterval(() => void telemetry.flush(), FLUSH_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") void telemetry.flush(true);
  });
  window.addEventListener("pagehide", () => void telemetry.flush(true));
}
