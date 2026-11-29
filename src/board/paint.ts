import { FONT, THEME } from "../theme";
import type { BoardDoc, BoardNode } from "./document";
import { route, type Route } from "./edges";
import { bounds } from "./geometry";
import { canvasMeasure, layoutFor, paintNote } from "./note/paint";
import { cardFill, noteStyle } from "./note/style";
import { clampLines, wrapText } from "./text";

export const PAD_X = 14;
export const PAD_TOP = 14;
export const PAD_BOTTOM = 12;
export const FONT_PX = 14;
export const LINE_H = 20;
export const NOTE_FONT = `500 ${FONT_PX}px ${FONT}`;
export const edgeInk = () => `rgba(${THEME.edgeRgb}, 0.34)`;
export const edgeInkHover = () => `rgba(${THEME.edgeRgb}, 0.6)`;

export function noteLines(ctx: CanvasRenderingContext2D, text: string, w: number, h: number) {
  ctx.font = NOTE_FONT;
  const measure = (s: string) => ctx.measureText(s).width;
  const maxW = w - PAD_X * 2;
  const maxLines = Math.floor((h - PAD_TOP - PAD_BOTTOM) / LINE_H);
  const lines = clampLines(wrapText(text, maxW, measure), maxLines, maxW, measure);
  return { lines, widths: lines.map(measure) };
}

export function strokeRoute(ctx: CanvasRenderingContext2D, r: Route) {
  ctx.beginPath();
  ctx.moveTo(r.p0.x, r.p0.y);
  ctx.bezierCurveTo(r.c0.x, r.c0.y, r.c1.x, r.c1.y, r.p1.x, r.p1.y);
  ctx.stroke();
}

export function arrowHead(ctx: CanvasRenderingContext2D, r: Route, size: number) {
  let dx = r.p1.x - r.c1.x;
  let dy = r.p1.y - r.c1.y;
  let l = Math.hypot(dx, dy);
  if (l < 1e-6) {
    dx = r.p1.x - r.p0.x;
    dy = r.p1.y - r.p0.y;
    l = Math.hypot(dx, dy) || 1;
  }
  const ux = dx / l, uy = dy / l;
  ctx.beginPath();
  ctx.moveTo(r.p1.x, r.p1.y);
  ctx.lineTo(r.p1.x - ux * size - uy * size * 0.55, r.p1.y - uy * size + ux * size * 0.55);
  ctx.lineTo(r.p1.x - ux * size + uy * size * 0.55, r.p1.y - uy * size - ux * size * 0.55);
  ctx.closePath();
  ctx.fill();
}

export interface Snapshot {
  image: string;
  width: number;
  height: number;
  region: { x: number; y: number; w: number; h: number };
  scale: number;
}

function snapshotEdges(ctx: CanvasRenderingContext2D, doc: BoardDoc, px: number) {
  ctx.lineCap = "round";
  ctx.strokeStyle = edgeInk();
  ctx.fillStyle = edgeInk();
  ctx.lineWidth = 1.5 * px;
  for (const e of Object.values(doc.edges)) {
    const a = doc.nodes[e.from];
    const b = doc.nodes[e.to];
    if (!a || !b) continue;
    const r = route(a, b);
    strokeRoute(ctx, r);
    arrowHead(ctx, r, 7 * px);
  }
}

function snapshotNode(ctx: CanvasRenderingContext2D, n: BoardNode, label: string | undefined, scale: number) {
  ctx.save();
  ctx.shadowColor = `rgba(${THEME.shadowRgb},${0.06 * Number(THEME.shadowK)})`;
  ctx.shadowBlur = 10 * scale;
  ctx.shadowOffsetY = 2 * scale;
  ctx.beginPath();
  ctx.roundRect(n.x, n.y, n.w, n.h, 12);
  ctx.fillStyle = n.kind === "note" ? cardFill(noteStyle(n.spec).background, document.documentElement.dataset.theme === "night", THEME.card) : THEME.card;
  ctx.fill();
  ctx.restore();
  ctx.lineWidth = 1 / scale;
  ctx.strokeStyle = `rgba(${THEME.strokeRgb},0.08)`;
  ctx.stroke();
  const raw = label ?? (typeof n.spec.text === "string" ? n.spec.text : "");
  ctx.save();
  ctx.translate(n.x, n.y);
  ctx.clip();
  if (n.kind === "note") {
    paintNote(ctx, layoutFor(raw, n.spec, n.w, n.h, canvasMeasure(ctx), () => null), { night: document.documentElement.dataset.theme === "night", far: false, image: () => null });
  } else {
    const empty = raw.trim() === "";
    const { lines } = noteLines(ctx, empty ? "Nota vacía" : raw, n.w, n.h);
    ctx.fillStyle = empty ? THEME.faint : THEME.noteInk;
    ctx.textBaseline = "top";
    lines.forEach((line, i) => ctx.fillText(line, PAD_X, PAD_TOP + i * LINE_H + (LINE_H - FONT_PX) / 2 - 1));
  }
  ctx.restore();
}

/** Static PNG of a board region, drawn like the live board at rest. Live nodes show their `labels` text. */
export function snapshot(doc: BoardDoc, region?: Snapshot["region"], maxSize = 1400, labels: Record<string, string> = {}): Snapshot {
  const nodes = Object.values(doc.nodes).sort((a, b) => a.z - b.z);
  const pad = 40;
  const fit = bounds(nodes);
  const area = region ?? (fit ? { x: fit.x - pad, y: fit.y - pad, w: fit.w + pad * 2, h: fit.h + pad * 2 } : { x: -400, y: -300, w: 800, h: 600 });
  const scale = Math.min(2, maxSize / Math.max(area.w, area.h));
  const width = Math.max(1, Math.round(area.w * scale));
  const height = Math.max(1, Math.round(area.h * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d")!;
  ctx.fillStyle = THEME.canvas;
  ctx.fillRect(0, 0, width, height);
  ctx.setTransform(scale, 0, 0, scale, -area.x * scale, -area.y * scale);
  const px = 1 / scale;

  snapshotEdges(ctx, doc, px);
  for (const n of nodes) snapshotNode(ctx, n, labels[n.id], scale);

  const image = canvas.toDataURL("image/png").replace(/^data:image\/png;base64,/, "");
  return { image, width, height, region: area, scale: Math.round(scale * 1000) / 1000 };
}
