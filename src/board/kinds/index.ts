import type { z } from "zod";
import { detectRoles, type Reading } from "../../live/data";
import { kind as bars } from "./bars";
import { info as beeswarm } from "./beeswarm.info";
import { kind as donut } from "./donut";
import { kind as waffle } from "./waffle";
import { info as graph } from "./graph.info";
import { info as horizon } from "./horizon.info";
import { info as map } from "./map.info";
import { info as matrix } from "./matrix.info";
import { info as timeline } from "./timeline.info";
import { kind as heatmap } from "./heatmap";
import { kind as histogram } from "./histogram";
import { kind as indicator } from "./indicator";
import { kind as plot } from "./plot";
import { arrow, box, candle, cells, density, hexbin } from "./plot.presets";
import { kind as ranking } from "./ranking";
import { kind as scatter } from "./scatter";
import { info as sankey } from "./sankey.info";
import { kind as stream } from "./stream";
import { kind as table } from "./table";
import { kind as timeseries } from "./timeseries";
import { info as treemap } from "./treemap.info";
import type { KindInfo, LiveKind } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyKind = LiveKind<any, any>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyInfo = KindInfo<any>;

interface Slot {
  info: AnyInfo;
  impl?: AnyKind;
  load?: () => Promise<{ kind: AnyKind }>;
  pending?: Promise<AnyKind | undefined>;
  failed?: boolean;
}

const eager = (k: AnyKind): Slot => ({ info: k, impl: k });
const lazy = (info: AnyInfo, load: () => Promise<{ kind: AnyKind }>): Slot => ({ info, load });

const SLOTS: Slot[] = [
  eager(timeseries),
  eager(heatmap),
  eager(indicator),
  eager(ranking),
  lazy(beeswarm, () => import("./beeswarm")),
  eager(stream),
  eager(bars),
  eager(scatter),
  eager(histogram),
  eager(donut),
  eager(waffle),
  eager(plot),
  eager(box),
  eager(candle),
  eager(arrow),
  eager(hexbin),
  eager(density),
  eager(cells),
  lazy(horizon, () => import("./horizon")),
  lazy(treemap, () => import("./treemap")),
  lazy(sankey, () => import("./sankey")),
  lazy(graph, () => import("./graph")),
  eager(table),
  lazy(matrix, () => import("./matrix")),
  lazy(map, () => import("./map")),
  lazy(timeline, () => import("./timeline")),
];
const byId = new Map(SLOTS.map((s) => [s.info.id, s]));
const listeners = new Set<() => void>();

/** Every view kind a live node can take. A new kind is one module and one entry here. */
export const KINDS: AnyInfo[] = SLOTS.map((s) => s.info);

export const kindOf = (id: string): AnyInfo | undefined => byId.get(id)?.info;

/** Loads the drawing code of a kind; resolves to undefined for unknown kinds or a failed load. */
export function loadKind(id: string): Promise<AnyKind | undefined> {
  const s = byId.get(id);
  if (!s) return Promise.resolve(undefined);
  if (s.impl) return Promise.resolve(s.impl);
  s.pending ??= s.load!().then(
    (m) => {
      s.impl = m.kind;
      for (const fn of listeners) fn();
      return s.impl;
    },
    (e: unknown) => {
      console.warn(`view kind ${id}:`, e);
      s.failed = true;
      for (const fn of listeners) fn();
      return undefined;
    },
  );
  return s.pending;
}

/** The drawing code of a kind when it has loaded; otherwise starts loading it and returns undefined. */
export function implOf(id: string): AnyKind | undefined {
  const s = byId.get(id);
  if (s && !s.impl && !s.failed) void loadKind(id);
  return s?.impl;
}

/** True when the drawing code of a kind could not load. */
export const kindFailed = (id: string) => !!byId.get(id)?.failed;

/** Tells the board and the palette to redraw, for a kind that loaded more data of its own. */
export function notifyKindsChanged() {
  for (const fn of listeners) fn();
}

/** Calls `fn` each time a kind finishes loading; returns the unsubscribe. */
export function onKindLoaded(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const loadAllKinds = () => Promise.all(KINDS.map((k) => loadKind(k.id)));

export type SpecResult = { spec: Record<string, unknown> } | { problem: string };

export const keysOf = (k: AnyInfo) => Object.keys((k.schema as unknown as z.ZodObject).shape);

function problemOf(error: z.ZodError): string {
  return error.issues.map((i) => (i.path.length ? `${i.path.join(".")}: ${i.message}` : i.message)).join("; ");
}

/** Validates a stored or proposed spec of `kindId`, after the kind's migration. */
export function parseSpec(kindId: string, raw: unknown): SpecResult {
  const k = kindOf(kindId);
  if (!k) return { problem: `Unknown view kind "${kindId}". Kinds: ${KINDS.map((x) => x.id).join(", ")}.` };
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? k.migrate(raw as Record<string, unknown>) : raw;
  const r = k.schema.safeParse(input ?? {});
  return r.success ? { spec: r.data } : { problem: problemOf(r.error) };
}

/**
 * Carries a spec to another kind: fields both kinds have keep their value,
 * required roles the old spec lacks come from the columns of `reading`.
 */
export function mapSpec(from: Record<string, unknown>, toKind: string, reading?: Pick<Reading, "columns" | "rows">): SpecResult {
  const to = kindOf(toKind);
  if (!to) return parseSpec(toKind, from);
  const keys = new Set(keysOf(to));
  const kept = Object.fromEntries(Object.entries(from).filter(([k, v]) => keys.has(k) && v !== null));
  const roles: Record<string, string | undefined> = reading ? { ...detectRoles(reading) } : {};
  for (const role of to.roles) {
    if (kept[role.id] === undefined && (role.required || role.auto) && roles[role.id]) kept[role.id] = roles[role.id];
  }
  return parseSpec(toKind, kept);
}

export type { AnyInfo, AnyKind };
