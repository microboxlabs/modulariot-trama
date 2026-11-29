import { typeOf } from "../../connections/registry";
import type { QueryKind } from "../../board/document";
import type { StoredOperation } from "../../board/query";
import type { Connection, DashboardServer } from "../../dashboard/server";

const LAST = "trama:last-connection";

/** The operation kind a connection runs, or undefined when its type runs none. */
export const kindOfConnection = (c: Pick<Connection, "type">): QueryKind | undefined => typeOf(c.type).operation;

/** Connections a query of `kind` can move to. */
export const compatible = (list: readonly Connection[] | null, kind: QueryKind) => (list ?? []).filter((c) => kindOfConnection(c) === kind);

/**
 * The stored operations of a connection, read from the server on every call.
 * A list kept for the session went stale when an operation was added in
 * Conexiones after the first read.
 */
export async function operationsOf(server: Pick<DashboardServer, "listOperations">, connectionId: string): Promise<StoredOperation[]> {
  const list = await server.listOperations(connectionId);
  return list.map((o) => ({ id: o.id, kind: o.kind, name: o.name, statement: o.statement, path: o.path, parameters: o.parameters }));
}

export function lastConnection(): string | null {
  try {
    return localStorage.getItem(LAST);
  } catch {
    return null;
  }
}

export function rememberConnection(id: string) {
  try {
    localStorage.setItem(LAST, id);
  } catch {
    // Private windows refuse storage; the choice is only a default.
  }
}

/** The connection a new query starts on: the last one used if it still exists, else the first that runs queries. */
export function startConnection(list: readonly Connection[] | null): Connection | undefined {
  const runs = (list ?? []).filter((c) => kindOfConnection(c));
  return runs.find((c) => c.id === lastConnection()) ?? runs[0];
}
