import { queryKey, queryText, takesStatement, type BoardQuery, type ParameterType, type QueryKind, type QueryParameter } from "../../board/document";

/** A parameter row while it is edited; `key` only identifies the row. */
export interface ParamRow {
  key: string;
  name: string;
  type: ParameterType;
  required: boolean;
  value: string;
}

/** What the editor of a query node holds before it runs. */
export interface Draft {
  text: string;
  title: string;
  params: ParamRow[];
}

let rowSeq = 0;
export const rowKey = () => `p${++rowSeq}`;

export function draftOf(q: BoardQuery): Draft {
  return {
    text: queryText(q),
    title: q.title ?? "",
    params: q.parameters.map((p) => ({ key: rowKey(), name: p.name, type: p.type, required: !!p.required, value: p.value === undefined ? "" : String(p.value) })),
  };
}

/** Text typed in a value field as a value of `type`: `{}` when empty, null when it does not parse. */
export function parseValue(type: ParameterType, text: string): Pick<QueryParameter, "value"> | null {
  const t = text.trim();
  if (t === "") return {};
  if (type === "string") return { value: text };
  if (type === "number") return Number.isFinite(Number(t)) ? { value: Number(t) } : null;
  const low = t.toLowerCase();
  if (["true", "sí", "si"].includes(low)) return { value: true };
  if (["false", "no"].includes(low)) return { value: false };
  return null;
}

const NAME = /^[A-Za-z_]\w{0,127}$/;

/** The parameter of a row, null for a row without a name, or the message about its problem. */
function paramOf(row: ParamRow, seen: Set<string>): QueryParameter | string | null {
  const name = row.name.trim();
  if (!name) return null;
  if (!NAME.test(name)) return `«${name}»: un nombre de parámetro usa letras, dígitos y _, y no empieza con un dígito.`;
  if (seen.has(name)) return `«${name}» está dos veces.`;
  seen.add(name);
  const parsed = parseValue(row.type, row.value);
  if (!parsed) return `El valor de «${name}» no es ${row.type === "number" ? "un número" : "sí o no"}.`;
  if (row.required && parsed.value === undefined) return `«${name}» es obligatorio: dale un valor.`;
  return { name, type: row.type, ...(row.required ? { required: true } : {}), ...parsed };
}

const EMPTY: Record<QueryKind, string> = {
  SQL: "Escribe una consulta SQL.",
  HTTP_GET: "Escribe una ruta.",
  ODATA: "Escribe una consulta OData.",
  SOQL: "Escribe una consulta SOQL.",
  ODOO: "Escribe la consulta de Odoo en JSON.",
};

/** What is wrong with the JSON of an Odoo query, or null. Odoo checks the model, fields and domain. */
function odooProblem(text: string): string | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (e) {
    return `El JSON no es válido: ${e instanceof Error ? e.message : String(e)}.`;
  }
  const o = value as { model?: unknown; fields?: unknown };
  if (typeof value !== "object" || value === null || Array.isArray(value) || typeof o.model !== "string" || !Array.isArray(o.fields) || !o.fields.length) {
    return 'La consulta de Odoo es un objeto JSON con "model" y una lista "fields", como {"model": "sale.order", "fields": ["name"]}.';
  }
  return null;
}

/** The query parts of a draft, or the message about its first problem. */
export function partsOf(kind: BoardQuery["kind"], d: Draft): Pick<BoardQuery, "statement" | "path" | "parameters" | "title"> | string {
  const parameters: QueryParameter[] = [];
  const seen = new Set<string>();
  for (const row of d.params) {
    const p = paramOf(row, seen);
    if (typeof p === "string") return p;
    if (p) parameters.push(p);
  }
  if (!d.text.trim()) return EMPTY[kind];
  if (parameters.length && kind !== "SQL" && kind !== "HTTP_GET") return "Esta consulta no lleva parámetros: escribe los valores en la consulta.";
  const odoo = kind === "ODOO" ? odooProblem(d.text) : null;
  if (odoo) return odoo;
  const text = takesStatement(kind) ? { statement: d.text } : { path: d.text.trim() };
  return { ...text, parameters, ...(d.title.trim() ? { title: d.title.trim() } : {}) };
}

/** Whether running the draft would change what the board keeps. */
export function differs(q: BoardQuery, parts: ReturnType<typeof partsOf>): boolean {
  if (typeof parts === "string") return true;
  const next = { ...q, ...parts };
  return queryKey(next) !== queryKey(q) || (next.title ?? "") !== (q.title ?? "") || (takesStatement(q.kind) ? next.statement !== q.statement : next.path !== q.path);
}

/** Drafts survive folding the node and switching boards for this session; the board keeps only what ran. */
export const drafts = new Map<string, Draft>();

/** The draft without row keys, to compare it with what the board keeps. */
export function sameDraft(a: Draft, b: Draft): boolean {
  const plain = (d: Draft) => JSON.stringify([d.text, d.title, d.params.map(({ key: _k, ...p }) => p)]);
  return plain(a) === plain(b);
}
