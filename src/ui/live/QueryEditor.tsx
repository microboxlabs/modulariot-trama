import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_TIMEOUT_S, MAX_REFRESH_S, MAX_TIMEOUT_S, MIN_REFRESH_S, MIN_TIMEOUT_S, queryText, timeoutOf, type BoardQuery, type ParameterType, type ParameterValue, type QueryKind } from "../../board/document";
import { fitView } from "../../board/kinds/fit";
import { fromOperation, queryBody, valuesOf, viewsOf, type StoredOperation } from "../../board/query";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import { localServer, type Connection } from "../../dashboard/server";
import { errorText, runText, shownStatus, STATUS_LABEL, toFailure, type LiveClient, type LiveFailure, type QueryState } from "../../live/client";
import { ago, cellText, profile, type Reading } from "../../live/data";
import { ServiceMark, StatusIcon } from "../connections/marks";
import { typeOf } from "../../connections/registry";
import { compatible, operationsOf } from "./catalog";
import { ConnectionPicker } from "./ConnectionPicker";
import { RefreshFloor } from "../planContext";
import { SqlField } from "./SqlField";
import { draftOf, drafts, partsOf, rowKey, sameDraft, type Draft, type ParamRow } from "./draft";

const PROBE_ROWS = 200;
const SHOWN_ROWS = 5;
const TYPE_LABEL: Record<ParameterType, string> = { string: "Texto", number: "Número", boolean: "Sí/No" };
const COLUMN_TYPE = { time: "fecha", number: "número", text: "texto" } as const;

interface Props {
  store: BoardStore;
  view: BoardView;
  live: LiveClient;
  nodeId: string;
  queryId: string;
  query: BoardQuery;
  state: QueryState | undefined;
}

interface Probe {
  reading?: Reading;
  error?: LiveFailure;
  /** The text that ran, for the error position. */
  text?: string;
  busy: boolean;
}

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

const STATEMENT: Partial<Record<QueryKind, { label: string; placeholder: string }>> = {
  ODATA: { label: "Consulta OData: servicio, entity set y opciones", placeholder: "API_SALES_ORDER_SRV/A_SalesOrder?$select=SalesOrder,SoldToParty&$filter=SalesOrganization eq 'CL10'" },
  ODOO: { label: "Consulta de Odoo en JSON", placeholder: '{"model": "sale.order", "fields": ["name", "amount_total"], "domain": [["state", "=", "sale"]]}' },
};

const runOnCmdEnter = (onRun: () => void) => (e: React.KeyboardEvent) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    onRun();
  }
};

function StatementField({ kind, draft, onDraft, onRun }: Readonly<{ kind: QueryKind; draft: Draft; onDraft: (d: Draft) => void; onRun: () => void }>) {
  const { label, placeholder } = STATEMENT[kind]!;
  const onKeyDown = runOnCmdEnter(onRun);
  return (
    <label className="qn-field">
      <span>{label}</span>
      <textarea className="mono qn-sql" data-scroll="" rows={5} value={draft.text} onChange={(e) => onDraft({ ...draft, text: e.target.value })} onKeyDown={onKeyDown} spellCheck={false} autoCapitalize="off" placeholder={placeholder} data-query-text="" />
      {kind === "ODOO" && <span className="qn-hint">"model" y "fields" son obligatorios; "domain", "order", "limit" y "context", opcionales. Un campo many2one trae también la columna campo.name. ⌘↵ ejecuta.</span>}
    </label>
  );
}

function TextField({ query, connection, draft, onDraft, onRun, failure }: Readonly<{ query: BoardQuery; connection: Connection | undefined; draft: Draft; onDraft: (d: Draft) => void; onRun: () => void; failure: LiveFailure | undefined }>) {
  if (query.kind === "SQL" || query.kind === "SOQL") {
    return <SqlField connection={connection} text={draft.text} onText={(text) => onDraft({ ...draft, text })} onRun={onRun} failure={failure} soql={query.kind === "SOQL"} />;
  }
  if (STATEMENT[query.kind]) return <StatementField kind={query.kind} draft={draft} onDraft={onDraft} onRun={onRun} />;
  const onKeyDown = runOnCmdEnter(onRun);
  return (
    <label className="qn-field">
      <span>Ruta GET{connection ? `, relativa a ${connection.target}` : ""}</span>
      <input className="mono" value={draft.text} onChange={(e) => onDraft({ ...draft, text: e.target.value })} onKeyDown={onKeyDown} spellCheck={false} autoCapitalize="off" placeholder="rpc/viajes_por_dia" data-query-text="" />
    </label>
  );
}

function ParamEditor({ draft, onDraft }: Readonly<{ draft: Draft; onDraft: (d: Draft) => void }>) {
  const set = (key: string, patch: Partial<ParamRow>) => onDraft({ ...draft, params: draft.params.map((p) => (p.key === key ? { ...p, ...patch } : p)) });
  return (
    <div className="qn-field">
      <span>Parámetros</span>
      {draft.params.map((p) => (
        <div key={p.key} className="qn-param">
          <input className="mono" placeholder="nombre" aria-label="Nombre del parámetro" value={p.name} onChange={(e) => set(p.key, { name: e.target.value })} spellCheck={false} autoCapitalize="off" />
          <select aria-label="Tipo" value={p.type} onChange={(e) => set(p.key, { type: e.target.value as ParameterType })}>
            {(Object.keys(TYPE_LABEL) as ParameterType[]).map((t) => <option key={t} value={t}>{TYPE_LABEL[t]}</option>)}
          </select>
          <input className="mono" placeholder={p.type === "boolean" ? "sí o no" : "valor"} aria-label={`Valor de ${p.name || "parámetro"}`} value={p.value} onChange={(e) => set(p.key, { value: e.target.value })} spellCheck={false} autoCapitalize="off" />
          <label className="qn-check" title="La consulta no corre sin valor">
            <input type="checkbox" checked={p.required} onChange={(e) => set(p.key, { required: e.target.checked })} />
            <span>Oblig.</span>
          </label>
          <button type="button" className="link qn-danger" aria-label={`Quitar ${p.name || "parámetro"}`} onClick={() => onDraft({ ...draft, params: draft.params.filter((x) => x.key !== p.key) })}>Quitar</button>
        </div>
      ))}
      <button type="button" className="link qn-add" onClick={() => onDraft({ ...draft, params: [...draft.params, { key: rowKey(), name: "", type: "string", required: false, value: "" }] })}>Agregar parámetro</button>
    </div>
  );
}

function Preview({ reading, live }: Readonly<{ reading: Reading; live: boolean }>) {
  const columns = useMemo(() => profile(reading), [reading]);
  const rows = reading.rows.slice(0, SHOWN_ROWS);
  const n = reading.rowCount;
  return (
    <div className="qn-preview">
      <div className="qn-preview-head">
        {n.toLocaleString("es")} {n === 1 ? "fila" : "filas"} · {reading.columns.length} columnas{live ? "" : " · prueba"}
      </div>
      <div className="qn-table-wrap" data-scroll="">
        <table className="qn-table">
          <thead>
            <tr>{columns.map((c) => <th key={c.name}>{c.name}<small>{COLUMN_TYPE[c.type]}</small></th>)}</tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={JSON.stringify(row)}>{reading.columns.map((c) => <td key={c}>{cellText(row[c])}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Line and column of a 1-based character position in `statement`. */
export function lineColumn(statement: string, position: number): { line: number; column: number } {
  const before = [...statement].slice(0, position - 1).join("");
  const lines = before.split("\n");
  return { line: lines.length, column: [...lines.at(-1)!].length + 1 };
}

function ErrorBox({ error, statement }: Readonly<{ error: LiveFailure; statement: string }>) {
  const [copied, setCopied] = useState(false);
  const where = error.position ? lineColumn(statement, error.position) : null;
  const text = where ? `${errorText(error)}\nlínea ${where.line}, columna ${where.column}` : errorText(error);
  return (
    <div className="qn-error" role="alert">
      <pre data-scroll="">{text}</pre>
      <button className="link" onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}>{copied ? "Copiado" : "Copiar error"}</button>
    </div>
  );
}

function OperationPicker({ connectionId, onPick }: Readonly<{ connectionId: string; onPick: (op: StoredOperation) => void }>) {
  const [list, setList] = useState<StoredOperation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    operationsOf(localServer(), connectionId).then(
      (l) => alive && setList(l),
      (e) => alive && setError(e instanceof Error ? e.message : String(e)),
    );
    return () => {
      alive = false;
    };
  }, [connectionId]);
  if (error) return <p className="qn-hint bad">{error}</p>;
  if (!list) return <p className="qn-hint">Cargando operaciones…</p>;
  if (!list.length) return <p className="qn-hint">Esta conexión no tiene operaciones guardadas.</p>;
  return (
    <ul className="qn-ops" aria-label="Operaciones guardadas">
      {list.map((op) => (
        <li key={op.id}>
          <button type="button" onClick={() => onPick(op)}>
            <strong>{op.name}</strong>
            <span className="mono">{(op.statement ?? op.path ?? "").split("\n")[0].slice(0, 80)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export function togglePause(store: BoardStore, queryId: string) {
  store.edit((d) => {
    const q = d.queries[queryId];
    if (!q) return;
    if (q.paused) delete q.paused;
    else q.paused = true;
  });
}

function scheduleText(query: BoardQuery, state: QueryState | undefined, now: number): string {
  if (query.paused) return "En pausa";
  const status = shownStatus(state, now);
  const parts = [STATUS_LABEL[status]];
  if (state?.readingAt) parts.push(`lectura ${ago(Date.parse(state.readingAt), now)}${state.origin === "cache" ? " (guardada)" : ""}`);
  const run = runText(state, now);
  if (run) parts.push(run);
  const next = state?.nextRunAt ? Math.max(0, Math.round((Date.parse(state.nextRunAt) - now) / 1000)) : null;
  if (next !== null && status !== "cargando" && !state?.runningSince) parts.push(`próxima en ${next} s`);
  return parts.join(" · ");
}

function minimumText(minEvery: number, typeFloor: number, floor: { seconds: number; plan: string | null }): string {
  return floor.plan && floor.seconds > typeFloor ? `s (mínimo ${minEvery} en tu plan ${floor.plan})` : `s (mínimo ${minEvery})`;
}

function shownReading(probe: Probe, state: QueryState | undefined): { reading: Reading; live: boolean } | null {
  const liveAt = state?.reading ? Date.parse(state.reading.at) : -Infinity;
  if (probe.reading && Date.parse(probe.reading.at) >= liveAt) return { reading: probe.reading, live: false };
  return state?.reading ? { reading: state.reading, live: true } : null;
}

function PreparationActions({ dirty, onSave }: Readonly<{ dirty: boolean; onSave: () => void }>) {
  return (
    <>
      <div className="qn-actions">
        <button className="primary small" disabled={!dirty} onClick={onSave} title="⌘↵">Guardar</button>
      </div>
      <p className="qn-status">
        {dirty ? "Cambios sin guardar · " : ""}
        Se lee al preparar los datos: conecta esta consulta a una fuente de la preparación.
      </p>
    </>
  );
}

/** The open query node: connection, text, parameters, interval, actions, a few rows and the error. Editing does not run; Ejecutar does. */
export function QueryEditor({ store, view, live, nodeId, queryId, query, state }: Readonly<Props>) {
  const now = useNow();
  const floor = useContext(RefreshFloor);
  const [draft, setDraft] = useState<Draft>(() => drafts.get(nodeId) ?? draftOf(query));
  const [probe, setProbe] = useState<Probe>({ busy: false });
  const [picking, setPicking] = useState(false);
  const [every, setEvery] = useState(String(query.refresh.everySeconds));
  const [limit, setLimit] = useState(String(timeoutOf(query)));
  const connections = live.connections;
  const connection = connections?.find((c) => c.id === query.connectionId);
  const connectionType = connection ? typeOf(connection.type) : undefined;
  const typeFloor = Math.max(MIN_REFRESH_S, connectionType?.minRefreshSeconds ?? 0);
  const preparationOnly = !!connectionType?.preparationOnly;
  const minEvery = Math.max(typeFloor, floor.seconds);
  const committed = useRef(query);

  useEffect(() => setEvery(String(query.refresh.everySeconds)), [query.refresh.everySeconds]);
  useEffect(() => setLimit(String(timeoutOf(query))), [query.refresh.timeoutSeconds]);
  useEffect(() => {
    // Undo, redo or the agent changed the text: the editor follows unless the person has unsaved typing.
    const before = committed.current;
    committed.current = query;
    const mine = drafts.get(nodeId);
    if (!mine || sameDraft(mine, draftOf(before))) {
      drafts.delete(nodeId);
      setDraft(draftOf(query));
    }
  }, [query, nodeId]);

  const editDraft = (d: Draft) => {
    drafts.set(nodeId, d);
    setDraft(d);
    view.redraw();
  };
  const parts = partsOf(query.kind, draft);
  const dirty = !sameDraft(draft, draftOf(query));

  const edit = (fn: (q: BoardQuery) => void) =>
    store.edit((d) => {
      const q = d.queries[queryId];
      if (q) fn(q);
    });

  const keep = (p: Exclude<typeof parts, string>) => (d: BoardQuery) => {
    delete d.statement;
    delete d.path;
    delete d.title;
    Object.assign(d, p);
  };

  const run = () => {
    if (typeof parts === "string") {
      setProbe({ busy: false, error: { at: new Date().toISOString(), kind: "invalid", message: parts } });
      return;
    }
    if (preparationOnly) {
      edit(keep(parts));
      drafts.delete(nodeId);
      setProbe({ busy: false });
      return;
    }
    const next: BoardQuery = { ...query, ...parts };
    setProbe((p) => ({ ...p, busy: true }));
    localServer()
      .runQuery(query.connectionId, queryBody(next), valuesOf(next), PROBE_ROWS, { timeoutSeconds: timeoutOf(query), liveKey: live.keyOf(next) })
      .then((r) => {
        const reading: Reading = { ...r, at: new Date().toISOString() };
        setProbe({ busy: false, reading });
        store.edit((d) => {
          const q = d.queries[queryId];
          if (!q) return;
          keep(parts)(q);
          for (const v of viewsOf(d, nodeId)) {
            const fitted = fitView(v.view, reading);
            if (fitted) d.nodes[v.id].view = fitted;
          }
        });
        drafts.delete(nodeId);
      })
      .catch((e: unknown) => setProbe({ busy: false, error: toFailure(e), text: draft.text }));
  };

  const commitEvery = () => {
    const n = Math.round(Number(every));
    if (!Number.isFinite(n)) return setEvery(String(query.refresh.everySeconds));
    if (n === query.refresh.everySeconds) return setEvery(String(n));
    const v = Math.min(MAX_REFRESH_S, Math.max(minEvery, n));
    setEvery(String(v));
    if (v !== query.refresh.everySeconds) edit((q) => (q.refresh.everySeconds = v));
  };

  const commitLimit = () => {
    const n = Math.round(Number(limit));
    if (!Number.isFinite(n)) return setLimit(String(timeoutOf(query)));
    const v = Math.min(MAX_TIMEOUT_S, Math.max(MIN_TIMEOUT_S, n));
    setLimit(String(v));
    if (v === timeoutOf(query)) return;
    edit((q) => {
      if (v === DEFAULT_TIMEOUT_S) delete q.refresh.timeoutSeconds;
      else q.refresh.timeoutSeconds = v;
    });
  };

  const pick = (op: StoredOperation) => {
    const from = fromOperation(op);
    editDraft({ ...draftOf({ ...query, ...from }), title: draft.title || op.name });
    setPicking(false);
  };

  const shown = shownReading(probe, state);
  const failure = probe.error ?? (probe.reading ? undefined : state?.error);
  const failedText = probe.error ? (probe.text ?? "") : (query.statement ?? "");
  const options = compatible(connections, query.kind);

  return (
    <div className="qn-body" data-scroll="">
      <div className="qn-row">
        {connection ? <ServiceMark type={connection.type} size={22} /> : <span className="qn-mark-missing" aria-hidden="true" />}
        <ConnectionPicker store={store} live={live} queryId={queryId} query={query} options={options} />
        {connection && <StatusIcon status={connection.status} label={connection.status} />}
      </div>
      <label className="qn-field">
        <span>Nombre</span>
        <input value={draft.title} maxLength={200} placeholder="Opcional, por ejemplo Temperatura por sala" onChange={(e) => editDraft({ ...draft, title: e.target.value })} />
      </label>
      <TextField query={query} connection={connection} draft={draft} onDraft={editDraft} onRun={run} failure={failedText === draft.text ? failure : undefined} />
      <div className="qn-links">
        <button type="button" className="link" disabled={!connection} onClick={() => setPicking(!picking)}>{picking ? "Cerrar operaciones" : "Copiar desde operación guardada…"}</button>
      </div>
      {picking && connection && <OperationPicker connectionId={connection.id} onPick={pick} />}
      {preparationOnly ? (
        <PreparationActions dirty={dirty} onSave={run} />
      ) : (
        <>
          <ParamEditor draft={draft} onDraft={editDraft} />
          <div className="qn-row qn-every">
            <label htmlFor={`qe-${nodeId}`}>Actualizar cada</label>
            <input id={`qe-${nodeId}`} inputMode="numeric" value={every} onChange={(e) => setEvery(e.target.value)} onBlur={commitEvery} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
            <span>{minimumText(minEvery, typeFloor, floor)}</span>
          </div>
          <div className="qn-row qn-every">
            <label htmlFor={`qt-${nodeId}`}>Límite de tiempo</label>
            <input id={`qt-${nodeId}`} inputMode="numeric" value={limit} onChange={(e) => setLimit(e.target.value)} onBlur={commitLimit} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
            <span>s (hasta {MAX_TIMEOUT_S})</span>
          </div>
          <div className="qn-actions">
            <button className="primary small" disabled={probe.busy || !connection} onClick={run} title="⌘↵">{probe.busy ? "Ejecutando…" : "Ejecutar"}</button>
            <button className="secondary small" disabled={!connection || dirty} onClick={() => live.refresh(queryId)}>Actualizar ahora</button>
            <button className="secondary small" onClick={() => togglePause(store, queryId)}>{query.paused ? "Reanudar" : "Pausar"}</button>
            <button className="secondary small" onClick={() => view.onPalette?.({ viewsOnly: true, queryNodeId: nodeId })}>Agregar vista…</button>
          </div>
          <p className="qn-status">
            {dirty ? "Cambios sin ejecutar · la pizarra sigue con la última consulta que corrió · " : ""}
            {scheduleText(query, state, now)}
          </p>
        </>
      )}
      {failure && <ErrorBox error={failure} statement={failedText} />}
      {shown && <Preview reading={shown.reading} live={shown.live} />}
    </div>
  );
}

/** The open query node in view mode: what it reads, how often, its state and a few rows. */
function parameterText(value: ParameterValue | undefined): string {
  if (typeof value === "boolean") return value ? "sí" : "no";
  return String(value ?? "sin valor");
}

export function QueryReader({ live, queryId, query, state }: Readonly<{ live: LiveClient; queryId: string; query: BoardQuery; state: QueryState | undefined }>) {
  const now = useNow();
  const connection = live.connections?.find((c) => c.id === query.connectionId);
  const text = queryText(query);
  return (
    <div className="qn-body" data-scroll="">
      <div className="qn-row">
        {connection ? <ServiceMark type={connection.type} size={22} /> : <span className="qn-mark-missing" aria-hidden="true" />}
        <span className="qn-read-name">{connection?.name ?? "Sin conexión"}</span>
        {connection && <StatusIcon status={connection.status} label={connection.status} />}
      </div>
      {query.title && <p className="qn-read-title">{query.title}</p>}
      <pre className="mono qn-read-text" data-scroll="">{text || "Sin consulta"}</pre>
      {query.parameters.length > 0 && (
        <p className="qn-hint">{query.parameters.map((p) => `${p.name} = ${parameterText(p.value)}`).join(" · ")}</p>
      )}
      {connection && typeOf(connection.type).preparationOnly ? (
        <p className="qn-status">Se lee al preparar los datos</p>
      ) : (
        <>
          <div className="qn-actions">
            <button className="secondary small" disabled={!connection} onClick={() => live.refresh(queryId)}>Actualizar ahora</button>
          </div>
          <p className="qn-status">Cada {query.refresh.everySeconds} s · límite {timeoutOf(query)} s · {scheduleText(query, state, now)}</p>
        </>
      )}
      {state?.error && <ErrorBox error={state.error} statement={query.statement ?? ""} />}
      {state?.reading && <Preview reading={state.reading} live />}
    </div>
  );
}
