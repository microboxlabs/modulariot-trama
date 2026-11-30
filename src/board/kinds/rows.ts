import { cellText, toNumber, toTime, type Reading, type Row } from "../../live/data";
import { STATE_LABEL, stateOfText, stateOfValue, type Rule, type State, type StateMap } from "./color";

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

/** The parts of a view spec that give a row its state; a stored spec may lack any of them. */
export interface StateSpec {
  inactive?: readonly { column: string; values: readonly string[]; label?: string }[];
  state?: string | null;
  states?: StateMap;
  value?: string | null;
  rules?: readonly Rule[];
}

const folded = (v: string) => v.trim().toLocaleLowerCase("es").normalize("NFD").replace(/\p{M}/gu, "");

/** True when the spec maps rows to states. */
export const givesStates = (s: StateSpec) => !!s.inactive?.length || !!s.state || !!(s.value && s.rules?.length);

/** A row's state and its text: inactive rules first, then the state column, then the value's rules. */
export function stateOfRow(row: Row, value: number | null, s: StateSpec): { state: State | null; text: string } {
  for (const rule of s.inactive ?? []) {
    const cell = row[rule.column];
    if (cell !== null && cell !== undefined && rule.values.some((v) => folded(v) === folded(cellText(cell)))) return { state: "inactivo", text: rule.label ?? STATE_LABEL.inactivo };
  }
  const rules = s.rules ?? [];
  if (s.state) {
    const text = cellText(row[s.state]);
    return { state: stateOfText(row[s.state], s.states ?? []) ?? stateOfValue(value, rules), text };
  }
  const state = stateOfValue(value, rules);
  return { state, text: state ? STATE_LABEL[state] : "" };
}
