import { detectRoles, type Reading } from "../../live/data";
import type { LiveView } from "../document";
import { kindOf, mapSpec, parseSpec } from "./index";

type Rows = Pick<Reading, "columns" | "rows">;

/**
 * The view with its column roles taken from `reading` when its spec has no
 * valid roles or names columns the rows do not have; null when it fits.
 * Label, unit and the other fields stay.
 */
export function fitView(view: LiveView, reading: Rows): LiveView | null {
  const kind = kindOf(view.kind);
  if (!kind) return null;
  const parsed = parseSpec(view.kind, view.spec);
  if ("spec" in parsed) {
    const missing = kind.roles.some((r) => {
      const column = parsed.spec[r.id];
      return typeof column === "string" && !reading.columns.includes(column);
    });
    if (!missing) return null;
  }
  const roles = new Set<string>(kind.roles.map((r) => r.id));
  const kept = Object.fromEntries(Object.entries(view.spec).filter(([key]) => !roles.has(key)));
  const next = mapSpec(kept, view.kind, reading);
  return "spec" in next ? { kind: view.kind, spec: next.spec } : null;
}

/** A time series when the rows have a time and a number column, else an indicator. */
export function kindFor(reading: Rows | undefined): string {
  if (!reading) return "timeseries";
  const roles = detectRoles(reading);
  return roles.time && roles.value ? "timeseries" : "indicator";
}

/** A new view of `kindId` with columns from `reading` when there is one, or empty until the first run. */
export function newView(kindId: string, reading: Rows | undefined): LiveView {
  const empty = { kind: kindId, spec: {} };
  return reading ? (fitView(empty, reading) ?? empty) : empty;
}
