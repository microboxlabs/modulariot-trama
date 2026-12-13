import { autoUpdate, flip, FloatingPortal, offset, shift, useFloating } from "@floating-ui/react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ColumnType } from "../../board/prep";
import { num, pct } from "../../board/kinds/format";
import { cellText, isNumeric, isTime, type GridColumn, type Spread } from "./cells";
import { TYPE_LABEL } from "./copy";
import type { RowsModel } from "./rows";

export const ROW_H = 28;
/** Rows drawn above and below the visible ones. */
const OVERSCAN = 6;

const TYPE_PATH: Record<"text" | "number" | "date" | "boolean", string> = {
  text: "M2.5 3h7M6 3v6.5",
  number: "M4.5 1.8 3.6 10.2M8.4 1.8l-.9 8.4M2 4.3h8.4M1.6 7.7H10",
  date: "M3 2.5h6a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5H3A1.5 1.5 0 0 1 1.5 9V4A1.5 1.5 0 0 1 3 2.5ZM1.5 5h9M4 1.2v2.2M8 1.2v2.2",
  boolean: "M3.5 3.5h5a2.5 2.5 0 0 1 0 5h-5a2.5 2.5 0 0 1 0-5ZM8.5 6h0",
};

function pathOf(type: ColumnType): string {
  if (isNumeric(type)) return TYPE_PATH.number;
  if (isTime(type)) return TYPE_PATH.date;
  return type === "boolean" ? TYPE_PATH.boolean : TYPE_PATH.text;
}

export function TypeGlyph({ type }: Readonly<{ type: ColumnType }>) {
  const d = pathOf(type);
  return (
    <svg className="pp-type" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round" aria-label={TYPE_LABEL[type]} role="img">
      <path d={d} />
    </svg>
  );
}

const share = (count: number, rows: number) => (rows ? pct(count / rows) : "");

function HeadCell({ c, spread, rows, selected, onPick }: Readonly<{ c: GridColumn; spread: Spread | undefined; rows: number; selected: boolean; onPick: (el: HTMLElement) => void }>) {
  const complete = spread?.complete;
  const low = complete !== undefined && complete < 0.6;
  const bins = spread?.bins;
  const most = bins ? Math.max(1, ...bins) : 1;
  const bars = bins?.map((count, bin) => ({ bin, height: Math.max(1, (count / most) * 16) }));
  const tops = spread?.top.slice(0, 5).map((t) => `${t.value}: ${share(t.count, rows)}`).join("\n");
  return (
    <div role="columnheader" aria-selected={selected} // NOSONAR a th needs a table, and the rows of this grid are virtualized divs
      className={`pp-th${isNumeric(c.type) ? " num" : ""}${selected ? " selected" : ""}`} style={{ width: c.width }}>
      <button type="button" className="pp-th-button" onClick={(e) => onPick(e.currentTarget)} aria-haspopup="dialog" aria-expanded={selected} aria-label={`Perfil de ${c.name}`}>
        <span className="pp-h1">
          {isNumeric(c.type) && <TypeGlyph type={c.type} />}
          <span className="pp-name">{c.name}</span>
          {!isNumeric(c.type) && <TypeGlyph type={c.type} />}
          {c.added && <span className="pp-new">nueva</span>}
        </span>
        <span className="pp-h2">
          <span className={low ? "pp-cbar low" : "pp-cbar"}>
            <b style={{ width: `${Math.round((complete ?? 0) * 100)}%` }} />
          </span>
          <span className="pp-pct">{complete === undefined ? "" : pct(complete)}</span>
        </span>
        <span className="pp-h3">
          {bars?.length ? (
            bars.map((b) => <i key={b.bin} style={{ height: `${b.height}px` }} />)
          ) : (
            <span className="pp-dif" title={tops}>{spread ? `${num(spread.distinct)} dif.` : ""}</span>
          )}
        </span>
      </button>
    </div>
  );
}

function ProfilePopover({ anchor, c, spread, rows, onClose }: Readonly<{ anchor: HTMLElement; c: GridColumn; spread: Spread | undefined; rows: number; onClose: () => void }>) {
  const { refs, floatingStyles } = useFloating({ placement: "bottom-start", middleware: [offset(4), flip(), shift({ padding: 8 })], whileElementsMounted: (a, f, u) => autoUpdate(a, f, u, { animationFrame: true }) });
  useLayoutEffect(() => refs.setReference(anchor), [anchor, refs]);
  const box = useRef<HTMLDialogElement | null>(null);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onClose();
      anchor.focus();
    };
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !anchor.contains(t)) onClose();
    };
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", down, true);
    return () => {
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerdown", down, true);
    };
  }, [anchor, onClose]);
  const filled = spread ? Math.round(spread.complete * rows) : 0;
  const most = spread?.top[0]?.count ?? 1;
  const value = (v: unknown) => cellText(v, c) ?? "·";
  return (
    <FloatingPortal>
      <dialog
        open
        ref={(el) => {
          box.current = el;
          refs.setFloating(el);
        }}
        style={floatingStyles}
        className="pp-pop"
        aria-label={`Perfil de ${c.name}`}
      >
        <h5>
          <TypeGlyph type={c.type} />
          {c.name}
        </h5>
        <div className="pp-pop-row"><span>Tipo</span><b>{TYPE_LABEL[c.type]}</b></div>
        {spread && (
          <>
            <div className="pp-pop-row"><span>Con valor</span><b>{pct(spread.complete)} · {num(filled)} de {num(rows)}</b></div>
            <div className="pp-pop-row"><span>Valores distintos</span><b>{num(spread.distinct)}</b></div>
            {spread.min !== undefined && spread.min !== null && <div className="pp-pop-row"><span>Mínimo</span><b>{value(spread.min)}</b></div>}
            {spread.max !== undefined && spread.max !== null && <div className="pp-pop-row"><span>Máximo</span><b>{value(spread.max)}</b></div>}
            {spread.top.length > 0 && (
              <div className="pp-pop-top" aria-label="Valores más frecuentes">
                {spread.top.map((t) => (
                  <div className="pp-pop-tv" key={t.value}>
                    <span>{t.value ? value(t.value) : "·"}</span>
                    <i style={{ width: `${(t.count / most) * 100}%` }} />
                    <span>{num(t.count)}</span>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </dialog>
    </FloatingPortal>
  );
}

interface GridProps {
  model: RowsModel;
  columns: GridColumn[];
  spread: (c: GridColumn) => Spread | undefined;
  /** Rows the spread counts, for "8.574 de 8.931". */
  profileRows: number;
  /** Columns whose cells are marked, as the ones a failing check names. */
  flagged?: ReadonlySet<string>;
  label: string;
}

/** Rows with a frozen header and first column; only the rows in view are in the DOM. */
export function Grid({ model, columns, spread, profileRows, flagged, label }: Readonly<GridProps>) {
  useSyncExternalStore(model.subscribe, () => model.version);
  const scroller = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);
  const [height, setHeight] = useState(360);
  const [picked, setPicked] = useState<{ name: string; el: HTMLElement } | null>(null);

  useEffect(() => {
    const el = scroller.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => el.clientHeight && setHeight(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const total = model.total ?? 0;
  const start = Math.max(0, Math.floor(top / ROW_H) - OVERSCAN);
  const end = Math.min(total, Math.ceil((top + height) / ROW_H) + OVERSCAN);
  useEffect(() => model.show(start, Math.max(end, start + 1)), [model, start, end]);

  const width = columns.reduce((s, c) => s + c.width, 0);
  const pickedCol = picked ? columns.find((c) => c.name === picked.name) : undefined;
  const shown: number[] = [];
  for (let i = start; i < end; i++) shown.push(i);

  return (
    <div className="pp-scroll" data-scroll="" ref={scroller} onScroll={(e) => setTop(e.currentTarget.scrollTop)}>
      <div className="pp-grid" role="grid" aria-label={label} aria-rowcount={total + 1} aria-colcount={columns.length} style={{ width }}>
        <div className="pp-head" role="row" aria-rowindex={1}>
          {columns.map((c) => (
            <HeadCell key={c.name} c={c} spread={spread(c)} rows={profileRows} selected={picked?.name === c.name}
              onPick={(el) => setPicked((p) => (p?.name === c.name ? null : { name: c.name, el }))} />
          ))}
        </div>
        <div className="pp-rows">
          <div style={{ height: start * ROW_H }} aria-hidden="true" />
          {shown.map((i) => {
            const r = model.row(i);
            return (
              <div className="pp-tr" role="row" aria-rowindex={i + 2} key={i}>
                {columns.map((c) => {
                  const t = r ? cellText(r[c.name], c) : "";
                  const cls = `pp-td${isNumeric(c.type) ? " num" : ""}${t === null ? " empty" : ""}${flagged?.has(c.name) ? " flag" : ""}`;
                  return <div role="gridcell" className={cls} style={{ width: c.width }} key={c.name}>{t ?? "·"}</div>;
                })}
              </div>
            );
          })}
          <div style={{ height: Math.max(0, total - end) * ROW_H }} aria-hidden="true" />
        </div>
      </div>
      {picked && pickedCol && <ProfilePopover anchor={picked.el} c={pickedCol} spread={spread(pickedCol)} rows={profileRows} onClose={() => setPicked(null)} />}
    </div>
  );
}
