import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { cellCols } from "../../board/kinds/cells";
import { fieldRows, type DetailField } from "../../board/kinds/fields";
import type { DetailCard, DetailRow, NodeAction } from "../../board/kinds/types";
import type { BoardView } from "../../board/view";
import { failureMessage, toFailure, type LookupAnswer } from "../../live/client";

/** Runs the card's lookup for one unit; the layer binds it to the board's live client. */
export type RunLookup = (nodeId: string, lookup: NonNullable<DetailCard["lookup"]>, key: string, signal: AbortSignal) => Promise<LookupAnswer>;

/** The card open on a board: one mark's detail, or a list of overlapping marks to choose from. */
export type CardTarget = { id: string; key: string } | { id: string; keys: string[] };

const GAP = 14;
const EDGE = 8;
const TICK_MS = 5000;
const SLOP = 5;

/** Keeps `el` beside the canvas point `p`, flipping left when the right has no room; hidden until there is a point. */
function place(el: HTMLElement, p: { x: number; y: number } | null) {
  const host = el.parentElement;
  if (!p || !host) {
    el.style.visibility = "hidden";
    return;
  }
  const W = host.clientWidth;
  const H = host.clientHeight;
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  let x = p.x + GAP;
  if (x + w > W - EDGE) x = Math.max(EDGE, p.x - GAP - w);
  const y = Math.max(EDGE, Math.min(p.y - 18, H - h - EDGE));
  el.style.left = `${Math.round(x)}px`;
  el.style.top = `${Math.round(y)}px`;
  el.style.visibility = "visible";
}

/** Closes on Escape and on a click outside `el` that did not open another card (`opened` changes when one opens). */
function useDismiss(ref: React.RefObject<HTMLElement | null>, opened: number, onClose: () => void) {
  const latest = useRef({ opened, onClose });
  latest.current = { opened, onClose };
  useEffect(() => {
    let down: { x: number; y: number; opened: number } | null = null;
    let timer = 0;
    const onDown = (e: PointerEvent) => {
      down = ref.current?.contains(e.target as Node) ? null : { x: e.clientX, y: e.clientY, opened: latest.current.opened };
    };
    const onUp = (e: PointerEvent) => {
      const d = down;
      down = null;
      if (!d || Math.hypot(e.clientX - d.x, e.clientY - d.y) > SLOP) return;
      timer = window.setTimeout(() => {
        if (latest.current.opened === d.opened) latest.current.onClose();
      }, 30);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") latest.current.onClose();
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("keydown", onKey);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [ref]);
}

/** Moves the card with the board and re-reads its content after each frame and every few seconds. */
function useFollow(view: BoardView, ref: React.RefObject<HTMLElement | null>, anchor: () => { x: number; y: number } | null, refresh: () => void) {
  const last = useRef<{ x: number; y: number } | null>(null);
  const fns = useRef({ anchor, refresh });
  fns.current = { anchor, refresh };
  useLayoutEffect(() => {
    const frame = () => {
      const p = fns.current.anchor();
      if (p) last.current = p;
      if (ref.current) place(ref.current, last.current);
      fns.current.refresh();
    };
    frame();
    const off = view.onFrame(frame);
    const tick = window.setInterval(() => fns.current.refresh(), TICK_MS);
    return () => {
      off();
      clearInterval(tick);
    };
  }, [view, ref]);
}

export function Value({ row }: Readonly<{ row: DetailRow }>) {
  if (!row.color) return <dd title={row.title}>{row.value}</dd>;
  return (
    <dd title={row.title}>
      <span className="mc-pill" style={{ "--pill": row.color } as React.CSSProperties}>{row.value}</span>
    </dd>
  );
}

interface DetailProps {
  view: BoardView;
  id: string;
  mark: string;
  opened: number;
  onClose: () => void;
  onAction: (a: NodeAction, x: number, y: number) => void;
  lookup?: { run: RunLookup; title: (queryId: string) => string };
}

const NO_FIELDS: readonly DetailField[] = [];

type Looked = { kind: "loading" } | { kind: "rows"; rows: DetailRow[] } | { kind: "empty" } | { kind: "error"; message: string };

function lookupError(e: unknown): string {
  if (e instanceof Error && !("kind" in e)) return e.message;
  return failureMessage(toFailure(e));
}

/** Runs the card's lookup when the unit changes and cancels it when the card closes. */
function useLookup(id: string, mark: string, spec: DetailCard["lookup"], fields: readonly DetailField[], run: RunLookup | undefined): Looked | null {
  const [state, setState] = useState<Looked | null>(null);
  const fieldsRef = useRef(fields);
  fieldsRef.current = fields;
  const query = spec?.query;
  const parameter = spec?.parameter;
  useEffect(() => {
    if (!query || !parameter || !run) {
      setState(null);
      return;
    }
    const ac = new AbortController();
    setState({ kind: "loading" });
    run(id, { query, parameter }, mark, ac.signal).then(
      (a) => {
        if (ac.signal.aborted) return;
        if (!a.row) setState({ kind: "empty" });
        else {
          const rows = fieldRows(a.row, cellCols({ columns: a.columns, rows: [a.row] }), fieldsRef.current, Date.now());
          setState(rows.length ? { kind: "rows", rows } : { kind: "empty" });
        }
      },
      (e: unknown) => !ac.signal.aborted && setState({ kind: "error", message: lookupError(e) }),
    );
    return () => ac.abort();
  }, [id, mark, query, parameter, run]);
  return state;
}

function LookupRows({ title, state }: Readonly<{ title: string; state: Looked }>) {
  return (
    <section aria-label={title} aria-busy={state.kind === "loading"}>
      <p className="mc-sep">{title}</p>
      {state.kind === "loading" && <p className="mc-wait">Consultando…</p>}
      {state.kind === "empty" && <p className="mc-wait">Sin datos para esta unidad.</p>}
      {state.kind === "error" && <p className="mc-wait bad" role="alert">{state.message}</p>}
      {state.kind === "rows" && (
        <dl className="mc-rows">
          {state.rows.map((r) => (
            <div key={r.label} className="mc-row">
              <dt>{r.label}</dt>
              <Value row={r} />
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}

/** A mark's facts beside it on the board, updated live while open. */
export function MarkDetail({ view, id, mark, opened, onClose, onAction, lookup }: Readonly<DetailProps>) {
  const ref = useRef<HTMLDialogElement>(null);
  const [card, setCard] = useState<DetailCard | null>(() => view.markDetail(id, mark));
  const [left, setLeft] = useState(false);
  const sig = useRef("");
  const refresh = useCallback(() => {
    const next = view.markDetail(id, mark);
    if (!next) {
      setLeft(true);
      return;
    }
    const s = JSON.stringify(next);
    if (s === sig.current) return;
    sig.current = s;
    setCard(next);
    setLeft(next.gone);
  }, [view, id, mark]);
  useFollow(view, ref, () => view.anchorOf(id, mark), refresh);
  useDismiss(ref, opened, onClose);
  const looked = useLookup(id, mark, card?.lookup ?? null, card?.fields ?? NO_FIELDS, lookup?.run);

  if (!card) return null;
  return (
    <dialog ref={ref} open className="mark-card" aria-label={`Ficha de ${card.title}`}>
      <div className="mc-head">
        <h3 className="mc-title">{card.title}</h3>
        {card.state && <span className="mc-state" style={{ "--pill": card.state.color } as React.CSSProperties}>{card.state.label}</span>}
        <button type="button" className="mc-close" aria-label="Cerrar" onClick={onClose}>×</button>
      </div>
      {left && <p className="mc-note">Esta unidad ya no está en los datos. Se muestran sus últimos valores.</p>}
      {card.rows.length > 0 && (
        <dl className="mc-rows">
          {card.rows.map((r) => (
            <div key={r.label} className="mc-row">
              <dt>{r.label}</dt>
              <Value row={r} />
            </div>
          ))}
        </dl>
      )}
      {looked && card.lookup && <LookupRows title={lookup?.title(card.lookup.query) ?? "Detalle"} state={looked} />}
      {card.actions.length > 0 && (
        <div className="mc-actions">
          {card.actions.map((a) => (
            <button key={a.label} type="button" disabled={!a.action} title={a.hint} onClick={(e) => a.action && onAction(a.action, e.clientX, e.clientY)}>{a.label}</button>
          ))}
        </div>
      )}
    </dialog>
  );
}

interface PickProps {
  view: BoardView;
  id: string;
  marks: string[];
  opened: number;
  onPick: (key: string) => void;
  onClose: () => void;
}

/** Overlapping marks as a list, to open one's card. */
export function MarkPick({ view, id, marks, opened, onPick, onClose }: Readonly<PickProps>) {
  const ref = useRef<HTMLDialogElement>(null);
  useFollow(view, ref, () => view.anchorOf(id, marks[0]), () => {});
  useDismiss(ref, opened, onClose);
  const cards = marks.map((k) => view.markDetail(id, k)).filter((c): c is DetailCard => !!c);
  return (
    <dialog ref={ref} open className="mark-card pick" aria-label={`${cards.length} unidades en este punto`}>
      <div className="mc-head">
        <h3 className="mc-title">{cards.length} unidades aquí</h3>
        <button type="button" className="mc-close" aria-label="Cerrar" onClick={onClose}>×</button>
      </div>
      <ul className="mc-list">
        {cards.map((c) => (
          <li key={c.key}>
            <button type="button" onClick={() => onPick(c.key)}>
              <span className="mc-dot" style={{ "--pill": c.state?.color ?? "var(--faint)" } as React.CSSProperties} aria-hidden="true" />
              <span className="mc-list-key">{c.title}</span>
              {c.state && <span className="mc-list-state">{c.state.label}</span>}
            </button>
          </li>
        ))}
      </ul>
    </dialog>
  );
}

interface CardsProps {
  view: BoardView;
  card: CardTarget | null;
  opened: number;
  onCard: (c: CardTarget | null) => void;
  onAction: (id: string, a: NodeAction, x: number, y: number) => void;
  lookup?: NonNullable<DetailProps["lookup"]>;
}

/** The open card of the board, if any. */
export function MarkCards({ view, card, opened, onCard, onAction, lookup }: Readonly<CardsProps>) {
  const close = useCallback(() => {
    if (card) view.selectMark(card.id, null);
    onCard(null);
  }, [view, card, onCard]);
  if (!card) return null;
  if ("keys" in card) {
    return (
      <MarkPick key={`${card.id}:${card.keys.join(",")}`} view={view} id={card.id} marks={card.keys} opened={opened} onClose={close}
        onPick={(key) => {
          view.selectMark(card.id, key);
          onCard({ id: card.id, key });
        }} />
    );
  }
  return <MarkDetail key={`${card.id}:${card.key}`} view={view} id={card.id} mark={card.key} opened={opened} onClose={close} onAction={(a, x, y) => onAction(card.id, a, x, y)} lookup={lookup} />;
}

/** Card state of a layer: the open card, and a counter that changes whenever one opens. */
export function useMarkCards(view: BoardView) {
  const [card, setCard] = useState<CardTarget | null>(null);
  const [opened, setOpened] = useState(0);
  const current = useRef(card);
  current.current = card;
  const open = useCallback((next: CardTarget | null) => {
    const prev = current.current;
    if (prev && (!next || prev.id !== next.id)) view.selectMark(prev.id, null);
    if (next) setOpened((n) => n + 1);
    setCard(next);
  }, [view]);
  /** Opens the card a view's click asked for; false for actions that are not about cards. */
  const take = useCallback((id: string, a: NodeAction): boolean => {
    if (a.kind === "detail") open(a.key === null ? null : { id, key: a.key });
    else if (a.kind === "pick") open({ id, keys: a.keys });
    else return false;
    return true;
  }, [open]);
  return { card, opened, open, take };
}
