import { useMemo, useState } from "react";
import { isLive, type LiveNode } from "../../board/document";
import { KINDS, keysOf, kindOf, mapSpec, parseSpec } from "../../board/kinds";
import { STATE_LABEL, type Rule } from "../../board/kinds/color";
import type { ColumnFormat, RowAction } from "../../board/kinds/actions";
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
  if (option.type === "choice" && option.choices.every((c) => c.icon)) {
    return (
      <fieldset className="icon-choice">
        <legend>{option.label}</legend>
        <div role="radiogroup" aria-label={option.label}>
          {option.choices.map((c) => (
            <button type="button" key={c.value} role="radio" aria-checked={value === c.value} className="kind-tile" onClick={() => onChange(c.value)}>
              <KindIcon d={c.icon!} />
              <span>{c.label}</span>
            </button>
          ))}
        </div>
      </fieldset>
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

function RulesField({ rules, onChange, legend = "Estados por valor" }: Readonly<{ rules: Rule[]; onChange: (r: Rule[]) => void; legend?: string }>) {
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
      <legend>{legend}</legend>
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

let itemIds = 0;

/** Stable React keys for a list edited in place. */
function useIds(n: number) {
  const [ids, setIds] = useState(() => Array.from({ length: n }, () => ++itemIds));
  return {
    ids,
    add: () => setIds((x) => [...x, ++itemIds]),
    remove: (i: number) => setIds((x) => x.filter((_, j) => j !== i)),
  };
}

function FormatsField({ formats, columns, onChange }: Readonly<{ formats: ColumnFormat[]; columns: ColumnProfile[]; onChange: (f: ColumnFormat[]) => void }>) {
  const { ids, add, remove } = useIds(formats.length);
  const set = (i: number, patch: Partial<ColumnFormat>) => onChange(formats.map((f, j) => (j === i ? { ...f, ...patch } : f)));
  const free = columns.filter((c) => !formats.some((f) => f.column === c.name));
  return (
    <fieldset className="rules">
      <legend>Formato por columna</legend>
      {formats.length === 0 && <p className="live-probe">Colorea las celdas de una columna por valor, con barras o con un color por categoría.</p>}
      {formats.map((f, i) => {
        const numeric = columns.find((c) => c.name === f.column)?.type === "number";
        return (
          <div className="column-format" key={ids[i]}>
            <div className="rule">
              <select aria-label="Columna" value={f.column} onChange={(e) => {
                const type = columns.find((c) => c.name === e.target.value)?.type;
                set(i, { column: e.target.value, tone: type !== "number", display: type === "number" ? f.display : "text" });
              }}>
                {[...columns.filter((c) => c.name === f.column || free.includes(c)), ...(columns.some((c) => c.name === f.column) ? [] : [{ name: f.column }])].map((c) => (
                  <option key={c.name} value={c.name}>{c.name}</option>
                ))}
              </select>
              <select aria-label="Mostrar" value={f.display} disabled={!numeric} onChange={(e) => set(i, { display: e.target.value as ColumnFormat["display"] })}>
                <option value="text">Número</option>
                <option value="bar">Barra</option>
              </select>
              <label className="check">
                <input type="checkbox" checked={f.tone} onChange={(e) => set(i, { tone: e.target.checked })} />
                <span>Color por categoría</span>
              </label>
              <button type="button" className="rule-remove" aria-label={`Quitar formato de ${f.column}`} onClick={() => {
                remove(i);
                onChange(formats.filter((_, j) => j !== i));
              }}>×</button>
            </div>
            {numeric && <RulesField legend={`Estados de ${f.column}`} rules={f.rules} onChange={(rules) => set(i, { rules })} />}
          </div>
        );
      })}
      {formats.length < 12 && free.length > 0 && (
        <button type="button" className="rule-add" onClick={() => {
          add();
          onChange([...formats, { column: free[0].name, rules: [], display: "text", tone: free[0].type !== "number" }]);
        }}>Agregar formato</button>
      )}
    </fieldset>
  );
}

function ActionsField({ actions, onChange }: Readonly<{ actions: RowAction[]; onChange: (a: RowAction[]) => void }>) {
  const { ids, add, remove } = useIds(actions.length);
  const set = (i: number, next: RowAction) => onChange(actions.map((a, j) => (j === i ? next : a)));
  const templateOf = (a: RowAction) => (a.kind === "open_url" ? a.url : a.text);
  const withTemplate = (a: RowAction, kind: RowAction["kind"], value: string): RowAction =>
    kind === "open_url" ? { label: a.label, kind, url: value } : { label: a.label, kind, text: value };
  return (
    <fieldset className="rules">
      <legend>Acciones por fila</legend>
      <p className="live-probe">Usa {"{columna}"} para poner el valor de la fila. Los enlaces deben empezar con https:// o http://.</p>
      {actions.map((a, i) => (
        <div className="rule row-action" key={ids[i]}>
          <input aria-label="Nombre de la acción" placeholder="Nombre" maxLength={40} value={a.label} onChange={(e) => set(i, { ...a, label: e.target.value })} />
          <select aria-label="Tipo de acción" value={a.kind} onChange={(e) => set(i, withTemplate(a, e.target.value as RowAction["kind"], templateOf(a)))}>
            <option value="open_url">Abrir enlace</option>
            <option value="copy">Copiar texto</option>
          </select>
          <input aria-label={a.kind === "open_url" ? "Enlace" : "Texto"} placeholder={a.kind === "open_url" ? "https://…/{columna}" : "{columna}"} maxLength={500}
            value={templateOf(a)} onChange={(e) => set(i, withTemplate(a, a.kind, e.target.value))} />
          <button type="button" className="rule-remove" aria-label="Quitar acción" onClick={() => {
            remove(i);
            onChange(actions.filter((_, j) => j !== i));
          }}>×</button>
        </div>
      ))}
      {actions.length < 4 && <button type="button" className="rule-add" onClick={() => {
        add();
        onChange([...actions, { label: "", kind: "open_url", url: "" }]);
      }}>Agregar acción</button>}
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
      if (kind.roles.some((r) => r.required && !values[r.id])) setProblem("Elige las columnas que pide la vista.");
      else if (parsed.problem.startsWith("actions")) setProblem("Cada acción necesita un nombre y un enlace que empiece con https:// o http://, o un texto para copiar.");
      else setProblem(parsed.problem);
      return;
    }
    store.edit((d) => {
      const v = d.nodes[n.id];
      if (v) v.view = { kind: kindId, spec: parsed.spec };
    });
    onClose();
  };

  const roleRow = kind.roles.length % 3 === 0 ? "row three" : "row";
  const parsedValues = parseSpec(kindId, values);
  const defaults = "spec" in parsedValues ? parsedValues : parseSpec(kindId, {});
  const current: Values = "spec" in defaults ? { ...defaults.spec, ...values } : values;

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
        {keys.has("formats") && <FormatsField formats={(current.formats as ColumnFormat[] | undefined) ?? []} columns={columns} onChange={(f) => set("formats", f)} />}
        {keys.has("actions") && <ActionsField actions={(current.actions as RowAction[] | undefined) ?? []} onChange={(a) => set("actions", a)} />}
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
