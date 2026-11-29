import { useEffect, useMemo, useState } from "react";
import { DEFAULT_REFRESH_S, isLive, MIN_REFRESH_S, newId, queryKey, type BoardQuery, type LiveNode, type ParameterValue } from "../../board/document";
import { KINDS, kindOf, parseSpec } from "../../board/kinds";
import type { RoleId } from "../../board/kinds/types";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import { localServer, type OperationParameter } from "../../dashboard/server";
import { detectRoles, profile, type Reading, type Roles } from "../../live/data";
import { Modal } from "../Modal";
import { useConnections, useOperations } from "./catalog";

interface Props {
  store: BoardStore;
  view: BoardView;
  /** A node to edit; otherwise a new one is created. */
  nodeId?: string;
  onClose: () => void;
}

const PROBE_ROWS = 200;

function coerce(p: OperationParameter, raw: string): ParameterValue | undefined {
  const s = raw.trim();
  if (s === "") return undefined;
  if (p.type === "number") return Number.isFinite(Number(s)) ? Number(s) : s;
  if (p.type === "boolean") return s === "true";
  return s;
}

function keptSeries(series: string | undefined, names: Set<string>): string | undefined {
  return series && names.has(series) ? series : undefined;
}

function describeProbe(chosen: boolean, noConnections: boolean, ready: boolean, probe: { reading?: Reading; error?: string; busy: boolean }): string {
  if (!chosen) return noConnections ? "Primero crea una conexión y una operación en Ajustes › Conexiones." : "";
  if (!ready) return "Completa los parámetros obligatorios.";
  if (probe.busy) return "Probando la consulta…";
  if (probe.error) return probe.error;
  if (!probe.reading) return "";
  const n = probe.reading.rowCount;
  return `${n} ${n === 1 ? "fila" : "filas"} · ${probe.reading.columns.length} columnas`;
}

const KindIcon = ({ d }: Readonly<{ d: string }>) => (
  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

/** Connection, operation, view kind and column roles for a live node, on one short form. */
export function LiveNodeDialog({ store, view, nodeId, onClose }: Readonly<Props>) {
  const doc = store.get();
  const editing: LiveNode | undefined = nodeId && isLive(doc.nodes[nodeId]) ? (doc.nodes[nodeId] as LiveNode) : undefined;
  const editQuery = editing ? doc.queries[editing.queryId] : undefined;
  const { list: connections, error: connError } = useConnections();
  const [connectionId, setConnectionId] = useState(editQuery?.connectionId ?? "");
  const operations = useOperations(connectionId || undefined);
  const [operationId, setOperationId] = useState(editQuery?.operationId ?? "");
  const operation = operations?.find((o) => o.id === operationId);
  const declared = useMemo(() => (operation?.parameters ?? []).filter((p) => p.const === undefined), [operation]);
  const [params, setParams] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(editQuery?.parameters ?? {}).map(([k, v]) => [k, String(v)])),
  );
  const [probe, setProbe] = useState<{ reading?: Reading; error?: string; busy: boolean }>({ busy: false });
  const spec0 = editing?.view.spec ?? {};
  const [kindId, setKindId] = useState(editing?.view.kind ?? "timeseries");
  const [roles, setRoles] = useState<Roles>(() => ({
    time: typeof spec0.time === "string" ? spec0.time : undefined,
    value: typeof spec0.value === "string" ? spec0.value : undefined,
    series: typeof spec0.series === "string" ? spec0.series : undefined,
  }));
  const [label, setLabel] = useState(typeof spec0.label === "string" ? spec0.label : "");
  const [unit, setUnit] = useState(typeof spec0.unit === "string" ? spec0.unit : "");
  const [every, setEvery] = useState(String(editQuery?.refresh.everySeconds ?? DEFAULT_REFRESH_S));
  const [problem, setProblem] = useState("");

  useEffect(() => {
    if (!connectionId && connections?.length === 1) setConnectionId(connections[0].id);
  }, [connections, connectionId]);
  useEffect(() => {
    if (operations && !operations.some((o) => o.id === operationId)) setOperationId(operations.length === 1 ? operations[0].id : "");
  }, [operations, operationId]);

  const values = useMemo(() => {
    const out: Record<string, ParameterValue> = {};
    for (const p of declared) {
      const v = coerce(p, params[p.name] ?? "");
      if (v !== undefined) out[p.name] = v;
    }
    return out;
  }, [declared, params]);
  const ready = !!operation && declared.every((p) => !p.required || values[p.name] !== undefined);

  useEffect(() => {
    if (!ready) {
      setProbe({ busy: false });
      return;
    }
    let live = true;
    setProbe((p) => ({ ...p, busy: true }));
    const id = window.setTimeout(() => {
      localServer()
        .runOperation(connectionId, operationId, values, PROBE_ROWS)
        .then(
          (r) => live && setProbe({ busy: false, reading: { ...r, at: new Date().toISOString() } }),
          (e) => live && setProbe({ busy: false, error: e instanceof Error ? e.message : String(e) }),
        );
    }, 350);
    return () => {
      live = false;
      clearTimeout(id);
    };
  }, [ready, connectionId, operationId, values]);

  const columns = useMemo(() => (probe.reading ? profile(probe.reading) : []), [probe.reading]);
  useEffect(() => {
    if (!probe.reading) return;
    const found = detectRoles(probe.reading);
    const names = new Set(probe.reading.columns);
    setRoles((r) => ({
      time: r.time && names.has(r.time) ? r.time : found.time,
      value: r.value && names.has(r.value) ? r.value : found.value,
      series: keptSeries(r.series, names) ?? (editing ? undefined : found.series),
    }));
  }, [probe.reading, editing]);

  const candidates = (type: "time" | "number" | "text") => columns.filter((c) => type === "text" || c.type === type);
  const kind = kindOf(kindId)!;
  const usable = (id: string) => kindOf(id)!.roles.every((r) => !r.required || !probe.reading || candidates(r.type).length > 0);
  useEffect(() => {
    if (probe.reading && !usable(kindId)) setKindId(KINDS.find((k) => usable(k.id))?.id ?? kindId);
  }, [probe.reading]); // eslint-disable-line react-hooks/exhaustive-deps

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw: Record<string, unknown> = { ...(editing && editing.view.kind === kindId ? spec0 : {}), label: label.trim(), unit: unit.trim() };
    for (const r of kind.roles) raw[r.id] = roles[r.id as RoleId] ?? (r.required ? undefined : null);
    const parsed = parseSpec(kindId, raw);
    if ("problem" in parsed) {
      setProblem("Elige las columnas que pide la vista.");
      return;
    }
    const view0 = { kind: kindId, spec: parsed.spec };
    if (editing) {
      store.edit((d) => {
        const n = d.nodes[editing.id];
        if (n) n.view = view0;
      });
      onClose();
      return;
    }
    const seconds = Math.max(MIN_REFRESH_S, Math.round(Number(every)) || DEFAULT_REFRESH_S);
    const query: BoardQuery = { connectionId, operationId, parameters: values, refresh: { everySeconds: seconds } };
    const shared = Object.entries(store.get().queries).find(([, q]) => queryKey(q) === queryKey(query) && q.refresh.everySeconds === seconds);
    const id = shared?.[0] ?? newId("q");
    view.addLiveNode(id, shared ? null : query, view0);
    onClose();
  };

  const title = editing ? "Columnas y etiqueta" : "Nuevo nodo vivo";
  const probeText = describeProbe(!!operation, connections?.length === 0, ready, probe);

  return (
    <Modal label={title} className="sheet live-dialog" onClose={onClose}>
      <h2>{title}</h2>
      <form className="live-form" onSubmit={submit}>
        <div className="row">
          <label>
            <span>Conexión</span>
            <select value={connectionId} disabled={!!editing} onChange={(e) => setConnectionId(e.target.value)} data-autofocus="">
              <option value="">{connections ? "Elige una conexión" : "Cargando…"}</option>
              {connections?.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
          </label>
          <label>
            <span>Operación</span>
            <select value={operationId} disabled={!!editing || !operations} onChange={(e) => setOperationId(e.target.value)}>
              <option value="">{operations?.length === 0 ? "Sin operaciones" : "Elige una operación"}</option>
              {operations?.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </label>
        </div>
        {declared.length > 0 && (
          <div className="row">
            {declared.map((p) => (
              <label key={p.name}>
                <span>{p.name}{p.required ? "" : " (opcional)"}</span>
                <input value={params[p.name] ?? ""} disabled={!!editing} inputMode={p.type === "number" ? "decimal" : undefined}
                  onChange={(e) => setParams((x) => ({ ...x, [p.name]: e.target.value }))} placeholder={p.type} />
              </label>
            ))}
          </div>
        )}
        {(probeText || connError) && <output className={probe.error || connError ? "live-probe bad" : "live-probe"}>{connError ?? probeText}</output>}

        <div className="kind-pick" role="radiogroup" aria-label="Vista">
          {KINDS.map((k) => (
            <button type="button" key={k.id} role="radio" aria-checked={kindId === k.id} className="kind-tile" disabled={!usable(k.id)}
              onClick={() => setKindId(k.id)}>
              <KindIcon d={k.icon} />
              <span>
                {k.label}
                {!usable(k.id) && <small>Necesita {k.roles.filter((r) => r.required && !candidates(r.type).length).map((r) => r.label.toLowerCase()).join(" y ")}</small>}
              </span>
            </button>
          ))}
        </div>

        <div className={kind.roles.length === 3 ? "row three" : "row"}>
          {kind.roles.map((r) => (
            <label key={r.id}>
              <span>{r.label}{r.required ? "" : " (opcional)"}</span>
              <select value={roles[r.id] ?? ""} disabled={!probe.reading} onChange={(e) => setRoles((x) => ({ ...x, [r.id]: e.target.value || undefined }))}>
                <option value="">{r.required ? "Elige una columna" : "Ninguna"}</option>
                {candidates(r.type).map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
              </select>
            </label>
          ))}
        </div>

        <div className="row three">
          <label>
            <span>Etiqueta</span>
            <input value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder={roles.value ?? "Nombre en el nodo"} />
          </label>
          <label>
            <span>Unidad</span>
            <input value={unit} maxLength={16} onChange={(e) => setUnit(e.target.value)} placeholder="°C, kW, …" />
          </label>
          {!editing && (
            <label>
              <span>Actualizar cada (s)</span>
              <input value={every} inputMode="numeric" onChange={(e) => setEvery(e.target.value)} />
            </label>
          )}
        </div>
        {problem && <p className="live-probe bad" role="alert">{problem}</p>}
        <button className="signin" type="submit" disabled={!probe.reading || !kind.roles.every((r) => !r.required || roles[r.id])}>
          {editing ? "Guardar" : "Crear nodo"}
        </button>
      </form>
    </Modal>
  );
}
