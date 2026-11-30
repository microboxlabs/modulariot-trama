import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { autoUpdate, flip, FloatingPortal, hide, offset, shift, size, useFloating } from "@floating-ui/react";
import type { BoardDoc, BoardNode } from "../../board/document";
import { STATE_LABEL, STATES, type State } from "../../board/kinds/color";
import { conditionName, conditionText, isActive, narrows, newCondition, quickHint, textColumns, valueCounts, type ColumnLabels, type Condition, type FilterSpec } from "../../board/filter";
import { FILTER_HEAD_H, filterMeta } from "../../board/filternode";
import type { StateSource } from "../../board/feed";
import { sourceOf } from "../../board/query";
import { shownStatus } from "../../live/client";
import { READABLE_K } from "../../board/querynode";
import type { BoardStore } from "../../board/store";
import type { BoardView } from "../../board/view";
import type { Reading } from "../../live/data";

const TYPING_MS = 450;

const OPS: { op: "contains" | "equals"; label: string }[] = [
  { op: "contains", label: "contiene" },
  { op: "equals", label: "es igual a" },
];

const Plus = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" aria-hidden="true">
    <path d="M8 3v10M3 8h10" />
  </svg>
);

const SearchIcon = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
    <circle cx="7" cy="7" r="4.2" />
    <path d="M10.2 10.2L13.5 13.5" />
  </svg>
);

/**
 * Writes a filter's conditions: to the board when it takes edits (typing waits a moment so one word is one
 * undo step), otherwise to this session only.
 */
function useWriter(view: BoardView, store: BoardStore, id: string, editable: boolean) {
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const commit = (spec: FilterSpec) => {
    clearTimeout(timer.current);
    store.edit((d) => {
      const n = d.nodes[id];
      if (n?.kind === "filter") n.spec = structuredClone(spec) as unknown as Record<string, unknown>;
    });
    view.feeds.reset(id);
  };
  return (spec: FilterSpec, typing = false) => {
    if (!editable) return view.feeds.setSession(id, spec);
    if (!typing) return commit(spec);
    view.feeds.setSession(id, spec);
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => commit(spec), TYPING_MS);
  };
}

/** The open popover: a chip's editor (`index`) or the column list of "+" (`index` null), anchored to `anchor`. */
type Pop = { anchor: HTMLElement; index: number | null };

interface Props {
  n: BoardNode;
  doc: BoardDoc;
  view: BoardView;
  store: BoardStore;
  overlay: HTMLElement;
  editable: boolean;
}

/** A filter node's quick text, chips and condition editor, over its card on the board. */
export function FilterOverlay({ n, doc, view, store, editable }: Readonly<Props>) {
  const spec = view.feeds.specOf(n);
  const input = view.feedInput(n.id);
  const write = useWriter(view, store, n.id, editable);
  const row = useRef<HTMLDivElement>(null);
  const [pop, setPop] = useState<Pop | null>(null);
  const [pending, setPending] = useState<number | null>(null);
  const overridden = !editable && view.feeds.overridden(n);
  const names = view.feeds.stateNames(doc, n.id) ?? STATE_LABEL;
  const labels = view.feeds.columnLabels(doc, n.id);
  const texts = useMemo(() => (input ? textColumns(input) : []), [input]);
  const hint = quickHint(texts, labels);
  const searched = texts.map((c) => labels.labels.get(c)?.toLocaleLowerCase("es") ?? c).join(", ");

  useLayoutEffect(() => {
    if (pending === null) return;
    const chip = row.current?.querySelector<HTMLElement>(`[data-chip="${pending}"]`);
    if (chip) setPop({ anchor: chip, index: pending });
    setPending(null);
  }, [pending]);

  const toggle = (el: HTMLElement, index: number | null) => setPop((p) => (p?.anchor === el ? null : { anchor: el, index }));
  const setCondition = (i: number, c: Condition, typing = false) => write({ ...spec, conditions: spec.conditions.map((x, j) => (j === i ? c : x)) }, typing);
  const remove = (i: number) => {
    write({ ...spec, conditions: spec.conditions.filter((_, j) => j !== i) });
    setPop(null);
  };
  const clear = () => write({ text: "", conditions: spec.conditions.map(cleared) });

  return (
    <div className="fnode" data-node={n.id} data-min-k={READABLE_K}>
      <div ref={row} className="fn-row" style={{ top: FILTER_HEAD_H }} data-scroll="">
        <label className="fn-quick" title={searched ? `Busca en ${searched}` : "Busca en las columnas de texto"}>
          <SearchIcon />
          <input value={spec.text} placeholder={hint} aria-label="Filtrar las filas por texto" spellCheck={false} onChange={(e) => write({ ...spec, text: e.target.value }, true)} onKeyDown={(e) => e.key === "Escape" && (e.currentTarget.blur(), write({ ...spec, text: "" }))} />
        </label>
        {spec.conditions.map((c, i) => (
          <Chip key={`${i}:${conditionText(c, names)}`} index={i} c={c} names={names} arrive={view.legendArrived(n.id, c)} onOpen={(el) => toggle(el, i)} onChange={(next) => setCondition(i, next, true)} onRemove={() => remove(i)} />
        ))}
        <button type="button" className="fn-add" aria-label="Agregar condición" title="Agregar condición" aria-haspopup="dialog" onClick={(e) => toggle(e.currentTarget, null)}>
          <Plus />
        </button>
        {narrows(spec) && <button type="button" className="fn-link" onClick={clear}>Limpiar</button>}
      </div>
      {overridden && <button type="button" className="fn-link fn-reset" onClick={() => view.feeds.reset(n.id)} title="Vuelve a las condiciones de la pizarra">Restablecer</button>}
      {pop && (
        <ConditionPop
          key={pop.index ?? "add"}
          doc={doc} view={view} n={n} spec={spec} input={input} pop={pop} labels={labels}
          onClose={() => setPop(null)}
          onAdd={(c) => {
            write({ ...spec, conditions: [...spec.conditions, c] });
            setPop(null);
            setPending(spec.conditions.length);
          }}
          onChange={(i, c, typing) => setCondition(i, c, typing)}
          onRemove={remove}
        />
      )}
    </div>
  );
}

function cleared(c: Condition): Condition {
  switch (c.op) {
    case "contains":
    case "equals":
      return { ...c, value: "" };
    case "in":
      return { ...c, values: [] };
    case "range":
      return { ...c, min: null, max: null };
    case "is":
      return { ...c, value: null };
    case "state":
      return { ...c, states: [] };
  }
}

const MapMark = () => (
  <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 0 0-9 0C3.5 9.8 8 14 8 14z" />
    <circle cx="8" cy="6.5" r="1.4" />
  </svg>
);

function Chip({ index, c, names, arrive, onOpen, onChange, onRemove }: Readonly<{ index: number; c: Condition; names: Record<State, string>; arrive: boolean; onOpen: (el: HTMLElement) => void; onChange: (c: Condition) => void; onRemove: () => void }>) {
  const text = c.op === "contains" || c.op === "equals";
  const fromMap = c.op === "in" && !!c.from;
  const sep = c.op === "equals" ? " =" : ":";
  return (
    <span className={`fn-chip${isActive(c) ? " on" : ""}${arrive ? " arrive" : ""}`} data-chip={index}>
      {fromMap && <span className="fn-chip-from" title="Elegido en la leyenda del mapa"><MapMark /></span>}
      <button type="button" className="fn-chip-label" aria-haspopup="dialog" onClick={(e) => onOpen(e.currentTarget.parentElement!)} title={fromMap ? "Elegido en la leyenda del mapa · cambiar la condición" : "Cambiar la condición"}>
        {text ? `${conditionName(c)}${sep}` : conditionText(c, names)}
      </button>
      {text && (
        <input
          className="fn-chip-input" value={c.value} placeholder="…" size={Math.max(3, Math.min(14, c.value.length + 1))} spellCheck={false}
          aria-label={`Valor de ${conditionName(c)}`} onChange={(e) => onChange({ ...c, value: e.target.value })}
          onKeyDown={(e) => e.key === "Escape" && (e.currentTarget.blur(), onChange({ ...c, value: "" }))}
        />
      )}
      <button type="button" className="fn-chip-x" aria-label={`Quitar ${conditionName(c)}`} title="Quitar" onClick={onRemove}>×</button>
    </span>
  );
}

interface PopProps {
  doc: BoardDoc;
  view: BoardView;
  n: BoardNode;
  spec: FilterSpec;
  input: Reading | undefined;
  pop: Pop;
  labels: ColumnLabels;
  onClose: () => void;
  onAdd: (c: Condition) => void;
  onChange: (i: number, c: Condition, typing?: boolean) => void;
  onRemove: (i: number) => void;
}

const POP_MIDDLEWARE = [
  offset(6),
  flip({ padding: 8 }),
  shift({ padding: 8 }),
  size({
    padding: 8,
    apply: ({ availableHeight, elements }) => {
      elements.floating.style.maxHeight = `${Math.max(160, Math.min(380, availableHeight))}px`;
    },
  }),
  hide(),
];

/**
 * Picks a column for a new condition, or edits one condition by the kind of its values. It is drawn at screen
 * size outside the board and follows its chip while the board pans and zooms.
 */
function ConditionPop({ doc, view, n, spec, input, pop, labels, onClose, onAdd, onChange, onRemove }: Readonly<PopProps>) {
  const [shown, setShown] = useState(true);
  const { refs, floatingStyles, isPositioned, middlewareData } = useFloating({
    open: true,
    elements: { reference: pop.anchor },
    placement: "bottom-start",
    strategy: "fixed",
    middleware: POP_MIDDLEWARE,
    whileElementsMounted: (reference, floating, update) =>
      autoUpdate(reference, floating, () => {
        setShown(getComputedStyle(pop.anchor).visibility !== "hidden");
        update();
      }, { animationFrame: true }),
  });
  const box = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !pop.anchor.contains(t)) onClose();
    };
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, [onClose, pop.anchor]);
  const focused = useRef(false);
  useEffect(() => {
    if (!isPositioned || focused.current) return;
    focused.current = true;
    const first = box.current?.querySelector<HTMLElement>("[data-autofocus]") ?? box.current?.querySelector<HTMLElement>("input, select, button");
    first?.focus({ preventScroll: true });
    if (first instanceof HTMLInputElement && first.type !== "checkbox") first.select();
  }, [isPositioned]);
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  };
  const c = pop.index === null ? null : spec.conditions[pop.index];
  const hidden = !isPositioned || !shown || middlewareData.hide?.referenceHidden;
  return (
    <FloatingPortal>
      <dialog
        open
        ref={(el) => {
          box.current = el;
          refs.setFloating(el);
        }}
        className="fn-pop" aria-label={c ? `Condición ${conditionName(c)}` : "Agregar condición"}
        style={{ ...floatingStyles, visibility: hidden ? "hidden" : "visible" }}
        onKeyDown={onKey}
      >
        {c && pop.index !== null ? (
          <Editor doc={doc} view={view} n={n} c={c} input={input} onChange={(next, typing) => onChange(pop.index!, next, typing)} onDone={onClose} onRemove={() => onRemove(pop.index!)} />
        ) : (
          <Columns doc={doc} view={view} n={n} input={input} labels={labels} used={spec.conditions} onPick={onAdd} />
        )}
      </dialog>
    </FloatingPortal>
  );
}

function Columns({ doc, view, n, input, labels, used, onPick }: Readonly<{ doc: BoardDoc; view: BoardView; n: BoardNode; input: Reading | undefined; labels: ColumnLabels; used: Condition[]; onPick: (c: Condition) => void }>) {
  const states = !!view.feeds.stateOf(doc, n.id);
  if (!input) return <p className="fn-empty">Las columnas aparecen cuando llega la primera lectura.</p>;
  const taken = new Set(used.map((c) => (c.op === "state" ? "\u0000state" : c.column)));
  const pick = (col: string) => {
    const label = labels.labels.get(col);
    onPick(label ? { ...newCondition(input, col), label } : newCondition(input, col));
  };
  return (
    <>
      <p className="fn-pop-title">Filtrar por</p>
      <ul className="fn-cols">
        {states && !taken.has("\u0000state") && (
          <li><button type="button" onClick={() => onPick({ op: "state", states: [] })}>Estado</button></li>
        )}
        {input.columns.filter((col) => !taken.has(col)).map((col) => {
          const label = labels.labels.get(col);
          return (
            <li key={col}>
              <button type="button" onClick={() => pick(col)}>
                <span>{label ?? col}</span>
                {label && <span className="fn-col-name">{col}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </>
  );
}

const num = (v: string): number | null => {
  const t = v.trim().replace(",", ".");
  return t === "" || Number.isNaN(Number(t)) ? null : Number(t);
};

interface EditorProps {
  doc: BoardDoc;
  view: BoardView;
  n: BoardNode;
  c: Condition;
  input: Reading | undefined;
  onChange: (c: Condition, typing?: boolean) => void;
  onDone: () => void;
  onRemove: () => void;
}

function Editor({ doc, view, n, c, input, onChange, onDone, onRemove }: Readonly<EditorProps>) {
  const [range, setRange] = useState(() => (c.op === "range" ? { min: c.min === null ? "" : String(c.min), max: c.max === null ? "" : String(c.max) } : null));
  const apply = (e: ReactKeyboardEvent) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    e.preventDefault();
    if (c.op === "range" && range) onChange({ ...c, min: num(range.min), max: num(range.max) });
    else onChange(c);
    onDone();
  };
  const setBound = (which: "min" | "max", text: string) => {
    if (c.op !== "range" || !range) return;
    const next = { ...range, [which]: text };
    setRange(next);
    onChange({ ...c, min: num(next.min), max: num(next.max) }, true);
  };
  return (
    <>
      <p className="fn-pop-title">{conditionName(c)}</p>
      {(c.op === "contains" || c.op === "equals") && (
        <div className="fn-text">
          <select value={c.op} aria-label="Cómo comparar" onChange={(e) => onChange({ ...c, op: e.target.value as "contains" | "equals" })}>
            {OPS.map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}
          </select>
          <input data-autofocus="" value={c.value} placeholder="Texto" aria-label={`Valor de ${conditionName(c)}`} spellCheck={false} onKeyDown={apply} onChange={(e) => onChange({ ...c, value: e.target.value }, true)} />
        </div>
      )}
      {c.op === "in" && <Values c={c} input={input} onChange={onChange} />}
      {c.op === "range" && range && (
        <div className="fn-range">
          <label>Desde<input data-autofocus="" inputMode="decimal" value={range.min} placeholder="Mín." onKeyDown={apply} onChange={(e) => setBound("min", e.target.value)} /></label>
          <label>Hasta<input inputMode="decimal" value={range.max} placeholder="Máx." onKeyDown={apply} onChange={(e) => setBound("max", e.target.value)} /></label>
        </div>
      )}
      {c.op === "is" && (
        <div className="fn-seg" role="radiogroup" aria-label={conditionName(c)}>
          {([[true, "Sí"], [false, "No"], [null, "Todas"]] as const).map(([v, label]) => (
            <button key={label} type="button" role="radio" aria-checked={c.value === v} data-autofocus={c.value === v ? "" : undefined} className={c.value === v ? "on" : ""} onClick={() => onChange({ ...c, value: v })}>{label}</button>
          ))}
        </div>
      )}
      {c.op === "state" && <States doc={doc} view={view} n={n} c={c} input={input} onChange={onChange} />}
      <div className="fn-pop-foot">
        <button type="button" className="fn-remove" onClick={onRemove}>Quitar condición</button>
      </div>
    </>
  );
}

function Values({ c, input, onChange }: Readonly<{ c: Extract<Condition, { op: "in" }>; input: Reading | undefined; onChange: (c: Condition) => void }>) {
  const counts = useMemo(() => (input ? valueCounts(input, c.column) : []), [input, c.column]);
  const extra = c.values.filter((v) => !counts.some((x) => x.value === v)).map((value) => ({ value, n: 0 }));
  const toggle = (v: string) => onChange({ ...c, values: c.values.includes(v) ? c.values.filter((x) => x !== v) : [...c.values, v] });
  if (!counts.length && !extra.length) return <p className="fn-empty">Sin valores en las filas recibidas.</p>;
  return (
    <ul className="fn-values">
      {[...counts, ...extra].map(({ value, n }) => (
        <li key={value}>
          <label><input type="checkbox" checked={c.values.includes(value)} onChange={() => toggle(value)} /><span>{c.names?.[value] ?? (value === "" ? "vacío" : value)}</span><span className="fn-n">{n.toLocaleString("es")}</span></label>
        </li>
      ))}
    </ul>
  );
}

function States({ doc, view, n, c, input, onChange }: Readonly<{ doc: BoardDoc; view: BoardView; n: BoardNode; c: Extract<Condition, { op: "state" }>; input: Reading | undefined; onChange: (c: Condition) => void }>) {
  const stateOf = view.feeds.stateOf(doc, n.id);
  const names = view.feeds.stateNames(doc, n.id) ?? STATE_LABEL;
  const counts = useMemo(() => {
    const m = new Map<State, number>();
    if (input && stateOf) for (const row of input.rows) {
      const s = stateOf(row);
      if (s) m.set(s, (m.get(s) ?? 0) + 1);
    }
    return m;
  }, [input, stateOf]);
  const toggle = (s: State) => onChange({ ...c, states: c.states.includes(s) ? c.states.filter((x) => x !== s) : [...c.states, s] });
  return (
    <ul className="fn-values">
      {[...STATES].reverse().map((s) => (
        <li key={s}>
          <label><input type="checkbox" checked={c.states.includes(s)} onChange={() => toggle(s)} /><span>{names[s]}</span><span className="fn-n">{(counts.get(s) ?? 0).toLocaleString("es")}</span></label>
        </li>
      ))}
    </ul>
  );
}

/** A filter node in words, for assistive tech. */
export function filterLine(view: BoardView, live: StateSource, doc: BoardDoc, n: BoardNode): string {
  const s = view.feeds.specOf(n);
  const names = view.feeds.stateNames(doc, n.id) ?? undefined;
  const chips = s.conditions.filter(isActive).map((c) => conditionText(c, names));
  if (s.text.trim()) chips.unshift(`texto «${s.text.trim()}»`);
  const source = sourceOf(doc, n.id);
  const root = live.state(source?.queryId);
  const meta = filterMeta({ input: view.feedInput(n.id), output: view.feedState(n.id)?.reading, root: root?.reading, status: shownStatus(root), unbound: !source });
  const list = chips.length ? ` (${chips.join("; ")})` : " sin condiciones";
  return `Filtro${list}: ${meta}.`;
}
