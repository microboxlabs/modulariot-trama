import { typeOf } from "../../connections/registry";
import type { BoardQuery, QueryKind } from "../../board/document";
import type { StoredOperation } from "../../board/query";
import type { Connection, DashboardServer } from "../../dashboard/server";

const LAST = "trama:last-connection";

/** The operation kind a connection runs, or undefined when its type runs none. */
export const kindOfConnection = (c: Pick<Connection, "type">): QueryKind | undefined => typeOf(c.type).operation;

/** Connections a query of `kind` can move to. */
export const compatible = (list: readonly Connection[] | null, kind: QueryKind) => (list ?? []).filter((c) => kindOfConnection(c) === kind);

/** A query with no text and no parameters yet. */
export const isBlank = (q: Pick<BoardQuery, "statement" | "path" | "parameters">) => !(q.statement ?? q.path ?? "").trim() && q.parameters.length === 0;

/** Connections a query can move to: every one that runs queries while the query is blank, else those of its kind. */
export const choicesFor = (list: readonly Connection[] | null, q: BoardQuery) =>
  isBlank(q) ? (list ?? []).filter((c) => kindOfConnection(c)) : compatible(list, q.kind);

/**
 * The stored operations of a connection, read from the server on every call.
 * A list kept for the session went stale when an operation was added in
 * Conexiones after the first read.
 */
export async function operationsOf(server: Pick<DashboardServer, "listOperations">, connectionId: string): Promise<StoredOperation[]> {
  const list = await server.listOperations(connectionId);
  return list.map((o) => ({ id: o.id, kind: o.kind, name: o.name, statement: o.statement, path: o.path, parameters: o.parameters }));
}

/** Connection ids as the dashboard server makes them; anything else in storage is ignored. */
const CONNECTION_ID = /^[\w.:-]{1,128}$/;

export function lastConnection(): string | null {
  try {
    const id = localStorage.getItem(LAST);
    return id && CONNECTION_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Remembers a connection of `known` as the default for new queries; other ids are not stored. */
export function rememberConnection(id: string, known: readonly Connection[] | null) {
  const c = known?.find((x) => x.id === id);
  if (!c || !CONNECTION_ID.test(c.id)) return;
  try {
    localStorage.setItem(LAST, c.id);
  } catch {
    // Private windows refuse storage; the choice is only a default.
  }
}

/** The connection a new query starts on: the last one used if it still exists, else the first that runs queries live. */
export function startConnection(list: readonly Connection[] | null): Connection | undefined {
  const runs = (list ?? []).filter((c) => kindOfConnection(c));
  return runs.find((c) => c.id === lastConnection()) ?? runs.find((c) => !typeOf(c.type).preparationOnly) ?? runs[0];
}
