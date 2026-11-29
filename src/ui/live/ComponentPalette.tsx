import { useEffect, useMemo, useRef, useState } from "react";
import { THEME, THEME_EVENT } from "../../theme";
import { Gallery, shownItems, type GalleryItem } from "../connections/Gallery";
import { Modal } from "../Modal";
import { grouped, PALETTE, type PaletteEntry } from "./palette";
import "../connections.css";

const PREVIEW = { w: 168, h: 92 };

let observer: IntersectionObserver | null = null;
const pending = new WeakMap<Element, () => void>();

/** Calls `draw` once the element first scrolls into view. */
function whenVisible(el: Element, draw: () => void): () => void {
  if (typeof IntersectionObserver === "undefined") {
    draw();
    return () => {};
  }
  observer ??= new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      observer!.unobserve(e.target);
      pending.get(e.target)?.();
      pending.delete(e.target);
    }
  });
  pending.set(el, draw);
  observer.observe(el);
  return () => {
    observer?.unobserve(el);
    pending.delete(el);
  };
}

/** The entry drawn by its own code on a small canvas, when it becomes visible and again after a theme change. */
function Preview({ entry }: Readonly<{ entry: PaletteEntry }>) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const paint = () => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = PREVIEW.w * dpr;
      canvas.height = PREVIEW.h * dpr;
      const ctx = canvas.getContext("2d")!;
      const scale = Math.min((PREVIEW.w - 16) / entry.size.w, (PREVIEW.h - 12) / entry.size.h);
      const ox = (PREVIEW.w - entry.size.w * scale) / 2;
      const oy = (PREVIEW.h - entry.size.h * scale) / 2;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, PREVIEW.w, PREVIEW.h);
      ctx.translate(ox, oy);
      ctx.scale(scale, scale);
      ctx.beginPath();
      ctx.roundRect(0, 0, entry.size.w, entry.size.h, 12);
      ctx.fillStyle = THEME.card;
      ctx.fill();
      ctx.lineWidth = 1 / scale;
      ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.1)`;
      ctx.stroke();
      ctx.save();
      ctx.clip();
      entry.draw(ctx, scale);
      ctx.restore();
    };
    let drawn = false;
    const stop = whenVisible(canvas, () => {
      drawn = true;
      paint();
    });
    const again = () => drawn && paint();
    window.addEventListener(THEME_EVENT, again);
    return () => {
      stop();
      window.removeEventListener(THEME_EVENT, again);
    };
  }, [entry]);
  return (
    <span className="palette-preview" aria-hidden="true">
      <canvas ref={ref} style={{ width: PREVIEW.w, height: PREVIEW.h }} />
    </span>
  );
}

const markOf = (e: PaletteEntry) => () => <Preview entry={e} />;

/** Why the palette opened: views for one query node, or anything for a place on the board. */
export interface PaletteState {
  viewsOnly?: boolean;
  queryNodeId?: string;
  /** World point to place at; the centre of the view when absent. */
  at?: { x: number; y: number };
}

interface Props {
  request: PaletteState;
  onPick: (entry: PaletteEntry) => void;
  onClose: () => void;
}

/** Search, categories and live previews of everything that can be added to the board. */
export function ComponentPalette({ request, onPick, onClose }: Readonly<Props>) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const entries = useMemo(() => grouped(PALETTE.filter((e) => !request.viewsOnly || e.view)), [request.viewsOnly]);
  const items = useMemo<GalleryItem[]>(
    () => entries.map((e) => ({ id: e.id, label: e.label, blurb: e.description, keywords: `${e.keywords} ${e.category}`, available: true, group: e.category, mark: markOf(e) })),
    [entries],
  );
  const pick = (id: string) => {
    const e = entries.find((x) => x.id === id);
    if (e) onPick(e);
  };
  const onSearchKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && query) {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      search.current?.closest(".palette")?.querySelector<HTMLElement>(".gallery-cell")?.focus();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const first = shownItems(items, query)[0];
      if (first) pick(first.id);
    }
  };
  return (
    <Modal label={request.viewsOnly ? "Agregar vista" : "Agregar componente"} className="palette" onClose={onClose}>
      <h2>{request.viewsOnly ? "Agregar vista" : "Agregar componente"}</h2>
      <input
        ref={search}
        data-autofocus=""
        className="palette-search"
        type="search"
        placeholder="Buscar componentes"
        aria-label="Buscar componentes"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onSearchKey}
        spellCheck={false}
        autoComplete="off"
      />
      <div className="palette-scroll" data-scroll="">
        <Gallery items={items} label="Componentes" query={query} onPick={pick} search={search} className="previews" />
      </div>
    </Modal>
  );
}
