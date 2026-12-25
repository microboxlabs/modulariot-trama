import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import type { Connection, DbSchema } from "../../dashboard/server";
import type { LiveFailure } from "../../live/client";
import { ago } from "../../live/data";
import { indent, placeholderHint } from "../Operations";
import { isSqlDialect, namespaceOf, offsetOfPosition, schemaOf, schemaSummary } from "./sqlSchema";

const SqlCodeEditor = lazy(() => import("./SqlCodeEditor"));

const WORDS = {
  sql: { label: "Consulta SQL", title: "Consulta SQL, una sola, de lectura", placeholder: "select ts, valor from lecturas order by ts" },
  soql: { label: "Consulta SOQL", title: "Consulta SOQL, una sola", placeholder: "SELECT Id, Name, Amount FROM Opportunity WHERE IsClosed = false" },
};

interface Props {
  connection: Connection | undefined;
  text: string;
  onText: (text: string) => void;
  onRun: () => void;
  failure: LiveFailure | undefined;
  /** A Salesforce query: SOQL, without parameters. */
  soql?: boolean;
}

/** The plain text area, shown while CodeMirror loads and for connections without a SQL dialect. */
function PlainSql({ text, onText, onRun, soql }: Readonly<Pick<Props, "text" | "onText" | "onRun" | "soql">>) {
  const { label, placeholder } = WORDS[soql ? "soql" : "sql"];
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      onRun();
      return;
    }
    if (e.key !== "Tab") return;
    e.preventDefault();
    const el = e.currentTarget;
    const next = indent(el.value, el.selectionStart, el.selectionEnd, e.shiftKey);
    onText(next.text);
    requestAnimationFrame(() => el.setSelectionRange(next.start, next.end));
  };
  return (
    <textarea className="mono qn-sql" data-scroll="" rows={7} value={text} onChange={(e) => onText(e.target.value)} onKeyDown={onKeyDown}
      spellCheck={false} autoCapitalize="off" placeholder={placeholder} aria-label={label} data-query-text="" />
  );
}

type SchemaState = { schema?: DbSchema; error?: string; busy: boolean };

function useSchema(connection: Connection | undefined): [SchemaState, () => void] {
  const [state, setState] = useState<SchemaState>({ busy: false });
  const [nonce, setNonce] = useState(0);
  const id = connection?.id;
  const type = connection?.type;
  useEffect(() => {
    if (!id || !type) return;
    const p = schemaOf(id, type, nonce > 0);
    if (!p) return;
    let alive = true;
    setState((s) => ({ ...s, busy: true, error: undefined }));
    p.then(
      (schema) => alive && setState({ schema, busy: false }),
      (e: unknown) => alive && setState({ busy: false, error: (e as { message?: string } | null)?.message ?? String(e) }),
    );
    return () => {
      alive = false;
    };
  }, [id, type, nonce]);
  return [state, () => setNonce((n) => n + 1)];
}

function SchemaLine({ state, onRefresh }: Readonly<{ state: SchemaState; onRefresh: () => void }>) {
  let text = "Leyendo el esquema…";
  if (state.error) text = "No se pudo leer el esquema";
  else if (state.schema && !state.busy) text = `Esquema: ${schemaSummary(state.schema)}, leído ${ago(Date.parse(state.schema.readAt))}`;
  return (
    <span className={state.error ? "qn-hint bad" : "qn-hint"} title={state.error}>
      {text} ·{" "}
      <button type="button" className="link qn-inline" disabled={state.busy} onClick={onRefresh}>Actualizar esquema</button>
    </span>
  );
}

/** SQL text of a query node: CodeMirror with the connection's dialect and schema, and the place of the last error. */
export function SqlField({ connection, text, onText, onRun, failure, soql }: Readonly<Props>) {
  const { label, title, placeholder } = WORDS[soql ? "soql" : "sql"];
  const dialect = isSqlDialect(connection?.type) ? connection.type : null;
  const [schema, refresh] = useSchema(dialect ? connection : undefined);
  const namespace = useMemo(() => (schema.schema && dialect ? namespaceOf(schema.schema, dialect) : undefined), [schema.schema, dialect]);
  const errorAt = useMemo(() => (failure?.position ? { offset: offsetOfPosition(text, failure.position) } : null), [failure]); // eslint-disable-line react-hooks/exhaustive-deps
  const plain = <PlainSql text={text} onText={onText} onRun={onRun} soql={soql} />;
  const placeholders = connection ? placeholderHint(connection.type) : "$1 o ?";
  return (
    <div className="qn-field">
      <span>{title}</span>
      {dialect ? (
        <Suspense fallback={plain}>
          <SqlCodeEditor value={text} onChange={onText} onRun={onRun} dialect={dialect} schema={namespace} defaultSchema={schema.schema?.defaultSchema ?? undefined}
            errorAt={errorAt} placeholder={placeholder} label={label} />
        </Suspense>
      ) : plain}
      <span className="qn-hint">{soql ? "Sin parámetros: escribe los valores en la consulta" : `Parámetros: ${placeholders}`}. ⌘↵ ejecuta.</span>
      {dialect && <SchemaLine state={schema} onRefresh={refresh} />}
    </div>
  );
}
