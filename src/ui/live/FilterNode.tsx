import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BoardDoc, BoardNode } from "../../board/document";
import { STATE_LABEL, STATES, type State } from "../../board/kinds/color";
import { conditionName, conditionText, isActive, narrows, newCondition, valueCounts, type Condition, type FilterSpec } from "../../board/filter";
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

type Pop = { at: { x: number; y: number }; index: number | null };

interface Props {
  n: BoardNode;
  doc: BoardDoc;
  view: BoardView;
  store: BoardStore;
  overlay: HTMLElement;
  editable: boolean;
}

/** A filter node's chips, quick text and condition editor, over its card on the board. */
export function FilterOverlay({ n, doc, view, store, overlay, editable }: Readonly<Props>) {
  const spec = view.feeds.specOf(n);
  const input = view.feedInput(n.id);
  const write = useWriter(view, store, n.id, editable);
  const [pop, setPop] = useState<Pop | null>(null);
  const overridden = !editable && view.feeds.overridden(n);
  const names = view.feeds.stateNames(doc, n.id) ?? STATE_LABEL;

  const openAt = (el: HTMLElement, index: number | null) => {
    const r = el.getBoundingClientRect();
    const host = overlay.getBoundingClientRect();
    setPop({ at: { x: r.left - host.left, y: r.bottom - host.top + 6 }, index });
  };
  const setCondition = (i: number, c: Condition, typing = false) => write({ ...spec, conditions: spec.conditions.map((x, j) => (j === i ? c : x)) }, typing);
  const remove = (i: number) => {
    write({ ...spec, conditions: spec.conditions.filter((_, j) => j !== i) });
    setPop(null);
  };
  const clear = () => write({ text: "", conditions: spec.conditions.map(cleared) });

  return (
    <div className="fnode" data-node={n.id} data-min-k={READABLE_K}>
      <div className="fn-row" style={{ top: FILTER_HEAD_H }} data-scroll="">
        <label className="fn-quick" title="Busca en las columnas de texto">
          <SearchIcon />
          <input value={spec.text} placeholder="Buscar…" aria-label="Buscar en las filas" spellCheck={false} onChange={(e) => write({ ...spec, text: e.target.value }, true)} onKeyDown={(e) => e.key === "Escape" && (e.currentTarget.blur(), write({ ...spec, text: "" }))} />
        </label>
        {spec.conditions.map((c, i) => (
          <Chip key={i} c={c} names={names} onOpen={(el) => openAt(el, i)} onChange={(next) => setCondition(i, next, true)} onRemove={() => remove(i)} />
        ))}
        <button type="button" className="fn-add" aria-label="Agregar condición" title="Agregar condición" onClick={(e) => openAt(e.currentTarget, null)}>
          <Plus />
        </button>
        {narrows(spec) && <button type="button" className="fn-link" onClick={clear}>Limpiar</button>}
      </div>
      {overridden && <button type="button" className="fn-link fn-reset" onClick={() => view.feeds.reset(n.id)} title="Vuelve a las condiciones de la pizarra">Restablecer</button>}
      {pop && createPortal(
        <ConditionPop
          doc={doc} view={view} n={n} spec={spec} input={input} pop={pop}
          onClose={() => setPop(null)}
          onAdd={(c) => {
            write({ ...spec, conditions: [...spec.conditions, c] });
            setPop({ ...pop, index: spec.conditions.length });
          }}
          onChange={(i, c, typing) => setCondition(i, c, typing)}
          onRemove={remove}
        />,
        overlay,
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

function Chip({ c, names, onOpen, onChange, onRemove }: Readonly<{ c: Condition; names: Record<State, string>; onOpen: (el: HTMLElement) => void; onChange: (c: Condition) => void; onRemove: () => void }>) {
  const text = c.op === "contains" || c.op === "equals";
  return (
    <span className={isActive(c) ? "fn-chip on" : "fn-chip"}>
      <button type="button" className="fn-chip-label" onClick={(e) => onOpen(e.currentTarget)} title="Cambiar la condición">
        {text ? `${conditionName(c)}${c.op === "equals" ? " =" : ":"}` : conditionText(c, names)}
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
  onClose: () => void;
  onAdd: (c: Condition) => void;
  onChange: (i: number, c: Condition, typing?: boolean) => void;
  onRemove: (i: number) => void;
}

/** Picks a column for a new condition, or edits one condition by the kind of its values. */
function ConditionPop({ doc, view, n, spec, input, pop, onClose, onAdd, onChange, onRemove }: Readonly<PopProps>) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState(pop.at);
  useLayoutEffect(() => {
    const el = ref.current;
    const host = el?.parentElement;
    if (!el || !host) return;
    const x = Math.max(8, Math.min(pop.at.x, host.clientWidth - el.offsetWidth - 8));
    const y = pop.at.y + el.offsetHeight > host.clientHeight - 8 ? Math.max(8, pop.at.y - el.offsetHeight - 40) : pop.at.y;
    setPos({ x, y });
  }, [pop.at, pop.index]);
  useEffect(() => {
    const down = (e: PointerEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const key = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key);
    };
  }, [onClose]);
  const c = pop.index === null ? null : spec.conditions[pop.index];
  return (
    <div ref={ref} className="fn-pop" role="dialog" aria-label={c ? `Condición ${conditionName(c)}` : "Agregar condición"} style={{ left: pos.x, top: pos.y }} data-scroll="">
      {c && pop.index !== null ? (
        <Editor doc={doc} view={view} n={n} c={c} input={input} onChange={(next, typing) => onChange(pop.index!, next, typing)} onRemove={() => onRemove(pop.index!)} />
      ) : (
        <Columns doc={doc} view={view} n={n} input={input} used={spec.conditions} onPick={onAdd} />
      )}
    </div>
  );
}

function Columns({ doc, view, n, input, used, onPick }: Readonly<{ doc: BoardDoc; view: BoardView; n: BoardNode; input: Reading | undefined; used: Condition[]; onPick: (c: Condition) => void }>) {
  const states = !!view.feeds.stateOf(doc, n.id);
  if (!input) return <p className="fn-empty">Las columnas aparecen cuando llega la primera lectura.</p>;
  const taken = new Set(used.map((c) => (c.op === "state" ? "\u0000state" : c.column)));
  return (
    <>
      <p className="fn-pop-title">Filtrar por</p>
      <ul className="fn-cols">
        {states && !taken.has("\u0000state") && (
          <li><button type="button" onClick={() => onPick({ op: "state", states: [] })}>Estado</button></li>
        )}
        {input.columns.filter((col) => !taken.has(col)).map((col) => (
          <li key={col}><button type="button" onClick={() => onPick(newCondition(input, col))}>{col}</button></li>
        ))}
      </ul>
    </>
  );
}

const num = (v: string): number | null => {
  const t = v.trim().replace(",", ".");
  return t === "" || Number.isNaN(Number(t)) ? null : Number(t);
};

function Editor({ doc, view, n, c, input, onChange, onRemove }: Readonly<{ doc: BoardDoc; view: BoardView; n: BoardNode; c: Condition; input: Reading | undefined; onChange: (c: Condition, typing?: boolean) => void; onRemove: () => void }>) {
  return (
    <>
      <p className="fn-pop-title">{conditionName(c)}</p>
      {(c.op === "contains" || c.op === "equals") && (
        <div className="fn-text">
          <select value={c.op} aria-label="Cómo comparar" onChange={(e) => onChange({ ...c, op: e.target.value as "contains" | "equals" })}>
            {OPS.map((o) => <option key={o.op} value={o.op}>{o.label}</option>)}
          </select>
          <input autoFocus value={c.value} placeholder="Texto" aria-label="Texto" spellCheck={false} onChange={(e) => onChange({ ...c, value: e.target.value }, true)} />
        </div>
      )}
      {c.op === "in" && <Values c={c} input={input} onChange={onChange} />}
      {c.op === "range" && (
        <div className="fn-range">
          <label>Desde<input inputMode="decimal" defaultValue={c.min ?? ""} aria-label="Desde" onChange={(e) => onChange({ ...c, min: num(e.target.value) }, true)} /></label>
          <label>Hasta<input inputMode="decimal" defaultValue={c.max ?? ""} aria-label="Hasta" onChange={(e) => onChange({ ...c, max: num(e.target.value) }, true)} /></label>
        </div>
      )}
      {c.op === "is" && (
        <div className="fn-seg" role="radiogroup" aria-label={conditionName(c)}>
          {([[true, "Sí"], [false, "No"], [null, "Todas"]] as const).map(([v, label]) => (
            <button key={label} type="button" role="radio" aria-checked={c.value === v} className={c.value === v ? "on" : ""} onClick={() => onChange({ ...c, value: v })}>{label}</button>
          ))}
        </div>
      )}
      {c.op === "state" && <States doc={doc} view={view} n={n} c={c} input={input} onChange={onChange} />}
      <button type="button" className="fn-link fn-remove" onClick={onRemove}>Quitar condición</button>
    </>
  );
}

function Values({ c, input, onChange }: Readonly<{ c: Extract<Condition, { op: "in" }>; input: Reading | undefined; onChange: (c: Condition) => void }>) {
  const counts = useMemo(() => (input ? valueCounts(input, c.column) : []), [input, c.column]);
  const extra = c.values.filter((v) => !counts.some((x) => x.value === v)).map((value) => ({ value, n: 0 }));
  const toggle = (v: string) => onChange({ ...c, values: c.values.includes(v) ? c.values.filter((x) => x !== v) : [...c.values, v] });
  return (
    <ul className="fn-values">
      {[...counts, ...extra].map(({ value, n }) => (
        <li key={value}>
          <label><input type="checkbox" checked={c.values.includes(value)} onChange={() => toggle(value)} /><span>{value}</span><span className="fn-n">{n.toLocaleString("es")}</span></label>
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
  return `Filtro${chips.length ? ` (${chips.join("; ")})` : " sin condiciones"}: ${meta}.`;
}
