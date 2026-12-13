import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { BoardDoc } from "../../board/document";
import { num } from "../../board/kinds/format";
import { prepInputs, prepName, prepSpecOf, type Check, type PrepNode, type SourceSpec } from "../../board/prep";
import { qualityWord, rowsText, sourceBody, whenText, type PrepLook } from "../../board/prepnode";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import type { PrepClient } from "../../prep/client";
import type { Miniatures } from "../../prep/miniatures";
import { prepError } from "../../prep/transport";
import type { ColumnProfile, NodeState, RowsTab } from "../../prep/types";
import { gridColumns, localSpread, type GridColumn, type Spread } from "./cells";
import { errorText } from "../../prep/errors";
import { checkWords, failingText } from "./copy";
import { Grid } from "./Grid";
import { ErrorLine, How } from "./How";
import { Readers } from "./Readers";
import { RowsModel } from "./rows";
import { setSheetView, sheetVersion, sheetView, subscribeSheets, type SheetTab } from "./sheetState";

const FoldIcon = () => (
  <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8.5 2.5v3h3M5.5 11.5v-3h-3M8.5 5.5 12 2M5.5 8.5 2 12" />
  </svg>
);

/** The quality chip of data that is not complete. */
export function QualityChip({ word }: Readonly<{ word: string }>) {
  return <span className="pp-chip">{word}</span>;
}

/** SHA-256 of `text` in hex: what the person approves of a Python step. */
export async function codeHash(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const fromProfile = (p: ColumnProfile): Spread => ({ complete: p.complete, distinct: p.distinct, top: p.top, min: p.min, max: p.max, ...(p.bins ? { bins: p.bins.map((b) => b.count) } : {}) });

function useNow(on: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

/** The input a step counts its rows against: `main`, else its first input. */
function mainInput(doc: BoardDoc, n: PrepNode): PrepNode | undefined {
  const ids = prepInputs(doc).get(n.id) ?? [];
  const main = n.kind === "step" ? prepSpecOf(n)?.main : undefined;
  const id = (main && ids.find((i) => prepName(doc.nodes[i]) === main)) || ids[0];
  return id ? (doc.nodes[id] as PrepNode) : undefined;
}

interface TabDef {
  id: SheetTab;
  label: string;
  count?: number;
  out?: boolean;
}

function tabsOf(n: PrepNode, s: NodeState | undefined, checks: Check[]): TabDef[] {
  const result: TabDef = { id: "result", label: "Resultado", count: s?.rowsOut };
  const review = s?.status === "needs_review";
  const checkTab: TabDef = { id: "checks", label: "Comprobaciones", count: review ? undefined : checks.length };
  const how: TabDef = { id: "how", label: "Cómo" };
  if (n.kind !== "step") return [result, checkTab, how];
  const keyed = !!prepSpecOf(n)?.key?.length;
  return [result, { id: "in", label: "Entran", count: s?.rowsIn }, { id: "out", label: "Fuera", count: keyed ? s?.rowsLeftOut : undefined, out: true }, checkTab, how];
}

const NOT_RUN: Record<PrepNode["kind"], string> = {
  source: "Esta fuente todavía no se lee.",
  step: "Este paso todavía no se ejecuta.",
  table: "Esta tabla todavía no se publica.",
};

/** Why a rows tab has no rows to show, or null when it has. */
function emptyText(n: PrepNode, s: NodeState | undefined, tab: SheetTab): string | null {
  if (s?.status === "waiting_file") return "Falta este archivo. Arrástralo aquí.";
  if (tab === "out") {
    if (!prepSpecOf(n as PrepNode & { kind: "step" })?.key?.length) return "Este paso no tiene una columna clave, así que no se puede listar qué filas quedaron fuera.";
    if (s?.rowsLeftOut === 0) return "No quedó ninguna fila fuera.";
  }
  if (s?.status === "needs_review") return "Este paso espera tu revisión: su programa está en Cómo.";
  if (s?.status === "running") return n.kind === "source" ? "Leyendo…" : "Procesando…";
  if (s?.status === "queued") return "En cola…";
  const rows = tab === "in" ? s?.rowsIn : tab === "out" ? s?.rowsLeftOut : s?.rowsOut;
  if (rows === undefined) return NOT_RUN[n.kind];
  if (rows === 0) return "Sin filas.";
  return null;
}

const ROWS_TAB: Partial<Record<SheetTab, RowsTab>> = { result: "result", in: "in", out: "out" };

interface Props {
  node: PrepNode;
  doc: BoardDoc;
  view: BoardView;
  store: BoardStore;
  prep: PrepClient;
  miniatures: Miniatures;
  onOpenBoard: (id: string) => void;
  onToast: (message: string) => void;
}

/** The open prep node: tabs with its rows, its checks and how it works, and the node's action. */
export function Sheet({ node, doc, view, store, prep, miniatures, onOpenBoard, onToast }: Readonly<Props>) {
  useSyncExternalStore(prep.subscribe, () => prep.version);
  useSyncExternalStore(subscribeSheets, sheetVersion);
  const board = doc.id;
  const id = node.id;
  const s = prep.nodeState(board, id);
  const spec = prepSpecOf(node);
  const checks: Check[] = (spec && "checks" in spec ? spec.checks : undefined) ?? [];
  const tabs = tabsOf(node, s, checks);
  const stored = sheetView(id);
  const tab: SheetTab = stored?.tab ?? (s?.status === "needs_review" ? "how" : "result");
  const check = tab === "result" ? (stored?.check ?? null) : null;
  const now = useNow(s?.status === "running");
  const tabRefs = useRef(new Map<SheetTab, HTMLButtonElement>());

  const fail = (e: unknown) => onToast(errorText(prepError(e)));
  const run = (options: Parameters<PrepClient["run"]>[0]) => {
    prep.setDoc(store.get());
    prep.run(options).catch(fail);
  };
  const runStep = () => run({ nodes: [id] });
  const withPython = async (then: () => Promise<void>) => {
    try {
      await prep.ensureCapability("python");
      await then();
    } catch (e) {
      fail(e);
    }
  };
  const approve = () =>
    withPython(async () => {
      const step = prepSpecOf(store.get().nodes[id] as PrepNode & { kind: "step" });
      if (!step) return;
      await prep.approve(board, id, await codeHash(step.code));
      run({ nodes: [id] });
    });
  const python = prep.installing("python");
  const pythonText = python ? `Descargando Python… ${num(python.total ? Math.round((python.received / python.total) * 100) : 0)} %` : null;

  const main = node.kind === "step" ? mainInput(doc, node) : undefined;
  const rowsTab: RowsTab | null = check !== null ? `check:${check}` : (ROWS_TAB[tab] ?? null);
  const stamp = `${s?.status}|${s?.at}|${s?.rowsOut}|${s?.load?.id}`;
  const empty = rowsTab && check === null ? emptyText(node, s, tab) : null;
  const model = useMemo(
    () => (rowsTab && !empty ? new RowsModel((offset, limit) => prep.rows(board, id, rowsTab, offset, limit)) : null),
    [prep, board, id, rowsTab, empty, stamp], // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => {
    model?.show(0, 1);
    return () => model?.dispose();
  }, [model]);
  useSyncExternalStore(model?.subscribe ?? subscribeSheets, () => model?.version ?? -1);

  const profileOf = tab === "in" ? main?.id : tab === "result" && check === null ? id : undefined;
  const [profiles, setProfiles] = useState<{ key: string; list: ColumnProfile[] } | null>(null);
  const profileKey = profileOf ? `${profileOf}|${stamp}` : "";
  useEffect(() => {
    if (!profileOf || !model) return;
    let alive = true;
    prep.profile(board, profileOf).then((list) => alive && setProfiles({ key: profileKey, list }), () => alive && setProfiles(null));
    return () => {
      alive = false;
    };
  }, [prep, board, profileOf, profileKey, model]);

  const added = useMemo(() => {
    if (node.kind !== "step" || tab !== "result" || !main) return new Set<string>();
    const before = new Set((prep.nodeState(board, main.id)?.columns ?? []).map((c) => c.name));
    return before.size ? new Set((s?.columns ?? []).map((c) => c.name).filter((c) => !before.has(c))) : new Set<string>();
  }, [node.kind, tab, main, prep, board, s?.columns]);

  const firstRows = model?.columns ? model.loaded().slice(0, 60) : null;
  const columns: GridColumn[] = useMemo(
    () => (model?.columns && firstRows ? gridColumns(model.columns, firstRows, added) : []),
    [model, model?.columns, added], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const engine = profiles?.key === profileKey ? new Map(profiles.list.map((p) => [p.name, fromProfile(p)])) : null;
  const loaded = model?.columns ? model.loaded() : [];
  const spread = (c: GridColumn): Spread | undefined => (profileOf ? engine?.get(c.name) : localSpread(c, loaded));
  const profileRows = profileOf ? (profiles?.list[0]?.rows ?? model?.total ?? 0) : loaded.length;

  const pick = (t: SheetTab) => setSheetView(id, { tab: t, check: null });
  const onTabKey = (e: React.KeyboardEvent) => {
    const i = tabs.findIndex((t) => t.id === tab);
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = tabs[(i + step + tabs.length) % tabs.length].id;
    pick(next);
    tabRefs.current.get(next)?.focus();
  };

  const fold = () => {
    view.toggleQuery(id, false);
    document.querySelector<HTMLCanvasElement>("canvas.board")?.focus();
  };
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== "Escape" || e.defaultPrevented) return;
    e.preventDefault();
    fold();
  };

  const look = { node, state: s, now, changedAt: prep.changedAt(board, id), engine: undefined } as unknown as PrepLook;
  let sentence: string;
  if (node.kind === "source") {
    const b = sourceBody(look, spec as SourceSpec | null);
    sentence = b.kind === "rows" ? `${rowsText(s!.rowsOut!)} · ${b.text}` : b.text;
  } else sentence = (spec && ("says" in spec ? spec.says : "description" in spec ? spec.description : "")) || "";

  const quality = qualityWord(s);
  let body: React.ReactNode;
  if (tab === "how") body = <How board={board} node={node} doc={doc} state={s} prep={prep} store={store} onRun={runStep} onError={fail} />;
  else if (tab === "checks") body = <Checks node={node} state={s} checks={checks} onRows={(i) => setSheetView(id, { tab: "result", check: i })} />;
  else if (empty) body = s?.status === "error" && tab === "result" ? <div className="pp-empty-state"><ErrorLine error={s.error ?? { code: "", message: "" }} /></div> : <div className="pp-empty-state">{empty}</div>;
  else if (model?.error) body = <div className="pp-empty-state"><ErrorLine error={model.error} /></div>;
  else if (model?.total === 0) body = <div className="pp-empty-state">Sin filas.</div>;
  else if (model && columns.length) body = <Grid model={model} columns={columns} spread={spread} profileRows={profileRows} label={`Filas de ${node.kind === "table" ? prepName(node) : (spec as { title?: string })?.title || prepName(node)}`} flagged={check !== null ? new Set(checkWords(checks[check]).columns) : undefined} />;
  else body = <div className="pp-empty-state">Cargando filas…</div>;

  const checkNote = check !== null && checks[check] ? (
    <div className="pp-note">
      <span><b>{checkWords(checks[check]).text}</b>: {failingText(checks[check], s?.checks?.[check]?.failing ?? 0)}</span>
      <button type="button" className="pp-link" onClick={() => pick("result")}>Quitar filtro</button>
    </div>
  ) : null;

  const rowsShown = model?.total != null && tab !== "how" && tab !== "checks";
  let left = rowsShown ? `${num(model!.count)} de ${rowsText(model!.total!)}` : "";
  if (left && tab === "result" && check === null && quality) left += quality === "Ejemplo" ? " · calculadas con datos de ejemplo" : " · de una muestra";

  let action: React.ReactNode = null;
  const busy = s?.status === "running" || s?.status === "queued";
  if (node.kind === "step") {
    if (s?.status === "needs_review") action = <button type="button" className="pp-btn primary" disabled={!!python} onClick={() => void approve()}>{pythonText ?? "Ejecutar este paso"}</button>;
    else if (s?.status === "error" && s.error?.code === "python_missing") action = <button type="button" className="pp-btn primary" disabled={!!python} onClick={() => void withPython(async () => runStep())}>{pythonText ?? "Descargar Python"}</button>;
    else action = <button type="button" className="pp-btn" disabled={busy} onClick={runStep}>Ejecutar paso</button>;
  } else if (node.kind === "source") {
    action = <button type="button" className="pp-btn" disabled={busy || s?.status === "waiting_file"} onClick={() => run({ nodes: [id], reload: [id] })}>Volver a cargar</button>;
  } else if (s?.at) action = <span>Actualizada {whenText(s.at, now)}</span>;

  return (
    <div className="pp-node" data-node={id} onKeyDown={onKey}>
      <button type="button" className="pp-fold" onClick={fold} aria-label="Plegar" title="Plegar (Esc)">
        <FoldIcon />
      </button>
      <section className="pp-sheet" aria-label={node.kind === "table" ? prepName(node) : (spec as { title?: string })?.title || prepName(node)}>
        <p className="pp-sentence">{sentence}</p>
        <div className="pp-tabs">
          <div className="pp-tabs-in" role="tablist" aria-label="Vistas del nodo" onKeyDown={onTabKey}>
            {tabs.map((t) => (
              <button key={t.id} ref={(el) => void (el ? tabRefs.current.set(t.id, el) : tabRefs.current.delete(t.id))} type="button" role="tab" id={`pp-tab-${id}-${t.id}`}
                aria-selected={tab === t.id} tabIndex={tab === t.id ? 0 : -1} className={t.out ? "pp-tab out" : "pp-tab"} onClick={() => pick(t.id)}>
                {t.label}
                {t.count !== undefined && <span className="pp-count">{num(t.count)}</span>}
              </button>
            ))}
          </div>
        </div>
        <div className="pp-main">
          <div className="pp-body" role="tabpanel" aria-labelledby={`pp-tab-${id}-${tab}`}>
            {checkNote}
            {body}
          </div>
          {node.kind === "table" && <Readers table={prepName(node)} miniatures={miniatures} onOpen={onOpenBoard} />}
        </div>
        <footer className="pp-foot">
          <span>{left}</span>
          <span className="pp-sp" />
          {action}
        </footer>
      </section>
    </div>
  );
}

function Checks({ node, state, checks, onRows }: Readonly<{ node: PrepNode; state: NodeState | undefined; checks: Check[]; onRows: (i: number) => void }>) {
  if (state?.status === "needs_review") return <div className="pp-empty-state">Las comprobaciones corren cuando apruebes y ejecutes este paso.</div>;
  if (!checks.length) return <div className="pp-empty-state">{node.kind === "source" ? "Las fuentes no tienen comprobaciones." : node.kind === "table" ? "Esta tabla no tiene comprobaciones." : "Este paso no tiene comprobaciones."}</div>;
  return (
    <ul className="pp-checks" data-scroll="">
      {checks.map((c, i) => {
        const r = state?.status === "done" ? state.checks?.[i] : undefined;
        const words = checkWords(c);
        const bad = r && !r.ok;
        return (
          <li key={i} className={bad ? "bad" : r ? "ok" : ""}>
            <i className="pp-dot" aria-hidden="true" />
            <span className="pp-check-text"><CheckText text={words.text} columns={words.columns} /></span>
            {bad ? (
              <>
                <span className="pp-failing">{failingText(c, r.failing)}</span>
                <button type="button" className="pp-link" onClick={() => onRows(i)}>Ver filas</button>
              </>
            ) : (
              <span className="pp-muted">{r ? "Se cumple" : "Sin comprobar"}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** The check's sentence with its column names set apart. */
function CheckText({ text, columns }: Readonly<{ text: string; columns: string[] }>) {
  if (!columns.length) return <>{text}</>;
  const parts = text.split(new RegExp(`(${columns.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`));
  return <>{parts.map((p, i) => (columns.includes(p) ? <b key={i} className="pp-col">{p}</b> : p))}</>;
}

