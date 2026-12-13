import type { ColumnType } from "../../board/prep";
import { hm, num } from "../../board/kinds/format";
import { FONT } from "../../theme";
import type { RowsColumn } from "../../prep/types";

export const MIN_COL = 72;
export const MAX_COL = 240;
/** Rows measured for a column's width and decimals. */
const SAMPLE = 60;

export interface GridColumn {
  name: string;
  type: ColumnType;
  width: number;
  decimals: number;
  /** Dates carry the year: the column spans more than one. */
  year: boolean;
  /** The step added it: it is not a column of its main input. */
  added: boolean;
}

export const isNumeric = (t: ColumnType) => t === "number" || t === "integer";
export const isTime = (t: ColumnType) => t === "date" || t === "datetime";

const pad = (n: number) => String(n).padStart(2, "0");
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A date or datetime value as a local Date; a plain date is midnight of that day. */
export function timeOf(v: unknown): Date | null {
  if (typeof v !== "string") return null;
  const d = DATE.exec(v);
  const t = d ? new Date(Number(d[1]), Number(d[2]) - 1, Number(d[3])) : new Date(v);
  return Number.isNaN(t.getTime()) ? null : t;
}

const numberOf = (v: unknown): number | null => {
  let n = Number.NaN;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && v.trim() !== "") n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const textOf = (v: unknown): string => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v as string | number | boolean | bigint));

function timeText(v: unknown, c: Pick<GridColumn, "type" | "year">): string {
  const t = timeOf(v);
  if (!t) return textOf(v);
  const year = c.year ? `/${t.getFullYear()}` : "";
  const day = `${pad(t.getDate())}/${pad(t.getMonth() + 1)}${year}`;
  return c.type === "date" ? day : `${day} ${hm(t)}`;
}

/** The text of a cell in the app's Spanish formats; null for an empty cell. */
export function cellText(v: unknown, c: Pick<GridColumn, "type" | "decimals" | "year">): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (isNumeric(c.type)) {
    const n = numberOf(v);
    if (n === null) return textOf(v);
    return num(n, c.type === "integer" ? 0 : c.decimals);
  }
  if (isTime(c.type)) return timeText(v, c);
  if (c.type === "boolean" || typeof v === "boolean") return v === true || v === "true" ? "sí" : "no";
  return textOf(v);
}

let measurer: CanvasRenderingContext2D | null | undefined;

function textWidth(text: string, weight: number): number {
  if (measurer === undefined) measurer = document.createElement("canvas").getContext("2d");
  if (!measurer) return text.length * 6.6;
  measurer.font = `${weight} 12px ${FONT}`;
  return measurer.measureText(text).width;
}

const decimalsOf = (v: unknown): number => {
  const n = numberOf(v);
  if (n === null || Number.isInteger(n)) return 0;
  return Math.min(2, String(n).split(".")[1]?.length ?? 0);
};

/** Columns with widths from their name and the first rows, between MIN_COL and MAX_COL. */
export function gridColumns(columns: RowsColumn[], rows: Record<string, unknown>[], added: ReadonlySet<string>): GridColumn[] {
  const sample = rows.slice(0, SAMPLE);
  return columns.map((c) => {
    const decimals = isNumeric(c.type) ? Math.max(0, ...sample.map((r) => decimalsOf(r[c.name]))) : 0;
    const years = new Set(isTime(c.type) ? sample.map((r) => timeOf(r[c.name])?.getFullYear()).filter((y) => y !== undefined) : []);
    const col = { name: c.name, type: c.type, decimals, year: years.size > 1, added: added.has(c.name), width: 0 };
    let w = textWidth(c.name, 600) + 18 + (col.added ? 40 : 0);
    for (const r of sample) {
      const t = cellText(r[c.name], col);
      if (t) w = Math.max(w, textWidth(t.replace(/\d/g, "0"), 500));
    }
    return { ...col, width: Math.round(Math.max(MIN_COL, Math.min(MAX_COL, w + 22))) };
  });
}

export interface Spread {
  complete: number;
  distinct: number;
  top: { value: string; count: number }[];
  min?: unknown;
  max?: unknown;
  bins?: number[];
}

function scaleOf(type: ColumnType): ((v: unknown) => number | null) | null {
  if (isNumeric(type)) return (v) => numberOf(v);
  if (isTime(type)) return (v) => timeOf(v)?.getTime() ?? null;
  return null;
}

/** Completeness, distinct values, the most frequent ones and seven bins, from the rows at hand. */
export function localSpread(c: GridColumn, rows: Record<string, unknown>[]): Spread {
  const values = rows.map((r) => r[c.name]).filter((v) => v !== null && v !== undefined && v !== "");
  const counts = new Map<string, number>();
  for (const v of values) {
    const t = cellText(v, c) ?? "";
    counts.set(t, (counts.get(t) ?? 0) + 1);
  }
  const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([value, count]) => ({ value, count }));
  const out: Spread = { complete: rows.length ? values.length / rows.length : 1, distinct: counts.size, top };
  const scale = scaleOf(c.type);
  if (!scale) return out;
  const xs = values.map(scale).filter((x): x is number => x !== null);
  if (!xs.length) return out;
  const lo = Math.min(...xs);
  const hi = Math.max(...xs);
  const bins = new Array<number>(7).fill(0);
  for (const x of xs) bins[Math.min(6, Math.floor(((x - lo) / (hi - lo || 1)) * 7))]++;
  const back = (x: number) => (isTime(c.type) ? new Date(x).toISOString() : x);
  return { ...out, min: back(lo), max: back(hi), bins };
}
