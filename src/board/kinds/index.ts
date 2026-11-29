import type { z } from "zod";
import { detectRoles, type Reading } from "../../live/data";
import { kind as beeswarm } from "./beeswarm";
import { kind as graph } from "./graph";
import { kind as heatmap } from "./heatmap";
import { kind as indicator } from "./indicator";
import { kind as ranking } from "./ranking";
import { kind as sankey } from "./sankey";
import { kind as stream } from "./stream";
import { kind as table } from "./table";
import { kind as timeseries } from "./timeseries";
import { kind as treemap } from "./treemap";
import type { LiveKind } from "./types";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyKind = LiveKind<any, any>;

/** Every view kind a live node can take. A new kind is one module and one entry here. */
export const KINDS: AnyKind[] = [timeseries, heatmap, indicator, ranking, beeswarm, stream, treemap, sankey, graph, table];

export const kindOf = (id: string): AnyKind | undefined => KINDS.find((k) => k.id === id);

export type SpecResult = { spec: Record<string, unknown> } | { problem: string };

export const keysOf = (k: AnyKind) => Object.keys((k.schema as unknown as z.ZodObject).shape);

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
  const roles = reading ? detectRoles(reading) : {};
  for (const role of to.roles) {
    if (kept[role.id] === undefined && (role.required || role.auto) && roles[role.id]) kept[role.id] = roles[role.id];
  }
  return parseSpec(toKind, kept);
}

export type { AnyKind };
