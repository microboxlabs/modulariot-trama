import { z } from "zod";
import { cellText, profile, toNumber, type Reading, type Row } from "../live/data";
import type { BoardNode } from "./document";
import { STATES, type State } from "./kinds/color";

const column = z.string().min(1).max(200);
const label = z.string().trim().max(40).optional();
const text = z.string().max(200).default("");

export const conditionSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("contains"), column, value: text, label }),
  z.strictObject({ op: z.literal("equals"), column, value: text, label }),
  z.strictObject({
    op: z.literal("in"),
    column,
    values: z.array(z.string().max(200)).max(50).default([]),
    label,
    /** The chip's word for a value, such as "Velocidad grave" for "2"; values sharing a word show it once. */
    names: z.record(z.string().max(200), z.string().trim().min(1).max(40)).optional(),
    /** The map node whose legend wrote the condition. */
    from: z.string().min(1).max(128).optional(),
  }),
  z.strictObject({ op: z.literal("range"), column, min: z.number().nullable().default(null), max: z.number().nullable().default(null), label }),
  z.strictObject({ op: z.literal("is"), column, value: z.boolean().nullable().default(null), label }),
  z.strictObject({ op: z.literal("state"), states: z.array(z.enum(STATES)).max(4).default([]), label }),
]);

export const MAX_CONDITIONS = 12;

export const filterSpecSchema = z.strictObject({
  conditions: z.array(conditionSchema).max(MAX_CONDITIONS).default([]),
  text: text,
});

export type Condition = z.output<typeof conditionSchema>;
export type FilterSpec = z.output<typeof filterSpecSchema>;
export type FilterNode = BoardNode & { kind: "filter" };

export const FILTER_SIZE = { w: 380, h: 96 };
export const EMPTY_FILTER: FilterSpec = { conditions: [], text: "" };

export const isFilterNode = (n: BoardNode | undefined): n is FilterNode => !!n && n.kind === "filter";

const parsed = new WeakMap<object, FilterSpec>();

/** The node's conditions; a spec that does not parse counts as no conditions. */
export function filterSpecOf(n: BoardNode): FilterSpec {
  let s = parsed.get(n.spec);
  if (!s) {
    const r = filterSpecSchema.safeParse(n.spec);
    s = r.success ? r.data : EMPTY_FILTER;
    parsed.set(n.spec, s);
  }
  return s;
}

/** Lower case without accents, for matching typed text. */
export const fold = (v: string) => v.trim().toLocaleLowerCase("es").normalize("NFD").replace(/\p{M}/gu, "");

const TRUE = new Set(["true", "t", "1", "si", "sí", "yes", "on"]);
const FALSE = new Set(["false", "f", "0", "no", "off"]);

function numberBool(v: number): boolean | null {
  if (v === 1) return true;
  return v === 0 ? false : null;
}

export function boolOf(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return numberBool(v);
  if (typeof v !== "string") return null;
  const s = fold(v);
  if (TRUE.has(s)) return true;
  return FALSE.has(s) ? false : null;
}

/** A condition with nothing to compare yet lets every row through. */
export function isActive(c: Condition): boolean {
  switch (c.op) {
    case "contains":
    case "equals":
      return c.value.trim() !== "";
    case "in":
      return c.values.length > 0;
    case "range":
      return c.min !== null || c.max !== null;
    case "is":
      return c.value !== null;
    case "state":
      return c.states.length > 0;
  }
}

export type StateOf = (row: Row) => State | null;

function matches(row: Row, c: Condition, stateOf: StateOf | null): boolean {
  switch (c.op) {
    case "contains":
      return fold(cellText(row[c.column])).includes(fold(c.value));
    case "equals":
      return fold(cellText(row[c.column])) === fold(c.value);
    case "in": {
      const v = fold(cellText(row[c.column]));
      return c.values.some((x) => fold(x) === v);
    }
    case "range": {
      const n = toNumber(row[c.column]);
      return n !== null && (c.min === null || n >= c.min) && (c.max === null || n <= c.max);
    }
    case "is":
      return boolOf(row[c.column]) === c.value;
    case "state":
      if (!stateOf) return true;
      return c.states.includes(stateOf(row) as State);
  }
}

/** Columns the quick text box searches: the text columns of the reading. */
export function textColumns(r: Pick<Reading, "columns" | "rows">): string[] {
  return profile(r).filter((c) => c.type === "text").map((c) => c.name);
}

/** Column labels from the views below a filter, the views' key columns first. */
export interface ColumnLabels {
  labels: ReadonlyMap<string, string>;
  keys: readonly string[];
}

/** "Filtrar por patente, viaje…" from the labelled text columns the quick box searches; "Filtrar…" without labels. */
export function quickHint(textCols: readonly string[], names: ColumnLabels): string {
  const rank = (c: string) => (names.keys.includes(c) ? 0 : 1);
  const words = [...new Set(textCols.filter((c) => names.labels.has(c)).toSorted((a, b) => rank(a) - rank(b)).map((c) => names.labels.get(c)!.toLocaleLowerCase("es")))];
  if (!words.length) return "Filtrar…";
  return `Filtrar por ${words.slice(0, 2).join(", ")}${words.length > 2 ? "…" : ""}`;
}

/** True when the spec narrows anything. */
export const narrows = (s: FilterSpec) => s.text.trim() !== "" || s.conditions.some(isActive);

/**
 * The rows of `r` that pass every active condition and the quick text. The answer keeps the reading's time and
 * its `truncated` flag; `rowCount` becomes the rows kept. With nothing to narrow it returns `r` itself.
 */
export function applyFilter(r: Reading, s: FilterSpec, stateOf: StateOf | null = null): Reading {
  if (!narrows(s)) return r;
  const conditions = s.conditions.filter(isActive);
  const q = fold(s.text);
  const texts = q ? textColumns(r) : [];
  const rows = r.rows.filter((row) => {
    for (const c of conditions) if (!matches(row, c, stateOf)) return false;
    return !q || texts.some((col) => fold(cellText(row[col])).includes(q));
  });
  return { columns: r.columns, rows, at: r.at, rowCount: rows.length, truncated: r.truncated };
}

export type ColumnChoice = "text" | "in" | "range" | "is";

const FEW = 12;

/** How a condition on `name` is best written, from the rows received. */
export function choiceOf(r: Pick<Reading, "columns" | "rows">, name: string): ColumnChoice {
  const type = profile({ columns: [name], rows: r.rows })[0]?.type;
  if (type === "number") return "range";
  let filled = 0;
  let bools = 0;
  const seen = new Set<string>();
  for (const row of r.rows) {
    const v = row[name];
    if (v === null || v === undefined || v === "") continue;
    filled++;
    if (boolOf(v) !== null && (typeof v === "boolean" || typeof v === "string")) bools++;
    if (seen.size <= FEW) seen.add(fold(cellText(v)));
  }
  if (filled && bools === filled) return "is";
  if (type === "time") return "text";
  return seen.size > 0 && seen.size <= FEW && filled > seen.size ? "in" : "text";
}

/** Distinct values of a column with how many rows have each, most common first. */
export function valueCounts(r: Pick<Reading, "rows">, name: string, max = 50): { value: string; n: number }[] {
  const counts = new Map<string, { value: string; n: number }>();
  for (const row of r.rows) {
    const value = cellText(row[name]);
    if (value === "") continue;
    const k = fold(value);
    const c = counts.get(k);
    if (c) c.n++;
    else counts.set(k, { value, n: 1 });
  }
  return [...counts.values()].sort((a, b) => b.n - a.n || a.value.localeCompare(b.value, "es")).slice(0, max);
}

const STATE_NAMES: Record<State, string> = { ok: "Normal", aviso: "Aviso", critico: "Crítico", inactivo: "Sin señal" };

function rangeText(min: number | null, max: number | null): string {
  const f = (n: number) => n.toLocaleString("es");
  if (min !== null && max !== null) return `${f(min)}–${f(max)}`;
  return min !== null ? `≥ ${f(min)}` : `≤ ${f(max!)}`;
}

function listText(values: string[]): string {
  return values.length <= 2 ? values.join(", ") : `${values.slice(0, 2).join(", ")} +${values.length - 2}`;
}

export const conditionName = (c: Condition) => c.label?.trim() || (c.op === "state" ? "Estado" : c.column);

const yesNo = (v: boolean) => (v ? "sí" : "no");

/** A chip's text, such as "Patente: TTJV44" or "speed: 10–80". */
export function conditionText(c: Condition, names: Record<State, string> = STATE_NAMES): string {
  const name = conditionName(c);
  switch (c.op) {
    case "contains":
      return c.value.trim() ? `${name}: ${c.value.trim()}` : name;
    case "equals":
      return c.value.trim() ? `${name} = ${c.value.trim()}` : name;
    case "in":
      return c.values.length ? `${name}: ${listText(valueWords(c))}` : name;
    case "range":
      return isActive(c) ? `${name}: ${rangeText(c.min, c.max)}` : name;
    case "is":
      return c.value === null ? name : `${name}: ${yesNo(c.value)}`;
    case "state":
      return c.states.length ? `${name}: ${listText(c.states.map((s) => names[s]))}` : name;
  }
}

/** The values of an `in` condition in the words of its `names`, each word once; an empty value reads "vacío". */
export function valueWords(c: Extract<Condition, { op: "in" }>): string[] {
  return [...new Set(c.values.map((v) => c.names?.[v] ?? (v === "" ? "vacío" : v)))];
}

/** A new condition on `name` of the kind its values suggest. */
export function newCondition(r: Pick<Reading, "columns" | "rows"> | undefined, name: string): Condition {
  const choice = r ? choiceOf(r, name) : "text";
  if (choice === "range") return { op: "range", column: name, min: null, max: null };
  if (choice === "is") return { op: "is", column: name, value: null };
  if (choice === "in") return { op: "in", column: name, values: [] };
  return { op: "contains", column: name, value: "" };
}

/** "12 de 480 filas", and the query's own count when it sent fewer rows than it has. */
export function countText(shown: number, received: number, root: Pick<Reading, "rowCount" | "truncated">): string {
  const n = (x: number) => x.toLocaleString("es");
  const base = `${n(shown)} de ${n(received)} ${received === 1 ? "fila" : "filas"}`;
  return root.truncated ? `${base} recibidas, de ${n(root.rowCount)}` : base;
}
