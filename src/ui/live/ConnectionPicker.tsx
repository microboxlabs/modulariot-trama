import type { BoardQuery, QueryKind } from "../../board/document";
import { emptyQuery } from "../../board/query";
import type { BoardStore } from "../../board/store";
import { typeOf } from "../../connections/registry";
import type { Connection } from "../../dashboard/server";
import type { LiveClient } from "../../live/client";
import { isBlank, kindOfConnection, rememberConnection } from "./catalog";

interface Props {
  store: BoardStore;
  live: LiveClient;
  queryId: string;
  query: BoardQuery;
  /** Connections the query can move to (`choicesFor`). */
  options: Connection[];
  compact?: boolean;
}

const ALL = "all:";

/** The kind of query the connection `to` runs, and its shortest refresh in seconds. */
function targetOf(known: readonly Connection[] | null, to: string): { kind?: QueryKind; floor: number } {
  const target = known?.find((c) => c.id === to);
  return target ? { kind: kindOfConnection(target), floor: typeOf(target.type).minRefreshSeconds ?? 0 } : { floor: 0 };
}

/** A blank query of `kind` on `to`, with the title, pause and refresh of `q`. */
function retyped(q: BoardQuery, to: string, kind: QueryKind, floor: number): BoardQuery {
  const refresh = { ...q.refresh, everySeconds: Math.max(q.refresh.everySeconds, floor) };
  return { ...emptyQuery(to, kind), refresh, ...(q.title ? { title: q.title } : {}), ...(q.paused ? { paused: true } : {}) };
}

/**
 * Points one query, or every query of the same kind that named the same missing connection, at `to`, as one step.
 * A blank query moved to a connection of another kind becomes a blank query of that kind.
 */
export function pointQueries(store: BoardStore, queryId: string, to: string, everyone: boolean, known: readonly Connection[] | null) {
  const from = store.get().queries[queryId]?.connectionId;
  const { kind, floor } = targetOf(known, to);
  store.edit((d) => {
    for (const [id, q] of Object.entries(d.queries)) {
      if (kind && kind !== q.kind) {
        if (id === queryId && isBlank(q)) d.queries[id] = retyped(q, to, kind, floor);
      } else if (id === queryId || (everyone && q.connectionId === from)) q.connectionId = to;
    }
  });
  rememberConnection(to, known);
}

/**
 * The query's connection. When it does not exist on this computer, the list
 * also offers to fix every query that named it.
 */
export function ConnectionPicker({ store, live, queryId, query, options, compact }: Readonly<Props>) {
  const known = live.connections;
  const missing = !!known && !known.some((c) => c.id === query.connectionId);
  const others = missing ? Object.entries(store.get().queries).filter(([id, q]) => id !== queryId && q.connectionId === query.connectionId).length : 0;

  const onChange = (value: string) => {
    if (!value) return;
    const everyone = value.startsWith(ALL);
    pointQueries(store, queryId, everyone ? value.slice(ALL.length) : value, everyone, known);
  };

  return (
    <select
      className={compact ? "qn-picker compact" : "qn-picker"}
      aria-label="Conexión de la consulta"
      value={missing ? "" : query.connectionId}
      onFocus={() => void live.reloadConnections()}
      onChange={(e) => onChange(e.target.value)}
      data-missing={missing ? "" : undefined}
    >
      {missing && <option value="">{compact ? "Elegir conexión…" : "Falta la conexión: elige una de este equipo"}</option>}
      {!known && <option value={query.connectionId}>Cargando…</option>}
      {missing && others > 0 ? (
        <>
          <optgroup label="Solo esta consulta">
            {options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </optgroup>
          <optgroup label={`Esta y ${others} ${others === 1 ? "consulta más" : "consultas más"} con la misma conexión`}>
            {options.filter((c) => kindOfConnection(c) === query.kind).map((c) => <option key={c.id} value={ALL + c.id}>{c.name}</option>)}
          </optgroup>
        </>
      ) : (
        options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)
      )}
      {known && options.length === 0 && <option value="" disabled>No hay conexiones de este tipo; créalas en Ajustes › Conexiones</option>}
    </select>
  );
}
