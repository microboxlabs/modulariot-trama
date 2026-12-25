import type { Completion } from "@codemirror/autocomplete";
import type { SQLNamespace } from "@codemirror/lang-sql";
import { localServer, type DataSourceKind, type DbSchema } from "../../dashboard/server";

/** PROJECT: the project's data engine, whose SQL follows PostgreSQL. SALESFORCE: SOQL. */
export type SqlDialectId = "POSTGRESQL" | "MYSQL" | "MARIADB" | "SQLITE" | "PROJECT" | "SALESFORCE";

export const isSqlDialect = (t: string | undefined): t is SqlDialectId =>
  t === "POSTGRESQL" || t === "MYSQL" || t === "MARIADB" || t === "SQLITE" || t === "PROJECT" || t === "SALESFORCE";

const quoteOf = (d: SqlDialectId) => (d === "MYSQL" || d === "MARIADB" ? "`" : '"');

function plainName(d: SqlDialectId): RegExp {
  if (d === "MYSQL" || d === "MARIADB") return /^[a-z_][a-z_\d$]*$/i;
  if (d === "SALESFORCE") return /^\w+$/;
  return /^[a-z_][a-z_\d]*$/;
}

/** A completion that inserts the name quoted when the engine would fold or reject it bare. */
function named(label: string, type: string, detail: string, d: SqlDialectId, info?: string): Completion {
  const plain = plainName(d);
  const q = quoteOf(d);
  const c: Completion = plain.test(label) ? { label, type, detail } : { label, type, detail, apply: `${q}${label}${q}` };
  return info ? { ...c, info } : c;
}

/** The schema as lang-sql's completion namespace: schema → table → columns, with types as details. */
export function namespaceOf(s: DbSchema, d: SqlDialectId): SQLNamespace {
  const out: Record<string, SQLNamespace> = {};
  for (const ns of s.schemas) {
    const tables: Record<string, SQLNamespace> = {};
    for (const t of ns.tables) {
      tables[t.name] = {
        self: named(t.name, "type", t.kind === "view" ? "vista" : "tabla", d, t.description),
        children: t.columns.map((c) => named(c.name, "property", c.type, d, c.description)),
      };
    }
    out[ns.name] = { self: named(ns.name, "namespace", "esquema", d), children: tables };
  }
  return out;
}

export function schemaSummary(s: DbSchema): string {
  const tables = s.schemas.reduce((n, ns) => n + ns.tables.length, 0);
  return `${tables.toLocaleString("es")} ${tables === 1 ? "tabla" : "tablas"}${s.truncated ? " (recortado)" : ""}`;
}

/** The UTF-16 offset of a 1-based character position, as PostgreSQL counts them. */
export function offsetOfPosition(text: string, position: number): number {
  let chars = 0;
  for (let i = 0; i < text.length; ) {
    chars += 1;
    if (chars === position) return i;
    i += (text.codePointAt(i) ?? 0) > 0xffff ? 2 : 1;
  }
  return text.length;
}

const TTL_MS = 10 * 60_000;
const cache = new Map<string, { p: Promise<DbSchema>; at: number }>();

/** The schema of a connection, read again after ten minutes or when `refresh`. */
export function schemaOf(connectionId: string, type: DataSourceKind, refresh = false): Promise<DbSchema> | null {
  if (!isSqlDialect(type)) return null;
  const hit = cache.get(connectionId);
  if (hit && !refresh && Date.now() - hit.at < TTL_MS) return hit.p;
  const p = localServer().connectionSchema(connectionId, refresh);
  p.catch(() => cache.delete(connectionId));
  cache.set(connectionId, { p, at: Date.now() });
  return p;
}
