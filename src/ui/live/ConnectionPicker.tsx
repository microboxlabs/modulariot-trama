import type { BoardQuery } from "../../board/document";
import type { BoardStore } from "../../board/store";
import type { Connection } from "../../dashboard/server";
import type { LiveClient } from "../../live/client";
import { rememberConnection } from "./catalog";

interface Props {
  store: BoardStore;
  live: LiveClient;
  queryId: string;
  query: BoardQuery;
  /** Connections of the query's kind. */
  options: Connection[];
  compact?: boolean;
}

const ALL = "all:";

/** Points one query, or every query that named the same missing connection, at `to`, as one step. */
export function pointQueries(store: BoardStore, queryId: string, to: string, everyone: boolean, known: readonly Connection[] | null) {
  const from = store.get().queries[queryId]?.connectionId;
  store.edit((d) => {
    for (const [id, q] of Object.entries(d.queries)) {
      if (id === queryId || (everyone && q.connectionId === from)) q.connectionId = to;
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
            {options.map((c) => <option key={c.id} value={ALL + c.id}>{c.name}</option>)}
          </optgroup>
        </>
      ) : (
        options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)
      )}
      {known && options.length === 0 && <option value="" disabled>No hay conexiones de este tipo; créalas en Ajustes › Conexiones</option>}
    </select>
  );
}
