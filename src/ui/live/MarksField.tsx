import { useState } from "react";
import { MARK_LABEL, MAX_MARKS, type MarkSpec } from "../../board/kinds/plot.schema";
import type { ColumnProfile } from "../../live/data";

type Type = MarkSpec["type"];
const TYPES = Object.keys(MARK_LABEL) as Type[];

const CANDLE = { open: "Apertura", close: "Cierre", high: "Máximo", low: "Mínimo" };

function fresh(type: Type, x: string, y: string, series: string | null): MarkSpec {
  switch (type) {
    case "bar":
      return { type, x, y, series, stack: true, orientation: "vertical", base: null, width: 1, label: "none", order: "value" };
    case "bins":
      return { type, x: y, series, count: "auto", stack: true, cumulative: false, highlight: null };
    case "dot":
      return { type, x, y, series, size: null };
    case "line":
    case "tick":
      return { type, x, y, series };
    case "area":
      return { type, x, y, series, stack: true };
    case "text":
      return { type, x, y, text: x };
    case "box":
      return { type, x, y, series, orientation: "vertical" };
    case "arrow":
      return { type, x, y, x2: x, y2: y, series };
    case "candle":
      return { type, x, open: y, close: y, high: y, low: y };
    case "hex":
      return { type, x, y, count: "auto", shape: "hex" };
    case "rect":
      return { type, x, x2: x, y, y2: null, value: null, palette: "auto", series };
    case "density":
      return { type, x, y, series };
    case "cell":
      return { type, x, y: series ?? x, value: y, reduce: "sum", palette: "auto", label: false };
    case "rule":
      return { type, x: null, y: 0, label: "" };
  }
}

function ColumnSelect({ label, value, columns, none, onChange }: Readonly<{ label: string; value: string | null; columns: ColumnProfile[]; none?: string; onChange: (v: string | null) => void }>) {
  const names = columns.map((c) => c.name);
  return (
    <select aria-label={label} title={label} value={value ?? ""} onChange={(e) => onChange(e.target.value || null)}>
      {none !== undefined && <option value="">{none}</option>}
      {[...names, ...(value && !names.includes(value) ? [value] : [])].map((n) => <option key={n} value={n}>{n}</option>)}
    </select>
  );
}

let markIds = 0;

/** The marks of a composed plot: the type of each and the columns it reads. */
export function MarksField({ marks, columns, onChange }: Readonly<{ marks: MarkSpec[]; columns: ColumnProfile[]; onChange: (m: MarkSpec[]) => void }>) {
  const [ids, setIds] = useState(() => marks.map(() => ++markIds));
  const set = (i: number, next: MarkSpec) => onChange(marks.map((m, j) => (j === i ? next : m)));
  const firstX = columns.find((c) => c.type !== "number")?.name ?? columns[0]?.name ?? "";
  const firstY = columns.find((c) => c.type === "number")?.name ?? columns[0]?.name ?? "";
  const add = () => {
    setIds((x) => [...x, ++markIds]);
    onChange([...marks, fresh(marks.length ? "line" : "bar", firstX, firstY, null)]);
  };
  const remove = (i: number) => {
    setIds((x) => x.filter((_, j) => j !== i));
    onChange(marks.filter((_, j) => j !== i));
  };
  const retype = (m: MarkSpec, type: Type) => {
    if (m.type === "rule") return fresh(type, firstX, firstY, null);
    return fresh(type, m.type === "bins" ? firstX : m.x, "y" in m ? m.y : m.x, "series" in m ? m.series : null);
  };
  return (
    <fieldset className="rules">
      <legend>Marcas</legend>
      {marks.length === 0 && <p className="live-probe">Cada marca dibuja las filas de una forma sobre los mismos ejes: barras, una línea, puntos.</p>}
      {marks.map((m, i) => (
        <div className="column-format" key={ids[i]}>
          <div className="rule plot-mark">
            <select aria-label="Marca" value={m.type} onChange={(e) => set(i, retype(m, e.target.value as Type))}>
              {TYPES.map((t) => <option key={t} value={t}>{MARK_LABEL[t]}</option>)}
            </select>
            {m.type === "rule" ? (
              <>
                <select aria-label="Dirección" value={m.x === null ? "y" : "x"} onChange={(e) => set(i, { ...m, x: e.target.value === "x" ? (m.y ?? 0) : null, y: e.target.value === "y" ? (m.x ?? 0) : null })}>
                  <option value="y">Horizontal</option>
                  <option value="x">Vertical</option>
                </select>
                <input aria-label="Valor" inputMode="decimal" defaultValue={m.x ?? m.y ?? 0} onBlur={(e) => {
                  const v = Number(e.target.value);
                  if (e.target.value.trim() !== "" && Number.isFinite(v)) set(i, m.x === null ? { ...m, y: v } : { ...m, x: v });
                }} />
                <input aria-label="Nombre" placeholder="nombre" maxLength={40} value={m.label} onChange={(e) => set(i, { ...m, label: e.target.value })} />
              </>
            ) : (
              <>
                <ColumnSelect label="Eje horizontal" value={m.x} columns={columns} onChange={(v) => v && set(i, { ...m, x: v })} />
                {m.type === "candle" && (["open", "close"] as const).map((k) => (
                  <ColumnSelect key={k} label={CANDLE[k]} value={m[k]} columns={columns} onChange={(v) => v && set(i, { ...m, [k]: v })} />
                ))}
                {(m.type === "bins" || m.type === "hex") && (
                  <select aria-label={m.type === "hex" ? "Hexágonos a lo ancho" : "Tramos"} value={m.count} onChange={(e) => set(i, { ...m, count: e.target.value as typeof m.count })}>
                    <option value="auto">Automáticos</option>
                    <option value="10">Cerca de 10</option>
                    <option value="20">Cerca de 20</option>
                    <option value="40">Cerca de 40</option>
                  </select>
                )}
                {m.type === "hex" && (
                  <select aria-label="Forma de las zonas" value={m.shape} onChange={(e) => set(i, { ...m, shape: e.target.value as typeof m.shape })}>
                    <option value="hex">Hexágonos</option>
                    <option value="rect">Cuadros</option>
                  </select>
                )}
                {m.type !== "bins" && m.type !== "candle" && (
                  <ColumnSelect label="Eje vertical" value={m.y} columns={columns} onChange={(v) => v && set(i, { ...m, y: v })} />
                )}
                {m.type === "text" && <ColumnSelect label="Texto" value={m.text} columns={columns} onChange={(v) => v && set(i, { ...m, text: v })} />}
                {m.type === "cell" && <ColumnSelect label="Valor (color)" value={m.value} columns={columns} onChange={(v) => v && set(i, { ...m, value: v })} />}
                {m.type !== "text" && m.type !== "candle" && m.type !== "hex" && m.type !== "cell" && (
                  <ColumnSelect label="Series (color)" value={m.series} columns={columns} none="Sin series" onChange={(v) => set(i, { ...m, series: v })} />
                )}
              </>
            )}
            <button type="button" className="rule-remove" aria-label={`Quitar ${MARK_LABEL[m.type].toLowerCase()}`} onClick={() => remove(i)}>×</button>
          </div>
          {m.type === "candle" && (
            <div className="rule plot-mark">
              {(["high", "low"] as const).map((k) => (
                <ColumnSelect key={k} label={CANDLE[k]} value={m[k]} columns={columns} onChange={(v) => v && set(i, { ...m, [k]: v })} />
              ))}
            </div>
          )}
          {m.type === "rect" && (
            <div className="rule plot-mark">
              <ColumnSelect label="Hasta, eje horizontal" value={m.x2} columns={columns} onChange={(v) => v && set(i, { ...m, x2: v })} />
              <ColumnSelect label="Desde, eje vertical" value={m.y2} columns={columns} none="Desde cero" onChange={(v) => set(i, { ...m, y2: v })} />
              <ColumnSelect label="Valor (color)" value={m.value} columns={columns.filter((c) => c.type === "number")} none="Color por serie" onChange={(v) => set(i, { ...m, value: v })} />
            </div>
          )}
          {m.type === "arrow" && (
            <div className="rule plot-mark">
              <ColumnSelect label="Hasta, eje horizontal" value={m.x2} columns={columns} onChange={(v) => v && set(i, { ...m, x2: v })} />
              <ColumnSelect label="Hasta, eje vertical" value={m.y2} columns={columns} onChange={(v) => v && set(i, { ...m, y2: v })} />
            </div>
          )}
          {m.type === "box" && (
            <div className="rule plot-mark">
              <select aria-label="Dirección" value={m.orientation} onChange={(e) => set(i, { ...m, orientation: e.target.value as typeof m.orientation })}>
                <option value="vertical">Verticales</option>
                <option value="horizontal">Horizontales</option>
              </select>
            </div>
          )}
          {m.type === "bins" && (
            <div className="rule plot-mark">
              <label className="check">
                <input type="checkbox" checked={m.stack} onChange={(e) => set(i, { ...m, stack: e.target.checked })} />
                <span>Apilar las series</span>
              </label>
              <label className="check">
                <input type="checkbox" checked={m.cumulative} onChange={(e) => set(i, { ...m, cumulative: e.target.checked })} />
                <span>Acumular los tramos</span>
              </label>
            </div>
          )}
          {(m.type === "bar" || m.type === "area" || m.type === "dot") && (
            <div className="rule plot-mark">
              {m.type === "bar" && (
                <select aria-label="Dirección" value={m.orientation} onChange={(e) => set(i, { ...m, orientation: e.target.value as typeof m.orientation })}>
                  <option value="vertical">Verticales</option>
                  <option value="horizontal">Horizontales</option>
                </select>
              )}
              {m.type === "dot" ? (
                <ColumnSelect label="Tamaño" value={m.size} columns={columns.filter((c) => c.type === "number")} none="Tamaño fijo" onChange={(v) => set(i, { ...m, size: v })} />
              ) : (
                <label className="check">
                  <input type="checkbox" checked={m.stack} onChange={(e) => set(i, { ...m, stack: e.target.checked })} />
                  <span>Apilar las series</span>
                </label>
              )}
              {m.type === "bar" && (
                <>
                  <ColumnSelect label="Inicio de la barra" value={m.base} columns={columns.filter((c) => c.type === "number")} none="Desde cero" onChange={(v) => set(i, { ...m, base: v })} />
                  <select aria-label="Texto en la barra" value={m.label} onChange={(e) => set(i, { ...m, label: e.target.value as typeof m.label })}>
                    <option value="none">Sin texto</option>
                    <option value="value">Escribir el valor</option>
                    <option value="series">Escribir la serie</option>
                  </select>
                  <select aria-label="Orden de las series" value={m.order} onChange={(e) => set(i, { ...m, order: e.target.value as typeof m.order })}>
                    <option value="value">Series de mayor a menor</option>
                    <option value="data">Series como llegan</option>
                  </select>
                  <select aria-label="Ancho" value={String(m.width)} onChange={(e) => set(i, { ...m, width: Number(e.target.value) })}>
                    <option value="1">Ancho completo</option>
                    <option value="0.6">Ancho medio</option>
                    <option value="0.3">Delgada</option>
                  </select>
                </>
              )}
            </div>
          )}
        </div>
      ))}
      {marks.length < MAX_MARKS && <button type="button" className="rule-add" disabled={!columns.length} onClick={add}>Agregar marca</button>}
    </fieldset>
  );
}
