import { useRef, type ReactNode } from "react";
import type { CredentialKind } from "../../dashboard/server";
import { typeMatches } from "../../connections/format";
import { kindOf, TYPES, type TypeId } from "../../connections/registry";
import { KindMark, ServiceMark } from "./marks";

export interface GalleryItem<Id extends string = string> {
  id: Id;
  label: string;
  blurb: string;
  keywords: string;
  available: boolean;
  mark: (size: number) => ReactNode;
}

export const TYPE_ITEMS: GalleryItem<TypeId>[] = TYPES.map((t) => ({
  id: t.id,
  label: t.label,
  blurb: t.available ? t.blurb : "Próximamente",
  keywords: t.keywords,
  available: t.available,
  mark: (size) => <ServiceMark type={t.id} size={size} dim={!t.available} />,
}));

export function kindItems(kinds: CredentialKind[]): GalleryItem<CredentialKind>[] {
  return kinds.map((k) => {
    const info = kindOf(k);
    return { id: k, label: info.label, blurb: info.blurb, keywords: k.toLowerCase().replaceAll("_", " "), available: true, mark: (size) => <KindMark kind={k} size={size} /> };
  });
}

export function shownItems<T extends GalleryItem>(items: T[], query: string): T[] {
  return items.filter((t) => typeMatches(t, query));
}

interface Props<Id extends string> {
  items: GalleryItem<Id>[];
  label: string;
  onPick: (id: Id) => void;
  query?: string;
  /** Marks the picked item; used by the compact picker inside a form. */
  selected?: Id;
  compact?: boolean;
  /** Focus moves here on ArrowUp from the first row and when typing in the grid. */
  search?: React.RefObject<HTMLInputElement | null>;
}

/** Grid of marks. Arrows move, Enter picks; the search field lives with the caller. */
export function Gallery<Id extends string>({ items, label, onPick, query = "", selected, compact, search }: Readonly<Props<Id>>) {
  const grid = useRef<HTMLDivElement>(null);
  const shown = shownItems(items, query);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const cells = [...(grid.current?.querySelectorAll<HTMLButtonElement>(".gallery-cell") ?? [])];
    const i = cells.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const columns = Math.max(1, cells.filter((c) => c.offsetTop === cells[0].offsetTop).length);
    const step: Record<string, number> = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns, ArrowUp: -columns };
    if (e.key in step) {
      e.preventDefault();
      if (e.key === "ArrowUp" && i < columns && search) search.current?.focus();
      else cells[Math.max(0, Math.min(cells.length - 1, i + step[e.key]))]?.focus();
    } else if (search && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
      search.current?.focus();
    }
  };

  return (
    <div className={compact ? "gallery-grid compact" : "gallery-grid"} ref={grid} role="listbox" aria-label={label} onKeyDown={onKeyDown}>
      {shown.map((t, i) => (
        <button
          key={t.id}
          type="button"
          role="option"
          aria-selected={selected === t.id}
          aria-disabled={!t.available}
          className={`gallery-cell${t.available ? "" : " soon"}${selected === t.id ? " on" : ""}`}
          style={{ ["--i" as string]: Math.min(i, 12) }}
          onClick={() => t.available && onPick(t.id)}
        >
          {t.mark(compact ? 22 : 40)}
          <span className="gallery-text">
            <span className="gallery-name">{t.label}</span>
            <span className="gallery-blurb">{t.blurb}</span>
          </span>
        </button>
      ))}
      {shown.length === 0 && <p className="ai-muted">Nada coincide con «{query}».</p>}
    </div>
  );
}
