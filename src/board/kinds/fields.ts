import { z } from "zod";
import { cellText, isDateOnly, toNumber, toTime, type Row } from "../../live/data";
import { stateColor, STATES } from "./color";
import { cellRow, ago, type CellCol } from "./cells";
import { dateOnly, dateTime, full, num, withUnit } from "./format";
import type { DetailRow } from "./types";

const column = z.string().min(1);

export const FIELD_FORMATS = ["auto", "text", "words", "datetime", "relative", "duration", "pill", "list"] as const;

/** How a card shows one column: its label, unit, format, value texts and when to hide it. */
export const fieldSchema = z.strictObject({
  column,
  label: z.string().trim().min(1).max(40).optional(),
  unit: z.string().max(16).optional(),
  format: z.enum(FIELD_FORMATS).default("auto"),
  values: z.array(z.strictObject({ value: z.string().trim().min(1).max(80), text: z.string().max(80), state: z.enum(STATES).optional() })).max(32).default([]),
  item: z.string().min(1).max(64).optional(),
  with: column.optional(),
  limit: column.optional(),
  empty: z.enum(["hide", "show"]).default("hide"),
});

export type DetailField = z.output<typeof fieldSchema>;

export const fieldsSchema = z.array(fieldSchema).max(24).default([]);

const fold = (v: string) => v.trim().toLocaleLowerCase("es").normalize("NFD").replace(/\p{M}/gu, "");

/** Null, "", empty lists and objects, and their JSON text. */
export function isEmpty(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v).length === 0;
  if (typeof v === "string") {
    const t = v.trim();
    return t === "" || t === "[]" || t === "{}" || t === "null";
  }
  return false;
}

/** How long ago, as the platform says it: minutes up to 90, then whole hours. */
export function sinceText(ms: number, now: number): string {
  const minutes = Math.max(1, Math.floor((now - ms) / 60_000));
  return minutes <= 90 ? `hace ${minutes} min` : `hace ${Math.round(minutes / 60)} h`;
}

/** Seconds as "45 s", "12 min", "2 h 5 min" or "3 d 4 h". */
export function durationText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

function listItems(v: unknown, item: string | undefined): unknown[] {
  let list = v;
  if (typeof v === "string") {
    try {
      list = JSON.parse(v);
    } catch {
      return [v];
    }
  }
  if (!Array.isArray(list)) return [list];
  return list.map((x) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return x;
    const o = x as Record<string, unknown>;
    return item ? o[item] : Object.values(o).find((y) => typeof y === "string");
  });
}

const valueOf = (f: DetailField, v: unknown) => {
  const t = fold(cellText(v));
  return f.values.find((x) => fold(x.value) === t);
};

const mapped = (f: DetailField, v: unknown) => valueOf(f, v)?.text ?? cellText(v);

function timeRow(label: string, format: "datetime" | "relative", v: unknown, now: number): DetailRow | null {
  const t = toTime(v);
  if (t === null) return null;
  const day = isDateOnly(v);
  let value: string;
  if (format === "datetime") value = (day ? dateOnly : dateTime)(new Date(t));
  else value = t <= now ? sinceText(t, now) : ago(t, now);
  return { label, value, title: (day ? dateOnly : full)(new Date(t)) };
}

function plain(f: DetailField, v: unknown, col: CellCol | undefined, now: number): DetailRow | null {
  const label = f.label ?? f.column;
  const n = toNumber(v);
  switch (f.format) {
    case "words":
      return { label, value: cellText(v).replace(/[_-]+/g, " ").trim() };
    case "datetime":
    case "relative": {
      const row = timeRow(label, f.format, v, now);
      if (row) return row;
      break;
    }
    case "duration":
      if (n !== null) return { label, value: durationText(n) };
      break;
    case "list": {
      const items = listItems(v, f.item).filter((x) => !isEmpty(x)).map((x) => mapped(f, x));
      return items.length ? { label, value: [...new Set(items)].join(", ") } : null;
    }
    case "text":
      return { label, value: cellText(v) };
  }
  if (n !== null && f.unit !== undefined) return { label, value: withUnit(num(n, col?.decimals ?? 0), f.unit) };
  return { ...cellRow(label, v, col, { unit: f.unit, now }), label };
}

/** The number above `limit` in red with the excess; within it, in green. */
function overLimit(row: DetailRow, f: DetailField, v: unknown, r: Row): DetailRow {
  const n = toNumber(v);
  const lim = f.limit ? toNumber(r[f.limit]) : null;
  if (n === null || lim === null || lim <= 0) return row;
  if (n <= lim) return { ...row, color: stateColor("ok") };
  return { ...row, value: `${row.value} · ${withUnit(num(n - lim), f.unit ?? "")} por encima del límite`, color: stateColor("critico") };
}

function withOther(row: DetailRow, f: DetailField, r: Row, now: number): DetailRow {
  const other = f.with ? r[f.with] : null;
  if (isEmpty(other)) return row;
  const t = toTime(other);
  const text = t === null ? cellText(other).replace(/[_-]+/g, " ") : sinceText(t, now);
  return { ...row, value: `${row.value} · ${text}` };
}

/** One card line for `f`; null when it is hidden (empty, or a value whose text is ""). */
export function fieldRow(f: DetailField, r: Row, col: CellCol | undefined, now: number): DetailRow | null {
  const v = r[f.column];
  const label = f.label ?? f.column;
  if (isEmpty(v)) return f.empty === "show" ? { label, value: "—" } : null;
  const hit = f.format === "list" ? undefined : valueOf(f, v);
  if (hit?.text === "") return null;
  let row: DetailRow | null;
  if (hit) row = { label, value: hit.text, ...(hit.state ? { color: stateColor(hit.state) } : {}) };
  else row = plain(f, v, col, now);
  if (!row) return null;
  if (f.format === "pill" && !row.color) row = { ...row, color: stateColor(null) };
  return withOther(overLimit(row, f, v, r), f, r, now);
}

/** A row's lines: `columns` (or every column) with each column's field, empty cells hidden. */
export function fieldRows(r: Row, cols: CellCol[], fields: readonly DetailField[], now: number, columns: readonly string[] | null = null, max = 12): DetailRow[] {
  const out: DetailRow[] = [];
  for (const name of columns ?? cols.map((c) => c.name)) {
    if (out.length >= max) break;
    const col = cols.find((c) => c.name === name);
    const f = fields.find((x) => x.column === name) ?? fieldSchema.parse({ column: name });
    const line = fieldRow(f, r, col, now);
    if (line) out.push(line);
  }
  return out;
}
