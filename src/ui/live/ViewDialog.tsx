import { useMemo, useState } from "react";
import { isLive, type LiveNode } from "../../board/document";
import { KINDS, keysOf, kindOf, mapSpec, parseSpec } from "../../board/kinds";
import { STATE_LABEL, type Rule } from "../../board/kinds/color";
import type { OptionDef, RoleDef } from "../../board/kinds/types";
import { sourceOf } from "../../board/query";
import type { BoardStore } from "../../board/store";
import type { LiveClient } from "../../live/client";
import { profile, type ColumnProfile } from "../../live/data";
import { Modal } from "../Modal";

interface Props {
  store: BoardStore;
  live: LiveClient;
  nodeId: string;
  onClose: () => void;
}

type Values = Record<string, unknown>;

const KindIcon = ({ d }: Readonly<{ d: string }>) => (
  <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={d} />
  </svg>
);

const text = (v: unknown) => (typeof v === "string" ? v : "");

function RoleField({ role, value, columns, disabled, onChange }: Readonly<{ role: RoleDef; value: unknown; columns: ColumnProfile[]; disabled: boolean; onChange: (v: string | null) => void }>) {
  const candidates = columns.filter((c) => role.type === "text" || c.type === role.type);
  return (
    <label>
      <span>{role.label}{role.required ? "" : " (opcional)"}</span>
      <select value={text(value)} disabled={disabled} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">{role.required ? "Elige una columna" : "Ninguna"}</option>
        {candidates.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
      </select>
    </label>
  );
}

function OptionField({ option, value, onChange }: Readonly<{ option: OptionDef; value: unknown; onChange: (v: unknown) => void }>) {
  if (option.type === "boolean") {
    return (
      <label className="check">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        <span>{option.label}</span>
      </label>
    );
  }
  if (option.type === "choice") {
    return (
      <label>
        <span>{option.label}</span>
        <select value={text(value)} onChange={(e) => onChange(e.target.value)}>
          {option.choices.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
        </select>
      </label>
    );
  }
  return (
    <label>
      <span>{option.label}</span>
      <input type="number" min={option.min} max={option.max} value={typeof value === "number" ? value : ""} onChange={(e) => onChange(e.target.value === "" ? undefined : Number(e.target.value))} />
    </label>
  );
}

const numberOrNull = (s: string) => (s.trim() === "" || Number.isNaN(Number(s)) ? null : Number(s));

/** Value ranges that colour marks by state; first match wins. */
let ruleIds = 0;

function RulesField({ rules, onChange }: Readonly<{ rules: Rule[]; onChange: (r: Rule[]) => void }>) {
  const [ids, setIds] = useState(() => rules.map(() => ++ruleIds));
  const set = (i: number, patch: Partial<Rule>) => onChange(rules.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const remove = (i: number) => {
    setIds((x) => x.filter((_, j) => j !== i));
    onChange(rules.filter((_, j) => j !== i));
  };
  const add = () => {
    setIds((x) => [...x, ++ruleIds]);
    onChange([...rules, { min: null, max: null, state: "aviso" }]);
  };
  return (
    <fieldset className="rules">
      <legend>Estados por valor</legend>
      {rules.length === 0 && <p className="live-probe">Sin reglas: los valores usan los colores de la vista.</p>}
      {rules.map((r, i) => (
        <div className="rule" key={ids[i]}>
          <input aria-label="Desde" placeholder="desde" inputMode="decimal" defaultValue={r.min ?? ""} onBlur={(e) => set(i, { min: numberOrNull(e.target.value) })} />
          <input aria-label="Hasta" placeholder="hasta" inputMode="decimal" defaultValue={r.max ?? ""} onBlur={(e) => set(i, { max: numberOrNull(e.target.value) })} />
          <select aria-label="Estado" value={r.state} onChange={(e) => set(i, { state: e.target.value as Rule["state"] })}>
            {(["ok", "aviso", "critico"] as const).map((s) => <option key={s} value={s}>{STATE_LABEL[s]}</option>)}
          </select>
          <button type="button" className="rule-remove" aria-label="Quitar regla" onClick={() => remove(i)}>×</button>
        </div>
      ))}
      {rules.length < 6 && <button type="button" className="rule-add" onClick={add}>Agregar regla</button>}
    </fieldset>
  );
}

/** Kind, column roles, options, rules, label and unit of a view node, from the columns its query returned. */
export function ViewDialog({ store, live, nodeId, onClose }: Readonly<Props>) {
  const doc = store.get();
  const node = doc.nodes[nodeId];
  const n: LiveNode | undefined = isLive(node) ? node : undefined;
  const reading = live.state(n ? sourceOf(doc, n.id)?.queryId : undefined)?.reading;
  const columns = useMemo(() => (reading ? profile(reading) : []), [reading]);
  const [kindId, setKindId] = useState(n?.view.kind ?? "timeseries");
  const [values, setValues] = useState<Values>(() => ({ ...n?.view.spec }));
  const [problem, setProblem] = useState("");
  if (!n) return null;

  const kind = kindOf(kindId)!;
  const keys = new Set(keysOf(kind));
  const has = (type: RoleDef["type"]) => columns.some((c) => type === "text" || c.type === type);
  const usable = (id: string) => !reading || kindOf(id)!.roles.every((r) => !r.required || has(r.type));
  const set = (key: string, v: unknown) => setValues((x) => ({ ...x, [key]: v }));
  const pickKind = (id: string) => {
    setKindId(id);
    const mapped = mapSpec(values, id, reading);
    setValues("spec" in mapped ? mapped.spec : values);
  };

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw: Values = Object.fromEntries(Object.entries(values).filter(([k, v]) => keys.has(k) && v !== undefined));
    if (keys.has("label")) raw.label = text(values.label).trim();
    if (keys.has("unit")) raw.unit = text(values.unit).trim();
    for (const r of kind.roles) raw[r.id] = values[r.id] ?? (r.required ? undefined : null);
    const parsed = parseSpec(kindId, raw);
    if ("problem" in parsed) {
      setProblem(kind.roles.some((r) => r.required && !values[r.id]) ? "Elige las columnas que pide la vista." : parsed.problem);
      return;
    }
    store.edit((d) => {
      const v = d.nodes[n.id];
      if (v) v.view = { kind: kindId, spec: parsed.spec };
    });
    onClose();
  };

  const roleRow = kind.roles.length % 3 === 0 ? "row three" : "row";
  const parsedDefaults = parseSpec(kindId, values);
  const current: Values = "spec" in parsedDefaults ? { ...parsedDefaults.spec, ...values } : values;

  return (
    <Modal label="Vista" className="sheet live-dialog" onClose={onClose}>
      <h2>Vista</h2>
      <form className="live-form" onSubmit={submit}>
        {!reading && <p className="live-probe">Ejecuta la consulta conectada para ver sus columnas.</p>}
        <div className="kind-pick" role="radiogroup" aria-label="Vista">
          {KINDS.map((k) => (
            <button type="button" key={k.id} role="radio" aria-checked={kindId === k.id} className="kind-tile" disabled={!usable(k.id)} onClick={() => pickKind(k.id)} title={k.description}>
              <KindIcon d={k.icon} />
              <span>
                {k.label}
                {!usable(k.id) && <small>Necesita {k.roles.filter((r) => r.required && !has(r.type)).map((r) => r.label.toLowerCase()).join(" y ")}</small>}
              </span>
            </button>
          ))}
        </div>
        <p className="live-probe">{kind.description}</p>
        <div className={roleRow}>
          {kind.roles.map((r) => <RoleField key={r.id} role={r} value={values[r.id]} columns={columns} disabled={!reading} onChange={(v) => set(r.id, v)} />)}
        </div>
        {kind.options && kind.options.length > 0 && (
          <div className="row">
            {kind.options.map((o) => <OptionField key={o.id} option={o} value={current[o.id]} onChange={(v) => set(o.id, v)} />)}
          </div>
        )}
        {keys.has("rules") && <RulesField rules={(current.rules as Rule[] | undefined) ?? []} onChange={(r) => set("rules", r)} />}
        <div className="row">
          <label>
            <span>Etiqueta</span>
            <input value={text(values.label)} maxLength={80} onChange={(e) => set("label", e.target.value)} placeholder={text(values.value) || "Nombre en el nodo"} data-autofocus="" />
          </label>
          {keys.has("unit") && (
            <label>
              <span>Unidad</span>
              <input value={text(values.unit)} maxLength={16} onChange={(e) => set("unit", e.target.value)} placeholder="°C, kW, …" />
            </label>
          )}
        </div>
        {problem && <p className="live-probe bad" role="alert">{problem}</p>}
        <button className="signin" type="submit" disabled={!kind.roles.every((r) => !r.required || values[r.id])}>Guardar</button>
      </form>
    </Modal>
  );
}
