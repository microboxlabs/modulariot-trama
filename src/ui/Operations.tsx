import { useCallback, useEffect, useState } from "react";
import {
  localServer,
  type Connection,
  type Operation,
  type OperationInput,
  type OperationKind,
  type OperationParameter,
  type ParameterType,
  type ParameterValue,
  type RunPreview,
} from "../dashboard/server";
import { typeOf } from "../connections/registry";
import { takesStatement } from "../board/document";

const PREVIEW_ROWS = 50;

const TYPE_LABEL: Record<ParameterType, string> = { string: "Texto", number: "Número", boolean: "Sí/No" };

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A readable id from the name, unique among `taken`; undefined lets the server pick one. */
export function operationId(name: string, taken: string[]): string | undefined {
  const base = name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 120);
  if (!base) return undefined;
  let id = base;
  let suffix = 2;
  while (taken.includes(id)) {
    id = `${base}-${suffix}`;
    suffix += 1;
  }
  return id;
}

/** Text typed in a field as a value of `type`, or undefined when it does not parse. */
export function parseValue(type: ParameterType, text: string): ParameterValue | undefined {
  const t = text.trim().toLowerCase();
  if (type === "string") return text === "" ? undefined : text;
  if (type === "number") return t === "" || !Number.isFinite(Number(t)) ? undefined : Number(t);
  if (t === "true" || t === "sí" || t === "si") return true;
  if (t === "false" || t === "no") return false;
  return undefined;
}

export function cellText(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (Array.isArray(v)) return v.map(cellText).join(", ");
  if (typeof v === "boolean") return v ? "sí" : "no";
  return String(v);
}

/** How a SQL statement names its parameters on this engine. */
export function placeholderHint(type: Connection["type"]): string {
  return type === "POSTGRESQL" ? "$1, $2… en el orden de los parámetros; convierte el tipo si hace falta, por ejemplo $1::date" : "? en el orden de los parámetros";
}

/** Tab inserts two spaces; Shift+Tab removes them at the line start. */
export function indent(text: string, start: number, end: number, outdent: boolean): { text: string; start: number; end: number } {
  if (!outdent) return { text: text.slice(0, start) + "  " + text.slice(end), start: start + 2, end: start + 2 };
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const n = text.slice(lineStart, lineStart + 2) === "  " ? 2 : text[lineStart] === " " ? 1 : 0;
  return { text: text.slice(0, lineStart) + text.slice(lineStart + n), start: Math.max(lineStart, start - n), end: Math.max(lineStart, end - n) };
}

/** The statement field of each kind that takes one. */
const STATEMENT: Partial<Record<OperationKind, { label: string; placeholder: string }>> = {
  SQL: { label: "Consulta SQL, una sola, de lectura", placeholder: "select id, patente from viajes where dia = $1" },
  SOQL: { label: "Consulta SOQL, una sola", placeholder: "SELECT Id, Name, Amount FROM Opportunity WHERE IsClosed = false" },
  ODOO: { label: "Consulta de Odoo en JSON", placeholder: '{"model": "sale.order", "fields": ["name", "amount_total"], "domain": [["state", "=", "sale"]]}' },
};

function StatementEditor({ kind, value, onChange, hint }: Readonly<{ kind: OperationKind; value: string; onChange: (v: string) => void; hint: string }>) {
  const { label, placeholder } = STATEMENT[kind] ?? STATEMENT.SQL!;
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Tab") return;
    e.preventDefault();
    const el = e.currentTarget;
    const next = indent(el.value, el.selectionStart, el.selectionEnd, e.shiftKey);
    onChange(next.text);
    requestAnimationFrame(() => el.setSelectionRange(next.start, next.end));
  };
  return (
    <label className="conn-field">
      <span>{label}</span>
      <textarea className="mono sql" rows={6} value={value} onChange={(e) => onChange(e.target.value)} onKeyDown={onKeyDown} spellCheck={false} autoCapitalize="off" placeholder={placeholder} />
      <span className="conn-hint">{hint}</span>
    </label>
  );
}

export function Operations({ connection, onRun }: { connection: Connection; onRun?: () => void }) {
  const [list, setList] = useState<Operation[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | "new" | null>(null);

  const reload = useCallback(() => {
    setError(null);
    localServer().listOperations(connection.id).then(setList, (e) => setError(message(e)));
  }, [connection.id]);
  useEffect(reload, [reload]);

  const kind = typeOf(connection.type).operation;
  if (!kind) {
    return <p className="conn-hint conn-ops">Las conexiones {typeOf(connection.type).label} todavía no admiten operaciones.</p>;
  }
  if (typeOf(connection.type).preparationOnly) {
    return <p className="conn-hint conn-ops">Las conexiones {typeOf(connection.type).label} se leen solo con las consultas de una preparación de datos; no guardan operaciones.</p>;
  }

  const done = () => {
    setEditing(null);
    reload();
  };

  return (
    <div className="conn-ops" aria-label={`Operaciones de ${connection.name}`}>
      {error && <p className="ai-error" role="alert">{error}</p>}
      {list === null && !error && <p className="ai-muted">Cargando operaciones…</p>}
      {list?.length === 0 && editing !== "new" && (
        <p className="conn-hint">Sin operaciones. Una operación es una lectura {kind === "HTTP_GET" ? "GET" : kind} de esta conexión que los dashboards pueden usar.</p>
      )}
      {list?.map((op) =>
        editing === op.id ? (
          <OperationEditor key={op.id} connection={connection} existing={op} taken={[]} onDone={done} />
        ) : (
          <OperationRow key={op.id} connection={connection} op={op} onEdit={() => setEditing(op.id)} onRun={onRun} />
        ),
      )}
      {editing === "new" ? (
        <OperationEditor connection={connection} taken={list?.map((o) => o.id) ?? []} onDone={done} />
      ) : (
        list && (
          <button className="link conn-add" onClick={() => setEditing("new")}>
            Nueva operación
          </button>
        )
      )}
    </div>
  );
}

function OperationRow({ connection, op, onEdit, onRun }: { connection: Connection; op: Operation; onEdit: () => void; onRun?: () => void }) {
  const free = op.parameters.filter((p) => p.const === undefined);
  const [open, setOpen] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<RunPreview | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = () => {
    const parameters: Record<string, ParameterValue> = {};
    for (const p of free) {
      const text = values[p.name] ?? "";
      if (text.trim() === "") continue;
      const v = parseValue(p.type, text);
      if (v === undefined) return setError(`«${p.name}» debe ser ${TYPE_LABEL[p.type].toLowerCase()}.`);
      parameters[p.name] = v;
    }
    setBusy(true);
    setError(null);
    setResult(null);
    localServer()
      .runOperation(connection.id, op.id, parameters, PREVIEW_ROWS)
      .then(setResult, (e) => setError(message(e)))
      .finally(() => {
        setBusy(false);
        onRun?.();
      });
  };

  const probe = () => {
    if (free.length > 0 && !open) return setOpen(true);
    run();
  };

  return (
    <section className="conn-op" aria-label={op.name}>
      <div className="conn-op-head">
        <div className="app-main">
          <div className="app-head">
            <span className="conn-op-name">{op.name}</span>
            {!op.isActive && <span className="app-pill">Inactiva</span>}
          </div>
          <div className="conn-target">
            {takesStatement(op.kind) ? `${op.kind} ${(op.statement ?? "").split("\n")[0].slice(0, 90)}` : `GET ${op.path}`}
            {op.parameters.length > 0 && ` · ${op.parameters.map((p) => (p.const !== undefined ? `${p.name}=${cellText(p.const)}` : p.required ? `${p.name}*` : p.name)).join(", ")}`}
          </div>
        </div>
        <div className="app-actions">
          <button className="secondary small" disabled={busy || connection.status === "missing_credential"} onClick={probe}>
            {busy ? "Probando…" : "Probar"}
          </button>
          <button className="secondary small" onClick={onEdit}>
            Editar
          </button>
        </div>
      </div>
      {open && free.length > 0 && (
        <form
          className="conn-run"
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          {free.map((p) => (
            <label key={p.name} className="conn-field">
              <span>
                {p.name}
                {p.required ? " *" : ""} · {TYPE_LABEL[p.type]}
              </span>
              <input
                className="mono"
                value={values[p.name] ?? ""}
                placeholder={p.type === "boolean" ? "sí o no" : undefined}
                onChange={(e) => setValues({ ...values, [p.name]: e.target.value })}
                spellCheck={false}
                autoCapitalize="off"
              />
            </label>
          ))}
          <div className="conn-buttons">
            <button type="submit" className="primary small" disabled={busy}>
              {busy ? "Probando…" : "Ejecutar"}
            </button>
            <button type="button" className="secondary small" onClick={() => setOpen(false)}>
              Cerrar
            </button>
          </div>
        </form>
      )}
      {error && <p className="ai-error" role="alert">{error}</p>}
      {result && <Preview result={result} onClose={() => setResult(null)} />}
    </section>
  );
}

function Preview({ result, onClose }: { result: RunPreview; onClose: () => void }) {
  const count = result.rowCount === 1 ? "1 fila" : `${result.rowCount.toLocaleString("es")} filas`;
  return (
    <div className="conn-preview">
      <div className="conn-preview-head">
        <span>{result.truncated ? `${count} · se muestran ${result.rows.length}` : count}</span>
        <button className="link" onClick={onClose}>
          Ocultar
        </button>
      </div>
      {result.rows.length > 0 && (
        <div className="conn-table-wrap">
          <table className="conn-table">
            <thead>
              <tr>
                {result.columns.map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {result.rows.map((row, i) => (
                <tr key={i}>
                  {result.columns.map((c) => (
                    <td key={c} className={row[c] === null || row[c] === undefined ? "empty" : undefined}>
                      {cellText(row[c])}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

interface ParamDraft {
  name: string;
  type: ParameterType;
  required: boolean;
  fixed: string;
}

function draftOf(p: OperationParameter): ParamDraft {
  return { name: p.name, type: p.type, required: !!p.required, fixed: p.const === undefined ? "" : String(p.const) };
}

/** The parameters as the server takes them, or a message about the first bad one. */
export function parametersFrom(drafts: ParamDraft[]): OperationParameter[] | string {
  const out: OperationParameter[] = [];
  for (const d of drafts) {
    const name = d.name.trim();
    if (!name) continue;
    const p: OperationParameter = { name, type: d.type };
    if (d.fixed.trim() !== "") {
      const v = parseValue(d.type, d.fixed);
      if (v === undefined) return `El valor fijo de «${name}» debe ser ${TYPE_LABEL[d.type].toLowerCase()}.`;
      p.const = v;
    } else if (d.required) {
      p.required = true;
    }
    out.push(p);
  }
  return out;
}

function OperationEditor({ connection, existing, taken, onDone }: { connection: Connection; existing?: Operation; taken: string[]; onDone: () => void }) {
  const [name, setName] = useState(existing?.name ?? "");
  const [path, setPath] = useState(existing?.path ?? "");
  const kind = typeOf(connection.type).operation ?? "HTTP_GET";
  const statementKind = takesStatement(kind);
  const withParameters = kind === "SQL" || kind === "HTTP_GET";
  const [statement, setStatement] = useState(existing?.statement ?? "");
  const [active, setActive] = useState(existing?.isActive ?? true);
  const [params, setParams] = useState<ParamDraft[]>(existing?.parameters.map(draftOf) ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);

  const setParam = (i: number, patch: Partial<ParamDraft>) => setParams(params.map((p, j) => (j === i ? { ...p, ...patch } : p)));

  const save = () => {
    const parameters = parametersFrom(params);
    if (typeof parameters === "string") return setError(parameters);
    const input: OperationInput = {
      name: name.trim(),
      kind,
      ...(statementKind ? { statement } : { path: path.trim() }),
      isActive: active,
      parameters,
      ...(existing?.description ? { description: existing.description } : {}),
      ...(existing?.isolation ? { isolation: existing.isolation } : {}),
    };
    setBusy(true);
    setError(null);
    localServer()
      .saveOperation(connection.id, existing?.id ?? operationId(name, taken), input)
      .then(onDone, (e) => setError(message(e)))
      .finally(() => setBusy(false));
  };

  const remove = () => {
    if (!existing) return;
    setBusy(true);
    localServer()
      .deleteOperation(connection.id, existing.id)
      .then(onDone, (e) => setError(message(e)))
      .finally(() => setBusy(false));
  };

  return (
    <form
      className="conn-editor conn-op-editor"
      aria-label={existing ? `Editar ${existing.name}` : "Nueva operación"}
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <input className="conn-name" placeholder="Nombre, por ejemplo Viajes por día" value={name} onChange={(e) => setName(e.target.value)} autoFocus aria-label="Nombre" />
      {statementKind ? (
        <StatementEditor
          kind={kind}
          value={statement}
          onChange={setStatement}
          hint={withParameters ? `Parámetros: ${placeholderHint(connection.type)}. La base de datos rechaza cualquier escritura.` : "Sin parámetros: escribe los valores en la consulta."}
        />
      ) : (
        <label className="conn-field">
          <span>Ruta GET, relativa a {connection.target}</span>
          <input className="mono" placeholder="rpc/viajes_por_dia" value={path} onChange={(e) => setPath(e.target.value)} spellCheck={false} autoCapitalize="off" />
        </label>
      )}
      {withParameters && (
        <div className="conn-field">
          <span>Parámetros</span>
          {params.length === 0 && (
            <p className="conn-hint">
              Sin parámetros. {kind === "SQL" ? "Cada parámetro se pasa a la base de datos como valor, nunca como texto de la consulta" : "Cada parámetro se envía en la URL"}; un valor fijo no se puede cambiar desde un dashboard.
            </p>
          )}
          {params.map((p, i) => (
            <div key={i} className="conn-param">
              <input className="mono" placeholder="nombre" aria-label="Nombre del parámetro" value={p.name} onChange={(e) => setParam(i, { name: e.target.value })} spellCheck={false} autoCapitalize="off" />
              <select aria-label="Tipo" value={p.type} onChange={(e) => setParam(i, { type: e.target.value as ParameterType })}>
                {(Object.keys(TYPE_LABEL) as ParameterType[]).map((t) => (
                  <option key={t} value={t}>
                    {TYPE_LABEL[t]}
                  </option>
                ))}
              </select>
              <input className="mono" placeholder="valor fijo (opcional)" aria-label="Valor fijo" value={p.fixed} onChange={(e) => setParam(i, { fixed: e.target.value })} spellCheck={false} autoCapitalize="off" />
              <label className="conn-check" title="La consulta falla si falta">
                <input type="checkbox" checked={p.required} disabled={p.fixed.trim() !== ""} onChange={(e) => setParam(i, { required: e.target.checked })} />
                Obligatorio
              </label>
              <button type="button" className="link conn-danger" aria-label={`Quitar ${p.name || "parámetro"}`} onClick={() => setParams(params.filter((_, j) => j !== i))}>
                Quitar
              </button>
            </div>
          ))}
          <button type="button" className="link conn-add" onClick={() => setParams([...params, { name: "", type: "string", required: false, fixed: "" }])}>
            Agregar parámetro
          </button>
        </div>
      )}
      <label className="conn-check">
        <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} />
        Activa
      </label>
      {error && <p className="ai-error" role="alert">{error}</p>}
      <div className="conn-buttons">
        <button type="submit" className="primary small" disabled={busy || !name.trim() || !(statementKind ? statement.trim() : path.trim())}>
          {busy ? "Guardando…" : "Guardar"}
        </button>
        <button type="button" className="secondary small" onClick={onDone} disabled={busy}>
          Cancelar
        </button>
        {existing && (
          <span className="conn-delete">
            {confirm ? (
              <>
                <span>¿Eliminar la operación?</span>
                <button type="button" className="link conn-danger" onClick={remove} disabled={busy}>
                  Eliminar
                </button>
                <button type="button" className="link" onClick={() => setConfirm(false)}>
                  No
                </button>
              </>
            ) : (
              <button type="button" className="link conn-danger" onClick={() => setConfirm(true)}>
                Eliminar
              </button>
            )}
          </span>
        )}
      </div>
    </form>
  );
}
