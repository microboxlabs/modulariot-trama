import { useEffect, useRef, useState } from "react";
import { MAX_REFRESH_S, MIN_REFRESH_S, type BoardQuery, type LiveNode, type ParameterValue } from "../../board/document";
import type { BoardStore } from "../../board/store";
import { shownStatus, STATUS_LABEL, type LiveClient, type QueryState } from "../../live/client";
import { ago } from "../../live/data";
import type { Connection, Operation } from "../../dashboard/server";

function useNow(ms = 1000) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

function errorText(s: QueryState): string {
  const e = s.error;
  if (!e) return "";
  return [
    e.message,
    [e.stage && `etapa ${e.stage}`, e.engineCode && `código ${e.engineCode}`, e.status && `HTTP ${e.status}`, `tipo ${e.kind}`].filter(Boolean).join(" · "),
    e.detail,
    `a las ${new Date(e.at).toLocaleTimeString("es")}`,
  ]
    .filter(Boolean)
    .join("\n");
}

interface Props {
  node: LiveNode;
  query: BoardQuery | undefined;
  state: QueryState | undefined;
  connection: Connection | undefined;
  operation: Operation | undefined;
  expanded: boolean;
  onToggle: () => void;
  store: BoardStore;
  live: LiveClient;
}

/** The query under a live node: state, name and age collapsed; details, interval and actions expanded. */
export function QueryChip({ node, query, state, connection, operation, expanded, onToggle, store, live }: Readonly<Props>) {
  const now = useNow();
  const status = shownStatus(state, now);
  const name = operation?.name ?? query?.operationId ?? "Consulta";
  const when = state?.readingAt ? ago(Date.parse(state.readingAt), now) : STATUS_LABEL[status];
  const [every, setEvery] = useState(String(query?.refresh.everySeconds ?? ""));
  const [copied, setCopied] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const keep = (e: Event) => e.stopPropagation();
    el.addEventListener("keydown", keep);
    el.addEventListener("pointerdown", keep);
    return () => {
      el.removeEventListener("keydown", keep);
      el.removeEventListener("pointerdown", keep);
    };
  }, []);
  useEffect(() => setEvery(String(query?.refresh.everySeconds ?? "")), [query?.refresh.everySeconds]);

  const editQuery = (fn: (q: BoardQuery) => void) =>
    store.edit((d) => {
      const q = d.queries[node.queryId];
      if (q) fn(q);
    });
  const commitEvery = () => {
    const n = Math.round(Number(every));
    if (!Number.isFinite(n)) return setEvery(String(query?.refresh.everySeconds ?? ""));
    const v = Math.min(MAX_REFRESH_S, Math.max(MIN_REFRESH_S, n));
    setEvery(String(v));
    if (v !== query?.refresh.everySeconds) editQuery((q) => (q.refresh.everySeconds = v));
  };
  const setParam = (key: string, value: ParameterValue | undefined) => {
    if (query?.parameters[key] === value) return;
    editQuery((q) => {
      if (value === undefined || value === "") delete q.parameters[key];
      else q.parameters[key] = value;
    });
  };

  const declared = (operation?.parameters ?? []).filter((p) => p.const === undefined);
  const extra = Object.keys(query?.parameters ?? {}).filter((k) => !declared.some((p) => p.name === k));
  const next = state?.nextRunAt ? Math.max(0, Math.round((Date.parse(state.nextRunAt) - now) / 1000)) : null;
  let schedule = "";
  if (state?.paused) schedule = " · en pausa";
  else if (next !== null && status !== "cargando") schedule = ` · próxima en ${next} s`;

  return (
    <div ref={root} className={expanded ? "qchip open" : "qchip"} data-node={node.id} data-status={status}>
      <button className="qchip-head" aria-expanded={expanded} onClick={onToggle} title={expanded ? "Ocultar consulta" : "Mostrar consulta"}>
        <span className="qdot" aria-hidden="true" />
        <span className="qname">{name}</span>
        <span className="qwhen">{state?.paused ? "En pausa" : when}</span>
      </button>
      {expanded && (
        <div className="qbody">
          <dl className="qfields">
            <dt>Conexión</dt>
            <dd>{connection?.name ?? query?.connectionId ?? "—"}</dd>
            <dt>Operación</dt>
            <dd>{name}</dd>
            {declared.map((p) => (
              <div key={p.name} className="qrow">
                <dt><label htmlFor={`qp-${node.id}-${p.name}`}>{p.name}</label></dt>
                <dd>
                  {p.type === "boolean" ? (
                    <input id={`qp-${node.id}-${p.name}`} type="checkbox" checked={query?.parameters[p.name] === true} onChange={(e) => setParam(p.name, e.target.checked)} />
                  ) : (
                    <input id={`qp-${node.id}-${p.name}`} defaultValue={String(query?.parameters[p.name] ?? "")} placeholder={p.required ? "obligatorio" : "opcional"}
                      inputMode={p.type === "number" ? "decimal" : undefined}
                      onBlur={(e) => {
                        const raw = e.target.value.trim();
                        setParam(p.name, p.type === "number" && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : raw);
                      }}
                      onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
                  )}
                </dd>
              </div>
            ))}
            {extra.map((k) => (
              <div key={k} className="qrow">
                <dt>{k}</dt>
                <dd className="mono">{String(query?.parameters[k])}</dd>
              </div>
            ))}
            <dt><label htmlFor={`qe-${node.id}`}>Actualizar cada</label></dt>
            <dd className="qevery">
              <input id={`qe-${node.id}`} inputMode="numeric" value={every} onChange={(e) => setEvery(e.target.value)} onBlur={commitEvery}
                onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} aria-describedby={`qe-${node.id}-unit`} />
              <span id={`qe-${node.id}-unit`}>s (mínimo {MIN_REFRESH_S})</span>
            </dd>
            <dt>Estado</dt>
            <dd>
              {STATUS_LABEL[status]}
              {state?.readingAt && ` · lectura ${ago(Date.parse(state.readingAt), now)}`}
              {state?.origin === "cache" && " (guardada)"}
              {schedule}
            </dd>
          </dl>
          {state?.error && (
            <div className="qerror" role="alert">
              <pre>{errorText(state)}</pre>
              <button className="link" onClick={() => {
                void navigator.clipboard?.writeText(errorText(state)).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}>{copied ? "Copiado" : "Copiar error"}</button>
            </div>
          )}
          <div className="qactions">
            <button className="secondary" onClick={() => live.refresh(node.queryId)}>Actualizar ahora</button>
            <button className="secondary" onClick={() => live.pause(node.queryId, !state?.paused)}>{state?.paused ? "Reanudar" : "Pausar"}</button>
          </div>
        </div>
      )}
    </div>
  );
}
