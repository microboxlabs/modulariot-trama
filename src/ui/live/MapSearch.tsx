import { useEffect, useRef, useState } from "react";
import type { SearchHit } from "../../board/kinds/types";
import type { BoardView } from "../../board/view";

const FIND_KEYS = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘F" : "Ctrl F";

/** Board zoom from which the map's buttons show; they keep their size on screen. */
export const MAP_BUTTONS_MIN_K = 0.35;

const SearchIcon = () => (
  <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden="true">
    <circle cx="7" cy="7" r="4.3" />
    <path d="M10.3 10.3L13.5 13.5" />
  </svg>
);

interface Props {
  view: BoardView;
  id: string;
  open: boolean;
  /** The layers button sits at the right edge, so the search moves left of it. */
  besideLayers: boolean;
  onOpen: (open: boolean) => void;
  onPick: (key: string) => void;
}

/** A magnifier on a map node that opens a field to find a unit by key, name or card text and jump to it. */
export function MapSearch({ view, id, open, besideLayers, onOpen, onPick }: Readonly<Props>) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    input.current?.focus();
    input.current?.select();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const run = () => setHits((prev) => {
      const next = view.searchMarks(id, q);
      return JSON.stringify(next) === JSON.stringify(prev) ? prev : next;
    });
    run();
    const tick = window.setInterval(run, 2000);
    return () => clearInterval(tick);
  }, [open, q, view, id]);

  const go = (hit: SearchHit | undefined) => {
    if (!hit) return;
    onPick(hit.key);
    onOpen(false);
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onOpen(false);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const d = e.key === "ArrowDown" ? 1 : -1;
      setActive((i) => (hits.length ? (i + d + hits.length) % hits.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      go(hits[active] ?? hits[0]);
    }
  };

  return (
    <div className="map-search" data-node={id} data-min-k={MAP_BUTTONS_MIN_K}>
      <div className={besideLayers ? "map-search-box beside" : "map-search-box"}>
        {open ? (
          <div className="map-search-panel" onPointerDown={(e) => e.stopPropagation()}>
            <div className="map-search-field">
              <SearchIcon />
              <input
                ref={input} value={q} placeholder="Ir a un vehículo…" aria-label="Ir a un vehículo del mapa" spellCheck={false} autoComplete="off"
                role="combobox" aria-expanded={hits.length > 0} aria-controls={`map-search-${id}`}
                onChange={(e) => {
                  setQ(e.target.value);
                  setActive(0);
                }}
                onKeyDown={onKey}
                onBlur={(e) => {
                  if (!e.currentTarget.closest(".map-search-panel")?.contains(e.relatedTarget as Node | null)) onOpen(false);
                }}
              />
            </div>
            {q.trim() !== "" && (
              <ul className="map-search-hits" id={`map-search-${id}`} role="listbox" aria-label="Unidades">
                {hits.length === 0 && <li className="map-search-none">Sin coincidencias</li>}
                {hits.map((h, i) => (
                  <li key={h.key} role="option" aria-selected={i === active}>
                    <button type="button" className={i === active ? "on" : ""} onMouseEnter={() => setActive(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => go(h)}>
                      <span className="map-search-dot" style={{ "--pill": h.state?.color ?? "var(--faint)" } as React.CSSProperties} aria-hidden="true" />
                      <span className="map-search-title">{h.title}</span>
                      {(h.match ?? h.layer) && <span className="map-search-match">{h.match ?? h.layer}</span>}
                      {h.state && <span className="map-search-state">{h.state.label}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <button type="button" className="map-search-button" aria-label="Ir a un vehículo" aria-keyshortcuts={FIND_KEYS === "⌘F" ? "Meta+F" : "Control+F"} title={`Ir a un vehículo (${FIND_KEYS})`} onPointerDown={(e) => e.stopPropagation()} onClick={() => onOpen(true)}>
            <SearchIcon />
          </button>
        )}
      </div>
    </div>
  );
}
