import { timer, type Timer } from "d3-timer";
import { useEffect, useMemo, useRef, useState } from "react";
import { onKindLoaded } from "../../board/kinds";
import { THEME, THEME_EVENT } from "../../theme";
import { Gallery, shownItems, type GalleryItem } from "../connections/Gallery";
import { Modal } from "../Modal";
import { grouped, PALETTE, type PaletteEntry } from "./palette";
import "../connections.css";

/** Seconds between sample readings while a preview plays. */
const PREVIEW_STEP_S = 1.6;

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

/** A note or a query drawn whole and centred in the preview. */
function drawFitted(ctx: CanvasRenderingContext2D, entry: PaletteEntry, area: { w: number; h: number }) {
  const scale = Math.min((area.w - 24) / entry.size.w, (area.h - 20) / entry.size.h);
  ctx.translate((area.w - entry.size.w * scale) / 2, (area.h - entry.size.h * scale) / 2);
  ctx.scale(scale, scale);
  ctx.beginPath();
  ctx.roundRect(0, 0, entry.size.w, entry.size.h, 12);
  ctx.fillStyle = THEME.canvas;
  ctx.fill();
  ctx.lineWidth = 1 / scale;
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.1)`;
  ctx.stroke();
  ctx.clip();
  entry.draw?.(ctx, scale);
}

const reducedMotion = () => typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The entry drawn by its own code on a small canvas, when it becomes visible and
 * again after a theme change. A view plays its sample readings while its card
 * is hovered or focused.
 */
function Preview({ entry }: Readonly<{ entry: PaletteEntry }>) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const paint = (t?: { t: number; dt: number }) => {
      const dpr = window.devicePixelRatio || 1;
      const area = { w: canvas.clientWidth || 188, h: canvas.clientHeight || 118 };
      if (canvas.width !== Math.round(area.w * dpr) || canvas.height !== Math.round(area.h * dpr)) {
        canvas.width = Math.round(area.w * dpr);
        canvas.height = Math.round(area.h * dpr);
      }
      const ctx = canvas.getContext("2d")!;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, area.w, area.h);
      ctx.fillStyle = THEME.card;
      ctx.fillRect(0, 0, area.w, area.h);
      ctx.save();
      if (entry.fill) entry.fill(ctx, area, t);
      else drawFitted(ctx, entry, area);
      ctx.restore();
    };
    let drawn = false;
    let playing: Timer | null = null;
    const stop = whenVisible(canvas, () => {
      drawn = true;
      paint();
    });
    const again = () => drawn && paint();
    const play = () => {
      if (playing || !entry.advance || reducedMotion()) return;
      let last = 0;
      let next = 0;
      playing = timer((elapsed) => {
        const t = performance.now() / 1000;
        if (elapsed / 1000 >= next) {
          entry.advance!(t);
          next += PREVIEW_STEP_S;
        }
        paint({ t, dt: Math.min(0.05, (elapsed - last) / 1000) });
        last = elapsed;
      });
    };
    const pause = () => {
      playing?.stop();
      playing = null;
    };
    const cell = canvas.closest(".gallery-cell") ?? canvas;
    cell.addEventListener("pointerenter", play);
    cell.addEventListener("pointerleave", pause);
    cell.addEventListener("focus", play);
    cell.addEventListener("blur", pause);
    window.addEventListener(THEME_EVENT, again);
    const offKinds = onKindLoaded(again);
    return () => {
      offKinds();
      stop();
      pause();
      cell.removeEventListener("pointerenter", play);
      cell.removeEventListener("pointerleave", pause);
      cell.removeEventListener("focus", play);
      cell.removeEventListener("blur", pause);
      window.removeEventListener(THEME_EVENT, again);
    };
  }, [entry]);
  return (
    <span className="palette-preview" aria-hidden="true">
      <canvas ref={ref} />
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
