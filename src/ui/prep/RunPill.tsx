import { autoUpdate, flip, FloatingPortal, offset, shift, useFloating } from "@floating-ui/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BoardDoc } from "../../board/document";
import { num } from "../../board/kinds/format";
import { prepInputs, prepName, prepSpecOf, type PrepNode } from "../../board/prep";
import { rowsText, whenText } from "../../board/prepnode";
import type { PrepClient } from "../../prep/client";
import { prepError } from "../../prep/transport";
import type { NodeState, PrepRun, PrepState } from "../../prep/types";
import { errorText } from "../../prep/errors";
import { QualityChip } from "./Sheet";
import "./prep.css";

/** How long "Listo en 6 s" stays before the pill goes back to idle, in ms. */
export const FINISHED_MS = 4000;

type Seg = "idle" | "stale" | "done" | "now" | "review" | "failed";

export interface PillModel {
  segments: { id: string; seg: Seg }[];
  text: React.ReactNode;
  plain: string;
  button: { label: string; primary: boolean; act: "run" | "stop" | "see" };
  chip?: string;
  failed?: string;
}

function titleOf(n: PrepNode | undefined): string {
  if (!n) return "";
  return n.kind === "table" ? prepName(n) : (prepSpecOf(n)?.title || prepName(n));
}
const steps = (n: number) => `${num(n)} ${n === 1 ? "paso" : "pasos"}`;

const STOP = { label: "Detener", primary: false, act: "stop" } as const;
const RUN = { label: "Ejecutar", primary: false, act: "run" } as const;

function currentOf(doc: BoardDoc, run: PrepRun | undefined): string | undefined {
  const c = run?.current;
  if (c && doc.nodes[c]?.kind === "table") return prepInputs(doc).get(c)?.[0] ?? c;
  return c;
}

function segOf(id: string, s: NodeState | undefined, run: PrepRun | undefined, current: string | undefined): Seg {
  const running = run?.status === "running";
  if (s?.status === "needs_review") return "review";
  if (s?.status === "error") return "failed";
  if (running && current === id) return "now";
  if (running && run.order.includes(id) && run.order.indexOf(id) < run.order.indexOf(run.current ?? "")) return "done";
  return s?.status === "done" ? "idle" : "stale";
}

interface PillParts {
  segments: PillModel["segments"];
  segIds: string[];
  tables: string[];
  nodeState: (id: string) => NodeState | undefined;
  title: (id: string) => string;
}

function runningModel({ segments, segIds, tables, nodeState, title }: PillParts, run: PrepRun, current: string | undefined, now: number, changedAt: (id: string) => number): PillModel {
  const cur = current ?? "";
  const ran = segIds.filter((id) => run.order.includes(id) || id === cur);
  const at = Math.max(1, ran.indexOf(cur) + 1 || ran.filter((id) => nodeState(id)?.status === "done").length);
  const since = changedAt(run.current ?? cur);
  const secs = Number.isFinite(since) ? Math.max(1, Math.round((now - since) / 1000)) : 1;
  if (run.pass === "complete" && tables.some((id) => nodeState(id)?.quality === "sample")) {
    const text = "Vista previa lista · completando…";
    return { segments, text, plain: text, chip: "Muestra", button: STOP };
  }
  const plain = `Paso ${num(at)} de ${num(ran.length)} · ${title(cur)} · ${num(secs)} s`;
  return { segments, plain, text: <>Paso {num(at)} de {num(ran.length)} · <b>{title(cur)}</b> · {num(secs)} s</>, button: STOP };
}

function failedModel({ segments, segIds, title }: PillParts, failed: string): PillModel {
  const at = segIds.indexOf(failed) + 1;
  const button = { label: "Ver", primary: false, act: "see" } as const;
  if (!at) return { segments, plain: `Falló la tabla ${title(failed)}`, text: <>Falló la tabla <b>{title(failed)}</b></>, failed, button };
  return { segments, plain: `Falló el paso ${num(at)} · ${title(failed)}`, text: <>Falló el paso {num(at)} · <b>{title(failed)}</b></>, failed, button };
}

/** What the run pill says and draws for the open board's prep state, at `now`. */
export function pillModel(doc: BoardDoc, order: string[], state: PrepState | undefined, nodeState: (id: string) => NodeState | undefined, now: number, changedAt: (id: string) => number, download: number | null): PillModel {
  const segIds = order.filter((id) => doc.nodes[id]?.kind !== "table");
  const tables = order.filter((id) => doc.nodes[id]?.kind === "table");
  const run = state?.run;
  const current = currentOf(doc, run);
  const title = (id: string) => titleOf(doc.nodes[id] as PrepNode | undefined);
  const failedId = order.find((id) => nodeState(id)?.status === "error");
  const segments = segIds.map((id) => ({ id, seg: segOf(id, nodeState(id), run, current) }));
  const parts: PillParts = { segments, segIds, tables, nodeState, title };

  if (download !== null) {
    const text = `Descargando el motor de datos… ${num(Math.round(download * 100))} %`;
    return { segments, text, plain: text, button: RUN };
  }
  if (run?.status === "running") return runningModel(parts, run, current, now, changedAt);
  if (failedId) return failedModel(parts, failedId);
  if (run?.status === "done" && run.finishedAt && now - Date.parse(run.finishedAt) < FINISHED_MS) {
    const secs = Math.max(1, Math.round((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000));
    const published = run.order.filter((id) => doc.nodes[id]?.kind === "table").length;
    const text = `Listo en ${num(secs)} s · ${num(published)} ${published === 1 ? "tabla" : "tablas"}`;
    return { segments, text, plain: text, button: RUN };
  }
  const pending = segments.filter((s) => s.seg !== "idle").length;
  if (pending) {
    const text = `${steps(pending)} por ejecutar`;
    return { segments, text, plain: text, button: { label: "Ejecutar", primary: true, act: "run" } };
  }
  const last = segIds.map((id) => nodeState(id)?.at).filter((a): a is string => !!a).sort((a, b) => Number(a > b) - Number(a < b)).at(-1);
  const text = [`${steps(segIds.length)} al día`, whenText(last, now)].filter(Boolean).join(" · ");
  return { segments, text, plain: text, button: RUN };
}

function useNow(ms: number) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return now;
}

const DOT: Record<string, string> = { done: "ok", error: "failed", needs_review: "review", running: "now", queued: "stale", stale: "stale", waiting_file: "stale" };

function rowsWord(s: NodeState | undefined): string {
  if (s?.status === "waiting_file") return "falta el archivo";
  if (s?.status === "needs_review") return "espera tu revisión";
  if (s?.status === "error") return "falló";
  if (s?.status === "running") return "procesando…";
  if (s?.rowsOut !== undefined) return rowsText(s.rowsOut);
  return "sin ejecutar";
}

function downloadShare(engine: ReturnType<PrepClient["installing"]>, prep: PrepClient): number | null {
  if (engine) return engine.total ? engine.received / engine.total : 0;
  return prep.runWaiting() ? 0 : null;
}

interface Props {
  doc: BoardDoc;
  prep: PrepClient;
  onShow: (id: string) => void;
  onFailed: (id: string) => void;
  onToast: (message: string) => void;
}

/** Beside the board's title: the run order as a track, what the run is doing, and its action. */
export function RunPill({ doc, prep, onShow, onFailed, onToast }: Readonly<Props>) {
  useSyncExternalStore(prep.subscribe, () => prep.version);
  const now = useNow(500);
  const [open, setOpen] = useState(false);
  const track = useRef<HTMLButtonElement>(null);
  const { refs, floatingStyles } = useFloating({ open, placement: "bottom-start", middleware: [offset(8), flip(), shift({ padding: 8 })], whileElementsMounted: autoUpdate });
  const pop = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      track.current?.focus();
    };
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!pop.current?.contains(t) && !track.current?.contains(t)) setOpen(false);
    };
    window.addEventListener("keydown", key);
    window.addEventListener("pointerdown", down, true);
    pop.current?.querySelector("button")?.focus();
    return () => {
      window.removeEventListener("keydown", key);
      window.removeEventListener("pointerdown", down, true);
    };
  }, [open]);

  const recipe = prep.recipe();
  if (recipe?.board !== doc.id) return null;
  const order = recipe.nodes.map((n) => n.id);
  const nodeState = (id: string) => prep.nodeState(doc.id, id);
  const engine = prep.installing("engine");
  const download = downloadShare(engine, prep);
  const m = pillModel(doc, order, prep.state(doc.id), nodeState, now, (id) => prep.changedAt(doc.id, id), download);

  const act = () => {
    if (m.button.act === "stop") return void prep.cancel(doc.id).catch((e: unknown) => onToast(errorText(prepError(e))));
    if (m.button.act === "see") return m.failed && onFailed(m.failed);
    prep.setDoc(doc);
    prep.run().catch((e: unknown) => onToast(errorText(prepError(e))));
    if (prep.engineMissing() && !engine) void prep.installCapability("engine").catch((e: unknown) => onToast(errorText(prepError(e))));
  };

  return (
    <section className="run-pill" aria-label="Preparación de datos">
      <button ref={(el) => {
        track.current = el;
        refs.setReference(el);
      }} type="button" className="run-track" aria-label="Pasos en orden de ejecución" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {m.segments.map((s) => <i key={s.id} className={`run-seg ${s.seg}`} />)}
      </button>
      <span className="run-text" aria-live="polite" title={m.plain}>{m.text}</span>
      {m.chip && <QualityChip word={m.chip} />}
      <button type="button" className={m.button.primary ? "run-btn primary" : "run-btn"} disabled={download !== null} onClick={act}>{m.button.label}</button>
      {open && (
        <FloatingPortal>
          <dialog ref={(el) => {
            pop.current = el;
            refs.setFloating(el);
          }} style={floatingStyles} className="run-pop" aria-label="Pasos en orden de ejecución" open>
            {order.map((id) => {
              const s = nodeState(id);
              return (
                <button key={id} type="button" onClick={() => {
                  setOpen(false);
                  onShow(id);
                }}>
                  <i className={`run-dot ${DOT[s?.status ?? "stale"]}`} />
                  <span className="run-name">{titleOf(doc.nodes[id] as PrepNode | undefined)}</span>
                  <span className="run-rows">{rowsWord(s)}</span>
                  <span className="run-secs">{s?.seconds !== undefined && s.status === "done" ? `${num(s.seconds, 1)} s` : ""}</span>
                </button>
              );
            })}
          </dialog>
        </FloatingPortal>
      )}
    </section>
  );
}
