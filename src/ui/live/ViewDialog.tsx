import { useMemo, useState } from "react";
import { isLive, type LiveNode } from "../../board/document";
import { KINDS, kindOf, mapSpec, parseSpec } from "../../board/kinds";
import type { RoleId } from "../../board/kinds/types";
import { sourceOf } from "../../board/query";
import type { BoardStore } from "../../board/store";
import type { LiveClient } from "../../live/client";
import { profile, type Roles } from "../../live/data";
import { Modal } from "../Modal";

interface Props {
  store: BoardStore;
  live: LiveClient;
  nodeId: string;
  onClose: () => void;
}

const KindIcon = ({ d }: Readonly<{ d: string }>) => (
  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

const text = (v: unknown) => (typeof v === "string" ? v : undefined);

/** Kind, column roles, label and unit of a view node, from the columns its query returned. */
export function ViewDialog({ store, live, nodeId, onClose }: Readonly<Props>) {
  const doc = store.get();
  const node = doc.nodes[nodeId];
  const n: LiveNode | undefined = isLive(node) ? node : undefined;
  const reading = live.state(n ? sourceOf(doc, n.id)?.queryId : undefined)?.reading;
  const columns = useMemo(() => (reading ? profile(reading) : []), [reading]);
  const spec0 = n?.view.spec ?? {};
  const [kindId, setKindId] = useState(n?.view.kind ?? "timeseries");
  const [roles, setRoles] = useState<Roles>(() => ({ time: text(spec0.time), value: text(spec0.value), series: text(spec0.series) }));
  const [label, setLabel] = useState(text(spec0.label) ?? "");
  const [unit, setUnit] = useState(text(spec0.unit) ?? "");
  const [problem, setProblem] = useState("");
  if (!n) return null;

  const candidates = (type: "time" | "number" | "text") => columns.filter((c) => type === "text" || c.type === type);
  const kind = kindOf(kindId)!;
  const usable = (id: string) => kindOf(id)!.roles.every((r) => !r.required || !reading || candidates(r.type).length > 0);
  const pickKind = (id: string) => {
    setKindId(id);
    const mapped = mapSpec({ ...roles }, id, reading);
    if ("spec" in mapped) setRoles({ time: text(mapped.spec.time), value: text(mapped.spec.value), series: text(mapped.spec.series) });
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw: Record<string, unknown> = { ...(n.view.kind === kindId ? spec0 : {}), label: label.trim(), unit: unit.trim() };
    for (const r of kind.roles) raw[r.id] = roles[r.id as RoleId] ?? (r.required ? undefined : null);
    const parsed = parseSpec(kindId, raw);
    if ("problem" in parsed) {
      setProblem("Elige las columnas que pide la vista.");
      return;
    }
    store.edit((d) => {
      const v = d.nodes[n.id];
      if (v) v.view = { kind: kindId, spec: parsed.spec };
    });
    onClose();
  };

  return (
    <Modal label="Columnas y etiqueta" className="sheet live-dialog" onClose={onClose}>
      <h2>Columnas y etiqueta</h2>
      <form className="live-form" onSubmit={submit}>
        {!reading && <p className="live-probe">Ejecuta la consulta conectada para ver sus columnas.</p>}
        <div className="kind-pick" role="radiogroup" aria-label="Vista">
          {KINDS.map((k) => (
            <button type="button" key={k.id} role="radio" aria-checked={kindId === k.id} className="kind-tile" disabled={!usable(k.id)} onClick={() => pickKind(k.id)}>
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
              <select value={roles[r.id] ?? ""} disabled={!reading} onChange={(e) => setRoles((x) => ({ ...x, [r.id]: e.target.value || undefined }))}>
                <option value="">{r.required ? "Elige una columna" : "Ninguna"}</option>
                {candidates(r.type).map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
              </select>
            </label>
          ))}
        </div>
        <div className="row">
          <label>
            <span>Etiqueta</span>
            <input value={label} maxLength={80} onChange={(e) => setLabel(e.target.value)} placeholder={roles.value ?? "Nombre en el nodo"} data-autofocus="" />
          </label>
          <label>
            <span>Unidad</span>
            <input value={unit} maxLength={16} onChange={(e) => setUnit(e.target.value)} placeholder="°C, kW, …" />
          </label>
        </div>
        {problem && <p className="live-probe bad" role="alert">{problem}</p>}
        <button className="signin" type="submit" disabled={!kind.roles.every((r) => !r.required || roles[r.id])}>Guardar</button>
      </form>
    </Modal>
  );
}
