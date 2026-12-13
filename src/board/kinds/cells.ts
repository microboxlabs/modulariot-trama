import { cellText, isDateOnly, profile, toNumber, toTime, type ColumnType, type Reading, type Row } from "../../live/data";
import { dateOnly, dayMonth, full, hm, num, withUnit } from "./format";
import { decimalsIn } from "./rows";
import type { DetailRow } from "./types";

export interface CellCol {
  name: string;
  type: ColumnType;
  decimals: number;
}

/** Column types and decimals of a reading, as a table shows them. */
export function cellCols(r: Pick<Reading, "columns" | "rows">): CellCol[] {
  return profile(r).map((c) => ({ name: c.name, type: c.type, decimals: c.type === "number" ? decimalsIn(r.rows, c.name, 3) : 0 }));
}

/** Columns of years read as 2021, not 2.021. */
const YEAR = /^(a[nñ]o|anio|year)(_|$)/i;

/** "hace 12 s", "hace 3 min", "hace 2 h", "hace 4 d"; "ahora" within a second, "en 5 min" ahead. */
export function ago(ms: number, now: number): string {
  const d = now - ms;
  const a = Math.abs(d);
  let text: string;
  if (a < 1000) return "ahora";
  if (a < 60_000) text = `${Math.floor(a / 1000)} s`;
  else if (a < 3_600_000) text = `${Math.floor(a / 60_000)} min`;
  else if (a < 86_400_000) text = `${Math.floor(a / 3_600_000)} h`;
  else text = `${Math.floor(a / 86_400_000)} d`;
  return d >= 0 ? `hace ${text}` : `en ${text}`;
}

function numberRow(label: string, v: unknown, col: CellCol | undefined, o: { unit?: string; decimals?: number | null }): DetailRow | null {
  const n = toNumber(v);
  if (n === null) return null;
  if (YEAR.test(label) && Number.isInteger(n)) return { label, value: String(n) };
  return { label, value: withUnit(num(n, o.decimals ?? col?.decimals ?? 0), o.unit ?? "") };
}

function timeRow(label: string, v: unknown, o: { relative?: boolean; now: number }): DetailRow | null {
  const t = toTime(v);
  if (t === null) return null;
  const d = new Date(t);
  if (isDateOnly(v)) return { label, value: o.relative ? ago(t, o.now) : dateOnly(d), title: dateOnly(d) };
  if (o.relative) return { label, value: ago(t, o.now), title: full(d) };
  const sameDay = Math.abs(o.now - t) < 86_400_000;
  return { label, value: sameDay ? hm(d) : `${dayMonth(d)} ${hm(d)}`, title: full(d) };
}

/** A cell as a card shows it: numbers in Spanish format with the unit, times short or relative, text as is. */
export function cellRow(label: string, v: unknown, col: CellCol | undefined, o: { unit?: string; decimals?: number | null; relative?: boolean; now: number }): DetailRow {
  const type = col?.type ?? "text";
  let typed: DetailRow | null = null;
  if (type === "number") typed = numberRow(label, v, col, o);
  else if (type === "time") typed = timeRow(label, v, o);
  if (typed) return typed;
  const text = cellText(v);
  return { label, value: text === "" ? "—" : text };
}

/** Every column of `row` as card rows, for a lookup's first row. */
export function rowLines(row: Row, cols: CellCol[], now: number, max = 12): DetailRow[] {
  return cols.slice(0, max).map((c) => cellRow(c.name, row[c.name], c, { now }));
}
