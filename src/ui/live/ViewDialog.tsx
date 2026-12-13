import { useMemo, useState } from "react";
import { isLive, type BoardDoc, type LiveNode } from "../../board/document";
import { KINDS, keysOf, kindOf, mapSpec, parseSpec } from "../../board/kinds";
import { paletteOf, STATE_LABEL, STATES, type Rule, type StateMap } from "../../board/kinds/color";
import type { MapDetail } from "../../board/kinds/map.info";
import type { ColumnFormat, RowAction } from "../../board/kinds/actions";
import type { OptionDef, RoleDef } from "../../board/kinds/types";
import { queryTitle, sourceOf } from "../../board/query";
import type { BoardStore } from "../../board/store";
import type { LiveClient } from "../../live/client";
import { cellText, profile, type ColumnProfile, type Reading } from "../../live/data";
import type { MarkSpec } from "../../board/kinds/plot.schema";
import { Modal } from "../Modal";
import { PaletteField } from "../PaletteField";
import { MarksField } from "./MarksField";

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
  if (option.type === "text") {
    return (
      <label>
        <span>{option.label}</span>
        <input value={typeof value === "string" ? value : ""} maxLength={option.max} onChange={(e) => onChange(e.target.value)} />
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
            {STATES.map((s) => <option key={s} value={s}>{STATE_LABEL[s]}</option>)}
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

function ActionsField({ actions, onChange, legend = "Acciones por fila" }: Readonly<{ actions: RowAction[]; onChange: (a: RowAction[]) => void; legend?: string }>) {
  const { ids, add, remove } = useIds(actions.length);
  const set = (i: number, next: RowAction) => onChange(actions.map((a, j) => (j === i ? next : a)));
  const templateOf = (a: RowAction) => (a.kind === "open_url" ? a.url : a.text);
  const withTemplate = (a: RowAction, kind: RowAction["kind"], value: string): RowAction =>
    kind === "open_url" ? { label: a.label, kind, url: value } : { label: a.label, kind, text: value };
  return (
    <fieldset className="rules">
      <legend>{legend}</legend>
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

/** Values of the state column and the state each one gives. */
function StatesField({ states, values, onChange }: Readonly<{ states: StateMap; values: string[]; onChange: (s: StateMap) => void }>) {
  const { ids, add, remove } = useIds(states.length);
  const set = (i: number, patch: Partial<StateMap[number]>) => onChange(states.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  const free = values.find((v) => !states.some((x) => x.value.toLowerCase() === v.toLowerCase()));
  return (
    <fieldset className="rules">
      <legend>Estados por texto</legend>
      <p className="live-probe">Sin entradas, los textos como «crítico», «aviso» o «en ruta» se reconocen solos. «Sin señal» se ve en gris.</p>
      <datalist id="state-values">{values.map((v) => <option key={v} value={v} />)}</datalist>
      {states.map((x, i) => (
        <div className="rule state-map" key={ids[i]}>
          <input aria-label="Texto del estado" placeholder="texto" list="state-values" maxLength={80} value={x.value} onChange={(e) => set(i, { value: e.target.value })} />
          <select aria-label="Estado" value={x.state} onChange={(e) => set(i, { state: e.target.value as StateMap[number]["state"] })}>
            {STATES.map((st) => <option key={st} value={st}>{STATE_LABEL[st]}</option>)}
          </select>
          <button type="button" className="rule-remove" aria-label={`Quitar ${x.value || "estado"}`} onClick={() => {
            remove(i);
            onChange(states.filter((_, j) => j !== i));
          }}>×</button>
        </div>
      ))}
      {states.length < 16 && <button type="button" className="rule-add" onClick={() => {
        add();
        onChange([...states, { value: free ?? "", state: "inactivo" }]);
      }}>Agregar estado</button>}
    </fieldset>
  );
}

/** What a map unit's card lists, and the query it runs for the unit. */
function DetailField({ detail, columns, doc, onChange }: Readonly<{ detail: MapDetail; columns: ColumnProfile[]; doc: BoardDoc; onChange: (d: MapDetail) => void }>) {
  const chosen = detail.columns ?? [];
  const toggle = (name: string, on: boolean) => {
    const next = on ? columns.map((c) => c.name).filter((c) => c === name || chosen.includes(c)) : chosen.filter((c) => c !== name);
    onChange({ ...detail, columns: next.length ? next.slice(0, 12) : null });
  };
  const queries = Object.entries(doc.queries).filter(([, q]) => q.parameters.length > 0);
  const lookup = detail.lookup;
  const params = lookup ? (doc.queries[lookup.query]?.parameters ?? []) : [];
  return (
    <fieldset className="rules">
      <legend>Ficha de la unidad</legend>
      <p className="live-probe">Columnas de la ficha al hacer clic en una unidad. Sin marcar, se muestran todas menos la posición.</p>
      <div className="detail-columns">
        {columns.map((c) => (
          <label className="check" key={c.name}>
            <input type="checkbox" checked={chosen.includes(c.name)} disabled={!chosen.includes(c.name) && chosen.length >= 12} onChange={(e) => toggle(c.name, e.target.checked)} />
            <span>{c.name}</span>
          </label>
        ))}
      </div>
      <div className="row">
        <label>
          <span>Consulta de detalle (opcional)</span>
          <select value={lookup?.query ?? ""} onChange={(e) => {
            const q = e.target.value ? doc.queries[e.target.value] : undefined;
            onChange({ ...detail, lookup: q ? { query: e.target.value, parameter: q.parameters[0].name } : null });
          }}>
            <option value="">Ninguna</option>
            {queries.map(([id, q]) => <option key={id} value={id}>{queryTitle(q)}</option>)}
          </select>
        </label>
        <label>
          <span>Parámetro que recibe la unidad</span>
          <select value={lookup?.parameter ?? ""} disabled={!lookup} onChange={(e) => lookup && onChange({ ...detail, lookup: { ...lookup, parameter: e.target.value } })}>
            {params.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
          </select>
        </label>
      </div>
      {queries.length === 0 && <p className="live-probe">Para traer datos de otra fuente al hacer clic, agrega a la pizarra una consulta con un parámetro.</p>}
    </fieldset>
  );
}

function distinctOf(reading: Reading | undefined, column: unknown): string[] {
  if (!reading || typeof column !== "string") return [];
  return [...new Set(reading.rows.map((r) => cellText(r[column]).trim()).filter(Boolean))].slice(0, 40).sort((a, b) => a.localeCompare(b, "es"));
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
  const [palette, setPalette] = useState<string | null>(typeof n?.spec.palette === "string" ? n.spec.palette : null);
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
      else if (parsed.problem.startsWith("states")) setProblem("Cada estado por texto necesita un texto.");
      else if (parsed.problem.startsWith("actions")) setProblem("Cada acción necesita un nombre y un enlace que empiece con https:// o http://, o un texto para copiar.");
      else setProblem(parsed.problem);
      return;
    }
    store.edit((d) => {
      const v = d.nodes[n.id];
      if (!v) return;
      v.view = { kind: kindId, spec: parsed.spec };
      if (palette) v.spec.palette = palette;
      else delete v.spec.palette;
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
        {keys.has("marks") && <MarksField marks={(current.marks as MarkSpec[] | undefined) ?? []} columns={columns} onChange={(m) => set("marks", m)} />}
        {keys.has("rules") && <RulesField rules={(current.rules as Rule[] | undefined) ?? []} onChange={(r) => set("rules", r)} />}
        {keys.has("formats") && <FormatsField formats={(current.formats as ColumnFormat[] | undefined) ?? []} columns={columns} onChange={(f) => set("formats", f)} />}
        {keys.has("states") && <StatesField states={(current.states as StateMap | undefined) ?? []} values={distinctOf(reading, current.state)} onChange={(v) => set("states", v)} />}
        {keys.has("detail") && <DetailField detail={(current.detail as MapDetail | undefined) ?? { columns: null, lookup: null, fields: [] }} columns={columns} doc={doc} onChange={(d) => set("detail", d)} />}
        {keys.has("actions") && <ActionsField legend={kindId === "map" ? "Acciones de la ficha" : "Acciones por fila"} actions={(current.actions as RowAction[] | undefined) ?? []} onChange={(a) => set("actions", a)} />}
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
        <PaletteField legend="Colores" value={palette} inherit={{ label: "Los de la pizarra", palette: paletteOf(doc.palette) }} onChange={setPalette} />
        {problem && <p className="live-probe bad" role="alert">{problem}</p>}
        <button className="signin" type="submit" disabled={!kind.roles.every((r) => !r.required || values[r.id])}>Guardar</button>
      </form>
    </Modal>
  );
}
