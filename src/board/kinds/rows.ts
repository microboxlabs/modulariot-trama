import { cellText, toNumber, toTime, type Reading, type Row } from "../../live/data";
import { ruleOf, STATE_LABEL, STATES, stateOfText, stateOfValue, type Rule, type State, type StateMap } from "./color";

/** The first of `columns` the rows lack, or null. */
export function missingColumn(r: Pick<Reading, "columns">, columns: (string | null | undefined)[]): string | null {
  return columns.find((c): c is string => !!c && !r.columns.includes(c)) ?? null;
}

/** Text of a key cell; empty cells become "—". */
export const keyText = (v: unknown) => cellText(v).trim() || "—";

export interface Latest {
  key: string;
  value: number | null;
  t: number | null;
  row: Row;
}

/** One entry per key: the row with the latest time when `time` is set, else the last row of the key. */
export function latestByKey(rows: readonly Row[], key: string, value: string, time: string | null): Map<string, Latest> {
  const out = new Map<string, Latest>();
  for (const row of rows) {
    const k = keyText(row[key]);
    const t = time ? toTime(row[time]) : null;
    const old = out.get(k);
    if (old && time && (t === null || (old.t !== null && t < old.t))) continue;
    out.set(k, { key: k, value: toNumber(row[value]), t, row });
  }
  return out;
}

/** Largest number of decimal places among the last rows of a column, at most `max`. */
/** A value column whose shares from 0 to 1 read as percentages when `percent` is set: the factor, the unit and the decimals to show. */
export function measureOf(rows: readonly Row[], column: string, s: { percent: boolean; unit: string; decimals: number | null }) {
  if (!s.percent) return { k: 1, unit: s.unit, decimals: s.decimals ?? decimalsIn(rows, column) };
  return { k: 100, unit: "%", decimals: s.decimals ?? Math.max(0, decimalsIn(rows, column, 4) - 2) };
}

export function decimalsIn(rows: readonly Row[], column: string, max = 2): number {
  let d = 0;
  for (const row of rows.slice(-50)) {
    const v = row[column];
    const s = typeof v === "number" ? String(v) : cellText(v);
    const m = /\.(\d+)$/.exec(s.trim());
    if (m && toNumber(v) !== null) d = Math.max(d, m[1].length);
  }
  return Math.min(max, d);
}

/** A column test that greys a unit: its cell (or the first non-empty fallback) equals one of `values`. */
export interface Flag {
  column: string;
  values: readonly string[];
  label?: string;
  /** Columns read in order when `column` is empty. */
  fallback?: readonly string[];
  /** Time of the unit's newest frame: the flag holds only when it is empty or the row's time. */
  newest?: string;
  /** Time the flag's condition started, for "hace 12 min". */
  since?: string;
}

/** The parts of a view spec that give a row its state; a stored spec may lack any of them. */
export interface StateSpec {
  inactive?: readonly Flag[];
  marker?: { lostSignal?: Flag | null; engineOff?: Flag | null } | null;
  time?: string | null;
  state?: string | null;
  states?: StateMap;
  value?: string | null;
  rules?: readonly Rule[];
}

const folded = (v: string) => v.trim().toLocaleLowerCase("es").normalize("NFD").replace(/\p{M}/gu, "");

const filled = (v: unknown) => v !== null && v !== undefined && v !== "";

/** Whether `flag` holds for `row`; `time` is the view's time column. */
export function flagHolds(row: Row, flag: Flag, time: string | null | undefined): boolean {
  const column = [flag.column, ...(flag.fallback ?? [])].find((c) => filled(row[c]));
  if (!column) return false;
  const text = folded(cellText(row[column]));
  if (!flag.values.some((v) => folded(v) === text)) return false;
  if (!flag.newest || !filled(row[flag.newest]) || !time) return true;
  const newest = toTime(row[flag.newest]);
  return newest !== null && newest === toTime(row[time]);
}

export const LOST_SIGNAL = "Sin señal";
export const ENGINE_OFF = "Motor apagado";

/** Flags that make a row `inactivo`, in order: the marker's lost signal and engine off, then `inactive`. */
export function flagsOf(s: StateSpec): { flag: Flag; label: string }[] {
  const out: { flag: Flag; label: string }[] = [];
  if (s.marker?.lostSignal) out.push({ flag: s.marker.lostSignal, label: s.marker.lostSignal.label ?? LOST_SIGNAL });
  if (s.marker?.engineOff) out.push({ flag: s.marker.engineOff, label: s.marker.engineOff.label ?? ENGINE_OFF });
  for (const f of s.inactive ?? []) out.push({ flag: f, label: f.label ?? STATE_LABEL.inactivo });
  return out;
}

/** True when the spec maps rows to states. */
export const givesStates = (s: StateSpec) => flagsOf(s).length > 0 || !!s.state || !!(s.value && s.rules?.length);

/** A row's state and its text: flags first, then the state column, then the value's rules. */
export function stateOfRow(row: Row, value: number | null, s: StateSpec): { state: State | null; text: string } {
  for (const { flag, label } of flagsOf(s)) if (flagHolds(row, flag, s.time)) return { state: "inactivo", text: label };
  const rules = s.rules ?? [];
  if (s.state) {
    const text = cellText(row[s.state]);
    return { state: stateOfText(row[s.state], s.states ?? []) ?? stateOfValue(value, rules), text };
  }
  const rule = ruleOf(value, rules);
  return { state: rule?.state ?? null, text: rule ? (rule.label ?? STATE_LABEL[rule.state]) : "" };
}

/** Each state's name in the spec's own words: the labels of its flags and rules, else the generic name. */
export function stateNames(s: StateSpec): Record<State, string> {
  const words = new Map<State, string[]>();
  const add = (st: State, label: string | undefined) => {
    if (!label) return;
    const list = words.get(st) ?? [];
    if (!list.includes(label)) list.push(label);
    words.set(st, list);
  };
  for (const { label } of flagsOf(s)) add("inactivo", label);
  if (!s.state) for (const r of s.rules ?? []) add(r.state, r.label);
  return Object.fromEntries(STATES.map((st) => [st, words.get(st)?.join(" · ") ?? STATE_LABEL[st]])) as Record<State, string>;
}
