import { useEffect, useMemo, useRef, useState } from "react";
import { TYPES, type ConnectionType } from "../../connections/registry";
import { typeMatches } from "../../connections/format";
import { SearchIcon, ServiceMark } from "./marks";

const COLUMNS = 3;

/** Logo grid of connection types. Typing filters, arrows move, Enter picks, Esc goes back. */
export function Gallery({ onPick, onBack }: { onPick: (t: ConnectionType) => void; onBack: () => void }) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => TYPES.filter((t) => typeMatches(t, query)), [query]);

  useEffect(() => search.current?.focus(), []);

  const cells = () => [...(grid.current?.querySelectorAll<HTMLButtonElement>(".gallery-cell") ?? [])];
  const move = (from: number, delta: number) => {
    const list = cells();
    const next = Math.max(0, Math.min(list.length - 1, from + delta));
    list[next]?.focus();
  };

  const onGridKey = (e: React.KeyboardEvent) => {
    const list = cells();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    const step: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLUMNS, ArrowUp: -COLUMNS };
    if (e.key in step) {
      e.preventDefault();
      if (e.key === "ArrowUp" && i < COLUMNS) search.current?.focus();
      else move(i, step[e.key]);
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      search.current?.focus();
    }
  };

  return (
    <div
      className="gallery"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          if (query) setQuery("");
          else onBack();
        }
      }}
    >
      <div className="conn-search big">
        <SearchIcon />
        <input
          ref={search}
          value={query}
          placeholder="Buscar un servicio"
          aria-label="Buscar un servicio"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              cells()[0]?.focus();
            } else if (e.key === "Enter") {
              e.preventDefault();
              const first = shown.find((t) => t.available);
              if (first) onPick(first);
            }
          }}
        />
      </div>
      <div className="gallery-grid" ref={grid} role="listbox" aria-label="Tipos de conexión" onKeyDown={onGridKey}>
        {shown.map((t, i) => (
          <button
            key={t.id}
            type="button"
            role="option"
            aria-selected={false}
            aria-disabled={!t.available}
            className={t.available ? "gallery-cell" : "gallery-cell soon"}
            style={{ ["--i" as string]: Math.min(i, 12) }}
            onClick={() => t.available && onPick(t)}
          >
            <ServiceMark type={t.id} size={40} dim={!t.available} />
            <span className="gallery-name">{t.label}</span>
            <span className="gallery-blurb">{t.available ? t.blurb : "Próximamente"}</span>
          </button>
        ))}
        {shown.length === 0 && <p className="ai-muted">Ningún servicio coincide con «{query}».</p>}
      </div>
    </div>
  );
}
