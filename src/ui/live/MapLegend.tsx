import { useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { selectedOf, type LegendIcon, type LegendImage, type LegendRow } from "../../board/legend";
import type { BoardView } from "../../board/view";
import { MAP_BUTTONS_MIN_K } from "./MapSearch";
import cond4 from "./legend/codigo-negro.svg";
import cond3 from "./legend/alerta-critica.svg";
import cond2 from "./legend/comprometida.svg";
import cond1 from "./legend/en-observacion.svg";
import cond6 from "./legend/en-tratamiento.svg";
import cond0 from "./legend/estable.svg";
import pinBlue from "./legend/blue_pin.svg";
import pinYellow from "./legend/yellow_pin.svg";
import pinRed from "./legend/red_pin.svg";

const IMAGES: Record<LegendImage, string> = {
  cond_4: cond4, cond_3: cond3, cond_2: cond2, cond_1: cond1, cond_6: cond6, cond_0: cond0, conditions: cond3, pin_blue: pinBlue, pin_yellow: pinYellow, pin_red: pinRed,
};

/** The platform's trip marker (pin-icon), 22 × 22. */
const TRIP = "M11.0135 15.3316C9.52386 15.3362 8.06629 14.8962 6.8251 14.0671C5.58391 13.2381 4.61486 12.0572 4.04048 10.6739C3.46611 9.29054 3.31221 7.76687 3.59824 6.29554C3.88427 4.82421 4.5974 3.47131 5.64743 2.40791C6.69747 1.34452 8.03725 0.618387 9.49736 0.321351C10.9575 0.0243142 12.4723 0.169711 13.8504 0.739154C15.2284 1.3086 16.4077 2.27651 17.2392 3.5205C18.0707 4.76448 18.517 6.22867 18.5217 7.7279C18.5256 9.73761 17.7374 11.6668 16.3298 13.0923C14.9223 14.5178 13.0103 15.3231 11.0135 15.3316ZM10.973 2.3369C9.90899 2.34022 8.86985 2.66101 7.98699 3.25872C7.10414 3.85642 6.41722 4.70419 6.01312 5.69482C5.60901 6.68545 5.50587 7.77445 5.71672 8.82411C5.92758 9.87376 6.44296 10.8369 7.1977 11.5918C7.95244 12.3467 8.91264 12.8594 9.95688 13.0651C11.0011 13.2707 12.0825 13.1601 13.0642 12.7473C14.046 12.3344 14.8841 11.6378 15.4724 10.7455C16.0608 9.8533 16.3731 8.80548 16.3697 7.7346C16.3635 6.29913 15.7919 4.92471 14.7802 3.91282C13.7685 2.90092 12.3993 2.33418 10.973 2.3369ZM8.30335 8.84263C8.01798 8.84352 7.74395 8.73028 7.54154 8.52783C7.33912 8.32538 7.2249 8.05029 7.22401 7.76309C7.22088 6.75789 7.61464 5.79262 8.31866 5.07964C9.02269 4.36665 9.97931 3.96435 10.9781 3.96124C11.2634 3.96035 11.5375 4.07359 11.7399 4.27604C11.9423 4.4785 12.0565 4.75358 12.0574 5.04078C12.0583 5.32798 11.9458 5.60377 11.7447 5.80748C11.5435 6.01119 11.2702 6.12614 10.9848 6.12703C10.5568 6.12836 10.1468 6.30077 9.84508 6.60634C9.54335 6.9119 9.3746 7.32559 9.37594 7.75639C9.37684 8.04359 9.26433 8.31938 9.06318 8.52309C8.86203 8.7268 8.58871 8.84174 8.30335 8.84263ZM11.0337 21.829C10.7484 21.8298 10.4743 21.7166 10.2719 21.5142C10.0695 21.3117 9.9553 21.0366 9.9544 20.7494L9.93416 14.2521C9.93327 13.9649 10.0458 13.6891 10.2469 13.4854C10.4481 13.2817 10.7214 13.1667 11.0068 13.1658C11.2921 13.1649 11.5662 13.2782 11.7686 13.4806C11.971 13.6831 12.0852 13.9582 12.0861 14.2454L12.1063 20.7427C12.1072 21.0299 11.9947 21.3057 11.7936 21.5094C11.5924 21.7131 11.3191 21.8281 11.0337 21.829Z";
const SHAPE = "M3 5.2L8 2.5l5 2.7v5.6L8 13.5l-5-2.7z";
const FUNNEL = "M2.5 3.5h11l-4.2 5v4.2l-2.6 1.3V8.5z";
const TRASH = "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5M7 7v4M9 7v4";

/** Initials of the first two words: "Geocerca interior" → "GI". */
const short = (label: string) =>
  label
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, "").charAt(0).toLocaleUpperCase("es"))
    .join("");

function Icon({ icon, label }: Readonly<{ icon: LegendIcon; label?: string }>) {
  if (icon.kind === "image") return <img className={icon.id.startsWith("pin") ? "ml-img pin" : "ml-img"} src={IMAGES[icon.id]} alt="" draggable={false} />;
  const style = icon.color ? ({ "--ml-fill": icon.color } as CSSProperties) : undefined;
  const filled = icon.color ? "ml-glyph filled" : "ml-glyph";
  switch (icon.glyph) {
    case "trip":
      return (
        <span className={filled} style={style}>
          <svg width="16" height="16" viewBox="0 0 22 22" aria-hidden="true"><path d={TRIP} fill="currentColor" /></svg>
        </span>
      );
    case "dot":
      if (icon.color) return <span className="ml-dot" style={style} />;
      return <span className="ml-glyph">{label ? short(label) : "•"}</span>;
    case "state":
      return (
        <span className="ml-glyph">
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="5" cy="5.5" r="2.4" fill="var(--ok)" /><circle cx="11" cy="5.5" r="2.4" fill="var(--accent)" /><circle cx="8" cy="11" r="2.4" fill="var(--danger)" />
          </svg>
        </span>
      );
    case "shape":
      if (label) return <span className="ml-glyph">{short(label)}</span>;
      return <span className="ml-glyph"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true"><path d={SHAPE} /></svg></span>;
    case "funnel":
      return <span className="ml-glyph"><svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" aria-hidden="true"><path d={FUNNEL} /></svg></span>;
  }
}

interface RowProps {
  view: BoardView;
  id: string;
  row: LegendRow;
  selected: string[];
  onFull: () => void;
}

function Row({ view, id, row, selected, onFull }: Readonly<RowProps>) {
  const [open, setOpen] = useState(false);
  const choose = (next: string[]) => {
    if (!view.setLegend(id, row, next)) onFull();
  };
  const toggle = (option: string) => choose(selected.includes(option) ? selected.filter((x) => x !== option) : [...selected, option]);
  const hover = (on: boolean) => view.hoverLegend(id, on ? row : null);
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    setOpen(false);
    hover(false);
    e.currentTarget.closest(".ml-row")?.querySelector<HTMLElement>(".ml-main")?.focus();
  };
  const n = selected.length;
  const chosen = n === 1 ? "opción elegida" : "opciones elegidas";
  return (
    <div className={open ? "ml-row open" : "ml-row"}>
      <button
        type="button" className={n ? "ml-main active" : "ml-main"} data-tip={row.label} aria-expanded={open}
        aria-label={n ? `${row.label}: ${n} ${chosen}` : row.label}
        onClick={() => setOpen((o) => !o)} onKeyDown={onKey}
      >
        <Icon icon={row.icon} />
        {n > 0 && <span className="ml-count" aria-hidden="true">{n}</span>}
      </button>
      {open && (
        <fieldset className="ml-options" aria-label={row.label} onPointerEnter={() => hover(true)} onPointerLeave={() => hover(false)}>
          {row.options.map((o) => {
            const on = selected.includes(o.id);
            return (
              <button key={o.id} type="button" className={on ? "ml-opt on" : "ml-opt"} data-tip={o.label} aria-label={o.label} aria-pressed={on} onClick={() => toggle(o.id)} onKeyDown={onKey} onFocus={() => hover(true)} onBlur={() => hover(false)}>
                <Icon icon={o.icon} label={o.label} />
              </button>
            );
          })}
          <button type="button" className="ml-clear" data-tip="Quitar el filtro" aria-label={`Quitar el filtro de ${row.label}`} disabled={!n} onClick={() => choose([])} onKeyDown={onKey} onFocus={() => hover(true)} onBlur={() => hover(false)}>
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={TRASH} /></svg>
          </button>
        </fieldset>
      )}
    </div>
  );
}

/**
 * The legend of a map as controls: one round button per channel or facet at the map's left edge, each opening its
 * options. Options of a row add up; rows narrow each other.
 */
export function MapLegend({ view, id, onToast }: Readonly<{ view: BoardView; id: string; onToast: (message: string) => void }>) {
  const rows = view.legendOf(id);
  if (!rows.length) return null;
  const overridden = view.legendOverridden(id);
  return (
    <div className="map-legend" data-node={id} data-min-k={MAP_BUTTONS_MIN_K} data-near="">
      <div className="ml-col" role="toolbar" aria-orientation="vertical" aria-label="Filtros del mapa" onPointerDown={(e) => e.stopPropagation()} onPointerLeave={() => view.hoverLegend(id, null)}>
        {rows.map((row) => (
          <Row key={row.id} view={view} id={id} row={row} selected={selectedOf(row, view.legendState(id, row).conditions)} onFull={() => onToast("El filtro ya tiene 12 condiciones.")} />
        ))}
        {overridden && <button type="button" className="ml-reset" onClick={() => view.resetLegend(id)} title="Vuelve a los filtros de la pizarra">Restablecer</button>}
      </div>
    </div>
  );
}
