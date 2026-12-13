import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { isQueryNode, type BoardDoc } from "../../board/document";
import { prepInputs, prepName, prepSpecOf, type PrepNode, type SourceSpec, type StepSpec, type TableSpec } from "../../board/prep";
import { queryTitle } from "../../board/query";
import type { BoardStore } from "../../board/store";
import type { PrepClient } from "../../prep/client";
import type { FileProfile, NodeState, PrepError } from "../../prep/types";
import { errorText } from "../../prep/errors";

const SqlCodeEditor = lazy(() => import("../live/SqlCodeEditor"));

/** How long typing in the code waits before it is saved to the board. */
export const SAVE_MS = 600;

export function ErrorLine({ error }: Readonly<{ error: PrepError }>) {
  return (
    <div className="pp-error" role="alert">
      <p>{errorText(error)}</p>
      <pre>{error.message}</pre>
    </div>
  );
}

function titleOf(n: PrepNode | undefined): string {
  if (!n) return "";
  return n.kind === "table" ? prepName(n) : (prepSpecOf(n)?.title || prepName(n));
}

/** The step's code, saved to the board a moment after typing stops; the board's own changes come in when nothing is pending. */
function CodeField({ store, node, spec, onRun }: Readonly<{ store: BoardStore; node: PrepNode; spec: StepSpec; onRun: () => void }>) {
  const [text, setText] = useState(spec.code);
  const saved = useRef(spec.code);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const id = node.id;

  const save = (code: string) => {
    clearTimeout(timer.current);
    timer.current = undefined;
    if (code === saved.current) return;
    saved.current = code;
    store.edit((d) => {
      const n = d.nodes[id];
      if (n) n.spec.code = code;
    });
  };

  useEffect(() => {
    if (timer.current === undefined && spec.code !== saved.current) {
      saved.current = spec.code;
      setText(spec.code);
    }
  }, [spec.code]);

  const latest = useRef(text);
  latest.current = text;
  useEffect(() => () => save(latest.current), []); // eslint-disable-line react-hooks/exhaustive-deps

  const change = (code: string) => {
    setText(code);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => save(code), SAVE_MS);
  };
  const run = () => {
    save(latest.current);
    onRun();
  };
  const python = spec.language === "python";
  const label = python ? "Programa en Python del paso" : "Consulta SQL del paso";
  const plain = (
    <textarea className="pp-code-plain" value={text} onChange={(e) => change(e.target.value)} onBlur={() => save(latest.current)} spellCheck={false} aria-label={label} rows={8} />
  );
  return (
    <div className="pp-code" onBlur={() => save(latest.current)}>
      <Suspense fallback={plain}>
        <SqlCodeEditor value={text} onChange={change} onRun={run} dialect={python ? null : "PROJECT"} errorAt={null} placeholder={python ? "" : "select * from entrada"} label={label} />
      </Suspense>
    </div>
  );
}

const sourcePath = (board: string, node: string, load: NonNullable<NodeState["load"]>) => {
  const ext = load.file?.split(".").pop()?.toLowerCase() ?? "";
  return `datos/fuentes/${board}/${node}/cargas/${load.id}/original.${ext}`;
};

const DELIMITER: Record<string, string> = { ",": "coma", ";": "punto y coma", "\t": "tabulador", "|": "barra" };

/** File, sheet and header row of a file source; a change reloads it with the new options. */
function FileHow({ board, node, spec, state, prep, store, onError }: Readonly<{ board: string; node: PrepNode; spec: SourceSpec; state: NodeState | undefined; prep: PrepClient; store: BoardStore; onError: (e: unknown) => void }>) {
  const origin: { sheet?: string; headerRow?: number } = spec.origin.type === "file" ? spec.origin : {};
  const load = state?.load?.id ? state.load : undefined;
  const [profile, setProfile] = useState<FileProfile | null>(null);
  const [header, setHeader] = useState(String(origin.headerRow ?? 1));
  useEffect(() => setHeader(String(origin.headerRow ?? 1)), [origin.headerRow]);
  const path = load ? sourcePath(board, node.id, load) : null;
  useEffect(() => {
    if (!path) return;
    let alive = true;
    prep.fileProfile({ path }, { ...(origin.sheet ? { sheet: origin.sheet } : {}), ...(origin.headerRow ? { headerRow: origin.headerRow } : {}) }).then(
      (p) => alive && setProfile(p),
      () => alive && setProfile(null),
    );
    return () => {
      alive = false;
    };
  }, [prep, path, origin.sheet, origin.headerRow]);

  const reload = (patch: { sheet?: string; headerRow?: number }) => {
    store.edit((d) => {
      const n = d.nodes[node.id];
      if (n?.spec.origin && typeof n.spec.origin === "object") Object.assign(n.spec.origin as object, patch);
    });
    prep.setDoc(store.get());
    prep.run({ nodes: [node.id], reload: [node.id] }).catch(onError);
  };
  const commitHeader = () => {
    const v = Math.round(Number(header));
    if (!Number.isFinite(v) || v < 1) return setHeader(String(origin.headerRow ?? 1));
    if (v !== (origin.headerRow ?? 1)) reload({ headerRow: v });
  };
  const listed = profile?.sheets ?? [];
  const sheets = origin.sheet && listed.length && !listed.includes(origin.sheet) ? [origin.sheet, ...listed] : listed;
  const read = [profile?.encoding, profile?.delimiter && (DELIMITER[profile.delimiter] ?? profile.delimiter)].filter(Boolean).join(" · ");
  return (
    <dl className="pp-kv">
      <dt>Archivo</dt>
      <dd>{load?.file ?? state?.load?.file ?? "Sin archivo todavía"}</dd>
      {(sheets.length > 0 || origin.sheet) && (
        <>
          <dt><label htmlFor={`pp-sheet-${node.id}`}>Hoja</label></dt>
          <dd>
            {sheets.length > 1 ? (
              <select id={`pp-sheet-${node.id}`} value={origin.sheet ?? sheets[0]} onChange={(e) => reload({ sheet: e.target.value })}>
                {sheets.map((s) => <option key={s} value={s}>{s}</option>)}
              </select>
            ) : (origin.sheet ?? sheets[0])}
          </dd>
        </>
      )}
      <dt><label htmlFor={`pp-header-${node.id}`}>Fila de encabezados</label></dt>
      <dd>
        <input id={`pp-header-${node.id}`} className="pp-num" inputMode="numeric" value={header} disabled={!load}
          onChange={(e) => setHeader(e.target.value)} onBlur={commitHeader} onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()} />
      </dd>
      {read && (
        <>
          <dt>Cómo se leyó</dt>
          <dd>{read}</dd>
        </>
      )}
    </dl>
  );
}

interface HowProps {
  board: string;
  node: PrepNode;
  doc: BoardDoc;
  state: NodeState | undefined;
  prep: PrepClient;
  store: BoardStore;
  onRun: () => void;
  onError: (e: unknown) => void;
}

/** The Cómo tab: what the node does in words, then its code or its reading options. */
export function How({ board, node, doc, state, prep, store, onRun, onError }: Readonly<HowProps>) {
  const spec = prepSpecOf(node);
  const error = state?.status === "error" ? state.error : undefined;
  const feeding = useMemo(() => {
    const e = Object.values(doc.edges).find((x) => x.to === node.id && isQueryNode(doc.nodes[x.from]));
    const q = e ? doc.nodes[e.from] : undefined;
    return isQueryNode(q) ? queryTitle(doc.queries[q.queryId]) : null;
  }, [doc, node.id]);
  const input = doc.nodes[prepInputs(doc).get(node.id)?.[0] ?? ""] as PrepNode | undefined;

  let body: React.ReactNode;
  if (!spec) body = <p className="pp-muted">La definición de este nodo tiene errores.</p>;
  else if (node.kind === "step") {
    const s = spec as StepSpec;
    body = (
      <>
        <p>{s.says || "Sin descripción."}</p>
        <div className="pp-lbl">{s.language === "python" ? "Python" : "SQL"}</div>
        <CodeField store={store} node={node} spec={s} onRun={onRun} />
      </>
    );
  } else if (node.kind === "source") {
    const s = spec as SourceSpec;
    body = s.origin.type === "query"
      ? <p>{feeding ? `La alimenta la consulta «${feeding}».` : "Conecta un nodo de consulta a esta fuente para leer sus filas."}</p>
      : <FileHow board={board} node={node} spec={s} state={state} prep={prep} store={store} onError={onError} />;
  } else {
    const s = spec as TableSpec;
    body = (
      <>
        <p>{s.description || "Sin descripción."}</p>
        <div className="pp-lbl">Se publica desde</div>
        <p>{input ? titleOf(input) : "Sin entrada todavía"}</p>
      </>
    );
  }
  return (
    <div className="pp-how" data-scroll="">
      {error && <ErrorLine error={error} />}
      {body}
    </div>
  );
}
