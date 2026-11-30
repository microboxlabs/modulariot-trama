import { Fragment, useRef, type ReactNode } from "react";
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
  /** Heading the item is listed under; items of a group must be next to each other. */
  group?: string;
}

export const TYPE_ITEMS: GalleryItem<TypeId>[] = TYPES.filter((t) => !t.builtin).map((t) => ({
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
  className?: string;
}

const center = (el: HTMLElement) => el.offsetLeft + el.offsetWidth / 2;

/** The cell in the next row up or down whose centre is closest to the current one; undefined past the edge. */
export function cellAcross(cells: HTMLElement[], i: number, down: boolean): HTMLElement | undefined {
  const top = cells[i].offsetTop;
  const rows = cells.filter((c) => (down ? c.offsetTop > top : c.offsetTop < top));
  if (!rows.length) return undefined;
  const rowTop = down ? Math.min(...rows.map((c) => c.offsetTop)) : Math.max(...rows.map((c) => c.offsetTop));
  const x = center(cells[i]);
  const row = rows.filter((c) => c.offsetTop === rowTop);
  return row.reduce((a, b) => (Math.abs(center(b) - x) < Math.abs(center(a) - x) ? b : a), row[0]);
}

/** Grid of marks. Arrows move, Enter picks; the search field lives with the caller. */
export function Gallery<Id extends string>({ items, label, onPick, query = "", selected, compact, search, className }: Readonly<Props<Id>>) {
  const grid = useRef<HTMLDivElement>(null);
  const shown = shownItems(items, query);

  const onKeyDown = (e: React.KeyboardEvent) => {
    const cells = [...(grid.current?.querySelectorAll<HTMLButtonElement>(".gallery-cell") ?? [])];
    const i = cells.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      cells[Math.max(0, Math.min(cells.length - 1, i + (e.key === "ArrowRight" ? 1 : -1)))]?.focus();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = cellAcross(cells, i, e.key === "ArrowDown");
      if (next) next.focus();
      else if (e.key === "ArrowUp") search?.current?.focus();
    } else if (search && e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey) {
      search.current?.focus();
    }
  };

  const classes = ["gallery-grid", compact ? "compact" : "", className ?? ""].filter(Boolean).join(" ");
  return (
    <div className={classes} ref={grid} role="listbox" tabIndex={-1} aria-label={label} onKeyDown={onKeyDown}>
      {shown.map((t, i) => (
        <Fragment key={t.id}>
          {t.group && t.group !== shown[i - 1]?.group && <h3 className="gallery-group">{t.group}</h3>}
          <button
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
        </Fragment>
      ))}
      {shown.length === 0 && <p className="ai-muted">Nada coincide con «{query}».</p>}
    </div>
  );
}
