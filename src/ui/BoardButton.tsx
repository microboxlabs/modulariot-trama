import { useId, useRef, useState } from "react";
import { autoUpdate, flip, FloatingPortal, hide, offset, shift, useFloating } from "@floating-ui/react";
import { ArchiveIcon, RestoreIcon, StarIcon } from "./icons";

export interface BoardPreviewTarget {
  id: string;
  anchor: HTMLElement;
  name: string;
  meta: string;
  archived: boolean;
}

const previewPlacement = [offset(6), flip(), shift({ padding: 8 }), hide()];

export function BoardPreview({ target }: { target: BoardPreviewTarget }) {
  const { refs, floatingStyles, isPositioned, middlewareData } = useFloating({
    open: true,
    elements: { reference: target.anchor },
    placement: "right-start",
    strategy: "fixed",
    middleware: previewPlacement,
    whileElementsMounted: autoUpdate,
  });

  return (
    <FloatingPortal>
      <div ref={refs.setFloating} className="board-popover"
        style={{ ...floatingStyles, visibility: isPositioned && !middlewareData.hide?.referenceHidden ? "visible" : "hidden" }}>
        <div className="board-preview" role="tooltip">
          <strong>{target.name}</strong>
          <span>{target.meta}</span>
          {target.archived && <span>Archivada</span>}
        </div>
      </div>
    </FloatingPortal>
  );
}

interface Props {
  name: string;
  className?: string;
  active: boolean;
  changed: boolean;
  meta: string;
  archived: boolean;
  favorite: boolean;
  onOpen: () => void;
  onRename: (name: string) => void;
  onArchive: () => void;
  onFavorite: () => void;
  onPreview: (target: BoardPreviewTarget) => void;
  onPreviewEnd: (anchor: HTMLElement) => void;
}

export function BoardButton({
  name, className = "item", active, changed, meta, archived, favorite,
  onOpen, onRename, onArchive, onFavorite, onPreview, onPreviewEnd,
}: Props) {
  const [editing, setEditing] = useState(false);
  const previewId = useId();
  const row = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const favoriteLabel = favorite ? "Quitar de favoritas" : "Fijar como favorita";
  const archiveLabel = archived ? "Restaurar" : "Archivar";

  const startEditing = () => {
    if (row.current) onPreviewEnd(row.current);
    setEditing(true);
  };

  const finish = (value: string, save: boolean, restoreFocus = false) => {
    setEditing(false);
    const next = value.trim();
    if (save && next && next !== name) onRename(next);
    if (restoreFocus) requestAnimationFrame(() => button.current?.focus());
  };

  return (
    <div ref={row} className={active ? "item-row on" : "item-row"}
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse" && !editing) {
          onPreview({ id: previewId, anchor: event.currentTarget, name, meta, archived });
        }
      }}
      onPointerLeave={(event) => onPreviewEnd(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.key !== "F2" || editing) return;
        event.preventDefault();
        event.stopPropagation();
        startEditing();
      }}>
      {editing ? (
        <div className={className}>
          <input className="item-rename" aria-label="Nombre de la pizarra" defaultValue={name} autoFocus
            onFocus={(event) => event.currentTarget.select()}
            onBlur={(event) => finish(event.currentTarget.value, true)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
              event.preventDefault();
              finish(event.currentTarget.value, event.key === "Enter", true);
            }} />
        </div>
      ) : (
        <>
          <button ref={button} type="button" className={className} aria-current={active ? "page" : undefined}
            aria-keyshortcuts="F2" onClick={onOpen} onDoubleClick={startEditing}>
            <span className="board-title"><span className="item-title">{name}</span></span>
            {changed && <span className="change-badge">Cambios</span>}
          </button>
          <div className="board-actions">
            <button type="button" className="board-action" title={favoriteLabel}
              aria-label={`${favoriteLabel}: ${name}`} aria-pressed={favorite} onClick={onFavorite}>
              <StarIcon filled={favorite} />
            </button>
            <button type="button" className="board-action" title={archiveLabel} aria-label={`${archiveLabel}: ${name}`}
              onClick={() => {
                if (row.current) onPreviewEnd(row.current);
                onArchive();
              }}>
              {archived ? <RestoreIcon /> : <ArchiveIcon />}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
