import { useEffect, useRef } from "react";
import { sameRef, type NodeRef, type RefInfo } from "../board/attach";
import { THEME_EVENT } from "../theme";

export type DrawNode = (ctx: CanvasRenderingContext2D, id: string, w: number, h: number, dpr: number) => boolean;

export interface AttachedNode {
  ref: NodeRef;
  info: RefInfo | null;
}

const THUMB_W = 120;
const THUMB_H = 84;
const THUMB_PAD = 8;
const REDRAW_MS = 2000;

export const refLabel = (r: Pick<RefInfo, "title" | "row">) => (r.row ? `${r.title} · ${r.row.key}` : r.title);

function Thumb({ id, draw }: Readonly<{ id: string; draw: DrawNode }>) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const paint = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      el.width = THUMB_W * dpr;
      el.height = THUMB_H * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, THUMB_W, THUMB_H);
      ctx.translate(THUMB_PAD, THUMB_PAD);
      draw(ctx, id, THUMB_W - THUMB_PAD * 2, THUMB_H - THUMB_PAD * 2, dpr);
    };
    paint();
    const timer = window.setInterval(paint, REDRAW_MS);
    window.addEventListener(THEME_EVENT, paint);
    return () => {
      clearInterval(timer);
      window.removeEventListener(THEME_EVENT, paint);
    };
  }, [id, draw]);
  return <canvas ref={canvas} className="node-card-thumb" style={{ width: THUMB_W, height: THUMB_H }} role="presentation" />;
}

interface CardsProps {
  items: AttachedNode[];
  draw: DrawNode;
  onRemove: (ref: NodeRef) => void;
  onFocus: (id: string) => void;
}

/** One card per attached node above the composer field: its drawing, its title and a remove button. */
export function AttachedCards({ items, draw, onRemove, onFocus }: Readonly<CardsProps>) {
  return (
    <ul className="node-cards" aria-label="Nodos adjuntos">
      {items.map(({ ref, info }) => {
        const label = info ? refLabel(info) : "Nodo eliminado";
        return (
          <li key={`${ref.nodeId}:${ref.row?.key ?? ""}`} className="node-card">
            <button type="button" className="node-card-open" title={`${label} · ir al nodo`} aria-label={`Ir a ${label}`} onClick={() => onFocus(ref.nodeId)}>
              <Thumb id={ref.nodeId} draw={draw} />
              <span className="node-card-title">{label}</span>
            </button>
            <button type="button" className="node-card-x" aria-label={`Quitar ${label}`} onClick={() => onRemove(ref)}>
              ×
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Small chips of the nodes a sent message carried; a chip of a deleted node is disabled. */
export function SentChips({ items, exists, onFocus }: Readonly<{ items: RefInfo[]; exists: (id: string) => boolean; onFocus: (id: string) => void }>) {
  return (
    <ul className="node-chips" aria-label="Nodos enviados">
      {items.map((r) => {
        const here = exists(r.nodeId);
        const label = refLabel(r);
        return (
          <li key={`${r.nodeId}:${r.row?.key ?? ""}`}>
            <button type="button" className="node-chip" disabled={!here} title={here ? `Ir a ${label}` : `${label} ya no está en la pizarra`} onClick={() => onFocus(r.nodeId)}>
              <span className="node-chip-text">{label}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export const withoutRef = (list: readonly NodeRef[], ref: NodeRef) => list.filter((r) => !sameRef(r, ref));
