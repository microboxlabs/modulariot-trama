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

function rowsOf(s: NodeState | undefined, tab: SheetTab): number | undefined {
  if (tab === "in") return s?.rowsIn;
  return tab === "out" ? s?.rowsLeftOut : s?.rowsOut;
}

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
  const rows = rowsOf(s, tab);
  if (rows === undefined) return NOT_RUN[n.kind];
  if (rows === 0) return "Sin filas.";
  return null;
}

const ROWS_TAB: Partial<Record<SheetTab, RowsTab>> = { result: "result", in: "in", out: "out" };
const ARROW_STEP: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1 };

type Spec = ReturnType<typeof prepSpecOf>;

const checksOf = (spec: Spec): Check[] => (spec && "checks" in spec ? spec.checks : undefined) ?? [];
const nodeTitle = (node: PrepNode, spec: Spec) => (node.kind === "table" ? prepName(node) : (spec as { title?: string })?.title || prepName(node));

function openView(id: string, s: NodeState | undefined): { tab: SheetTab; check: number | null } {
  const stored = sheetView(id);
  const tab: SheetTab = stored?.tab ?? (s?.status === "needs_review" ? "how" : "result");
  return { tab, check: tab === "result" ? (stored?.check ?? null) : null };
}

function rowsTabOf(tab: SheetTab, check: number | null): RowsTab | null {
  if (check !== null) return `check:${check}`;
  return ROWS_TAB[tab] ?? null;
}

function profiledNode(tab: SheetTab, check: number | null, id: string, main: PrepNode | undefined): string | undefined {
  if (tab === "in") return main?.id;
  return tab === "result" && check === null ? id : undefined;
}

function downloadText(python: ReturnType<PrepClient["installing"]>): string | null {
  if (!python) return null;
  const share = python.total ? Math.round((python.received / python.total) * 100) : 0;
  return `Descargando Python… ${num(share)} %`;
}

function sentenceOf(node: PrepNode, spec: Spec, s: NodeState | undefined, look: PrepLook): string {
  if (node.kind === "source") {
    const b = sourceBody(look, spec as SourceSpec | null);
    return b.kind === "rows" ? `${rowsText(s!.rowsOut!)} · ${b.text}` : b.text;
  }
  if (!spec) return "";
  if ("says" in spec) return spec.says || "";
  return ("description" in spec ? spec.description : "") || "";
}

function footText(model: RowsModel | null, tab: SheetTab, check: number | null, quality: string | null): string {
  if (model?.total == null || tab === "how" || tab === "checks") return "";
  const left = `${num(model.count)} de ${rowsText(model.total)}`;
  if (tab !== "result" || check !== null || !quality) return left;
  return left + (quality === "Ejemplo" ? " · calculadas con datos de ejemplo" : " · de una muestra");
}

function addedColumns(prep: PrepClient, board: string, kind: PrepNode["kind"], tab: SheetTab, main: PrepNode | undefined, after: NodeState["columns"]): Set<string> {
  if (kind !== "step" || tab !== "result" || !main) return new Set<string>();
  const before = new Set((prep.nodeState(board, main.id)?.columns ?? []).map((c) => c.name));
  return before.size ? new Set((after ?? []).map((c) => c.name).filter((c) => !before.has(c))) : new Set<string>();
}

async function withPython(prep: PrepClient, then: () => Promise<void>, fail: (e: unknown) => void) {
  try {
    await prep.ensureCapability("python");
    await then();
  } catch (e) {
    fail(e);
  }
}

async function approveStep(prep: PrepClient, store: BoardStore, board: string, id: string, run: () => void) {
  const step = prepSpecOf(store.get().nodes[id] as PrepNode & { kind: "step" });
  if (!step) return;
  await prep.approve(board, id, await codeHash(step.code));
  run();
}

function useRowsModel(prep: PrepClient, board: string, id: string, rowsTab: RowsTab | null, empty: string | null, stamp: string): RowsModel | null {
  const model = useMemo(
    () => (rowsTab && !empty ? new RowsModel((offset, limit) => prep.rows(board, id, rowsTab, offset, limit)) : null),
    [prep, board, id, rowsTab, empty, stamp], // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => {
    model?.show(0, 1);
    return () => model?.dispose();
  }, [model]);
  useSyncExternalStore(model?.subscribe ?? subscribeSheets, () => model?.version ?? -1);
  return model;
}

function useProfiles(prep: PrepClient, board: string, profileOf: string | undefined, stamp: string, model: RowsModel | null) {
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
  const engine = profiles?.key === profileKey ? new Map(profiles.list.map((p) => [p.name, fromProfile(p)])) : null;
  return { engine, rows: profiles?.list[0]?.rows };
}

function useColumns(model: RowsModel | null, added: Set<string>): GridColumn[] {
  const firstRows = model?.columns ? model.loaded().slice(0, 60) : null;
  return useMemo(
    () => (model?.columns && firstRows ? gridColumns(model.columns, firstRows, added) : []),
    [model, model?.columns, added], // eslint-disable-line react-hooks/exhaustive-deps
  );
}

function useEscape(ref: React.RefObject<HTMLElement | null>, onEscape: () => void) {
  const latest = useRef(onEscape);
  latest.current = onEscape;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !ref.current?.contains(e.target as Node)) return;
      e.preventDefault();
      latest.current();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [ref]);
}

function Tabs({ id, tabs, tab, onPick }: Readonly<{ id: string; tabs: TabDef[]; tab: SheetTab; onPick: (t: SheetTab) => void }>) {
  const tabRefs = useRef(new Map<SheetTab, HTMLButtonElement>());
  const onTabKey = (e: React.KeyboardEvent) => {
    const step = ARROW_STEP[e.key];
    if (!step) return;
    e.preventDefault();
    const i = tabs.findIndex((t) => t.id === tab);
    const next = tabs[(i + step + tabs.length) % tabs.length].id;
    onPick(next);
    tabRefs.current.get(next)?.focus();
  };
  const keep = (t: SheetTab, el: HTMLButtonElement | null) => {
    if (el) tabRefs.current.set(t, el);
    else tabRefs.current.delete(t);
  };
  return (
    <div className="pp-tabs">
      <div className="pp-tabs-in" role="tablist" aria-label="Vistas del nodo">
        {tabs.map((t) => (
          <button key={t.id} ref={(el) => keep(t.id, el)} type="button" role="tab" id={`pp-tab-${id}-${t.id}`} onKeyDown={onTabKey}
            aria-selected={tab === t.id} tabIndex={tab === t.id ? 0 : -1} className={t.out ? "pp-tab out" : "pp-tab"} onClick={() => onPick(t.id)}>
            {t.label}
            {t.count !== undefined && <span className="pp-count">{num(t.count)}</span>}
          </button>
        ))}
      </div>
    </div>
  );
}

function CheckNote({ check, checks, state, onClear }: Readonly<{ check: number | null; checks: Check[]; state: NodeState | undefined; onClear: () => void }>) {
  if (check === null || !checks[check]) return null;
  return (
    <div className="pp-note">
      <span><b>{checkWords(checks[check]).text}</b>: {failingText(checks[check], state?.checks?.[check]?.failing ?? 0)}</span>
      <button type="button" className="pp-link" onClick={onClear}>Quitar filtro</button>
    </div>
  );
}

interface ActionProps {
  node: PrepNode;
  state: NodeState | undefined;
  now: number;
  python: boolean;
  pythonText: string | null;
  onApprove: () => void;
  onPython: () => void;
  onRun: () => void;
  onReload: () => void;
}

function Action({ node, state: s, now, python, pythonText, onApprove, onPython, onRun, onReload }: Readonly<ActionProps>) {
  const busy = s?.status === "running" || s?.status === "queued";
  if (node.kind === "source") return <button type="button" className="pp-btn" disabled={busy || s?.status === "waiting_file"} onClick={onReload}>Volver a cargar</button>;
  if (node.kind !== "step") return s?.at ? <span>Actualizada {whenText(s.at, now)}</span> : null;
  if (s?.status === "needs_review") return <button type="button" className="pp-btn primary" disabled={python} onClick={onApprove}>{pythonText ?? "Ejecutar este paso"}</button>;
  if (s?.status === "error" && s.error?.code === "python_missing") return <button type="button" className="pp-btn primary" disabled={python} onClick={onPython}>{pythonText ?? "Descargar Python"}</button>;
  return <button type="button" className="pp-btn" disabled={busy} onClick={onRun}>Ejecutar paso</button>;
}

interface BodyProps {
  board: string;
  node: PrepNode;
  doc: BoardDoc;
  state: NodeState | undefined;
  prep: PrepClient;
  store: BoardStore;
  tab: SheetTab;
  check: number | null;
  checks: Check[];
  empty: string | null;
  model: RowsModel | null;
  columns: GridColumn[];
  spread: (c: GridColumn) => Spread | undefined;
  profileRows: number;
  label: string;
  onRun: () => void;
  onError: (e: unknown) => void;
  onCheckRows: (i: number) => void;
}

function Body({ board, node, doc, state: s, prep, store, tab, check, checks, empty, model, columns, spread, profileRows, label, onRun, onError, onCheckRows }: Readonly<BodyProps>) {
  if (tab === "how") return <How board={board} node={node} doc={doc} state={s} prep={prep} store={store} onRun={onRun} onError={onError} />;
  if (tab === "checks") return <Checks node={node} state={s} checks={checks} onRows={onCheckRows} />;
  if (empty && s?.status === "error" && tab === "result") return <div className="pp-empty-state"><ErrorLine error={s.error ?? { code: "", message: "" }} /></div>;
  if (empty) return <div className="pp-empty-state">{empty}</div>;
  if (model?.error) return <div className="pp-empty-state"><ErrorLine error={model.error} /></div>;
  if (model?.total === 0) return <div className="pp-empty-state">Sin filas.</div>;
  if (model && columns.length) return <Grid model={model} columns={columns} spread={spread} profileRows={profileRows} label={label} flagged={check === null ? undefined : new Set(checkWords(checks[check]).columns)} />;
  return <div className="pp-empty-state">Cargando filas…</div>;
}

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
  const checks = checksOf(spec);
  const tabs = tabsOf(node, s, checks);
  const { tab, check } = openView(id, s);
  const now = useNow(s?.status === "running");
  const nodeRef = useRef<HTMLDivElement>(null);

  const fail = (e: unknown) => onToast(errorText(prepError(e)));
  const run = (options: Parameters<PrepClient["run"]>[0]) => {
    prep.setDoc(store.get());
    prep.run(options).catch(fail);
  };
  const runStep = () => run({ nodes: [id] });
  const python = prep.installing("python");

  const main = node.kind === "step" ? mainInput(doc, node) : undefined;
  const rowsTab = rowsTabOf(tab, check);
  const stamp = `${s?.status}|${s?.at}|${s?.rowsOut}|${s?.load?.id}`;
  const empty = rowsTab && check === null ? emptyText(node, s, tab) : null;
  const model = useRowsModel(prep, board, id, rowsTab, empty, stamp);

  const profileOf = profiledNode(tab, check, id, main);
  const profiles = useProfiles(prep, board, profileOf, stamp, model);
  const added = useMemo(() => addedColumns(prep, board, node.kind, tab, main, s?.columns), [node.kind, tab, main, prep, board, s?.columns]);
  const columns = useColumns(model, added);
  const loaded = model?.columns ? model.loaded() : [];
  const spread = (c: GridColumn): Spread | undefined => (profileOf ? profiles.engine?.get(c.name) : localSpread(c, loaded));
  const profileRows = profileOf ? (profiles.rows ?? model?.total ?? 0) : loaded.length;

  const pick = (t: SheetTab) => setSheetView(id, { tab: t, check: null });
  const fold = () => {
    view.toggleQuery(id, false);
    document.querySelector<HTMLCanvasElement>("canvas.board")?.focus();
  };
  useEscape(nodeRef, fold);

  const look = { node, state: s, now, changedAt: prep.changedAt(board, id), engine: undefined } as unknown as PrepLook;
  const title = nodeTitle(node, spec);

  return (
    <div className="pp-node" data-node={id} ref={nodeRef}>
      <button type="button" className="pp-fold" onClick={fold} aria-label="Plegar" title="Plegar (Esc)">
        <FoldIcon />
      </button>
      <section className="pp-sheet" aria-label={title}>
        <p className="pp-sentence">{sentenceOf(node, spec, s, look)}</p>
        <Tabs id={id} tabs={tabs} tab={tab} onPick={pick} />
        <div className="pp-main">
          <div className="pp-body" role="tabpanel" aria-labelledby={`pp-tab-${id}-${tab}`}>
            <CheckNote check={check} checks={checks} state={s} onClear={() => pick("result")} />
            <Body board={board} node={node} doc={doc} state={s} prep={prep} store={store} tab={tab} check={check} checks={checks} empty={empty} model={model}
              columns={columns} spread={spread} profileRows={profileRows} label={`Filas de ${title}`} onRun={runStep} onError={fail}
              onCheckRows={(i) => setSheetView(id, { tab: "result", check: i })} />
          </div>
          {node.kind === "table" && <Readers table={prepName(node)} miniatures={miniatures} onOpen={onOpenBoard} />}
        </div>
        <footer className="pp-foot">
          <span>{footText(model, tab, check, qualityWord(s))}</span>
          <span className="pp-sp" />
          <Action node={node} state={s} now={now} python={!!python} pythonText={downloadText(python)} onRun={runStep} onReload={() => run({ nodes: [id], reload: [id] })}
            onApprove={() => void withPython(prep, () => approveStep(prep, store, board, id, runStep), fail)}
            onPython={() => void withPython(prep, async () => runStep(), fail)} />
        </footer>
      </section>
    </div>
  );
}

function checkClass(r: { ok: boolean } | undefined): string {
  if (!r) return "";
  return r.ok ? "ok" : "bad";
}

const NO_CHECKS: Record<PrepNode["kind"], string> = {
  source: "Las fuentes no tienen comprobaciones.",
  table: "Esta tabla no tiene comprobaciones.",
  step: "Este paso no tiene comprobaciones.",
};

function Checks({ node, state, checks, onRows }: Readonly<{ node: PrepNode; state: NodeState | undefined; checks: Check[]; onRows: (i: number) => void }>) {
  if (state?.status === "needs_review") return <div className="pp-empty-state">Las comprobaciones corren cuando apruebes y ejecutes este paso.</div>;
  if (!checks.length) return <div className="pp-empty-state">{NO_CHECKS[node.kind]}</div>;
  return (
    <ul className="pp-checks" data-scroll="">
      {checks.map((c, i) => {
        const r = state?.status === "done" ? state.checks?.[i] : undefined;
        const words = checkWords(c);
        const bad = r && !r.ok;
        return (
          <li key={JSON.stringify(c)} className={checkClass(r)}>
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

const escapeRe = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** The check's sentence with its column names set apart. */
function CheckText({ text, columns }: Readonly<{ text: string; columns: string[] }>) {
  if (!columns.length) return <>{text}</>;
  const parts = text.split(new RegExp(`(${columns.map(escapeRe).join("|")})`));
  let at = 0;
  return (
    <>
      {parts.map((p) => {
        const from = at;
        at += p.length;
        return columns.includes(p) ? <b key={from} className="pp-col">{p}</b> : p;
      })}
    </>
  );
}

