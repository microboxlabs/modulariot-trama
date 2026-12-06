// A picture of the whole board for share cards: the board's own schematic drawing, without map tiles or DOM.
import { THEME } from "../theme";
import type { BoardDoc } from "../board/document";
import { route } from "../board/edges";
import { bounds } from "../board/geometry";
import { arrowHead, edgeInk, strokeRoute } from "../board/paint";
import { presented } from "../board/presentation";
import type { BoardView } from "../board/view";
import type { PublishRequest } from "./contract";

export const THUMB = { w: 800, h: 500 };
const PAD = 48;
const MAX_BYTES = 1_000_000;

export interface Frame {
  scale: number;
  dx: number;
  dy: number;
}

/** Scale and offset that fit every node in `w` × `h` with a margin, never enlarging past 1. */
export function fitFrame(doc: Pick<BoardDoc, "nodes">, w = THUMB.w, h = THUMB.h): Frame {
  const b = bounds(Object.values(doc.nodes));
  if (!b) return { scale: 1, dx: w / 2, dy: h / 2 };
  const scale = Math.min(1, (w - PAD * 2) / Math.max(b.w, 1), (h - PAD * 2) / Math.max(b.h, 1));
  return { scale, dx: (w - b.w * scale) / 2 - b.x * scale, dy: (h - b.h * scale) / 2 - b.y * scale };
}

function toBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

async function encode(canvas: HTMLCanvasElement): Promise<Blob | null> {
  for (const [type, q] of [["image/webp", 0.85], ["image/jpeg", 0.85], ["image/jpeg", 0.6]] as const) {
    const blob = await toBlob(canvas, type, q);
    if (blob?.type === type && blob.size <= MAX_BYTES) return blob;
  }
  return null;
}

/** Renders the board `view` shows as readers see it, in the current theme, at `pixels` device pixels per point. */
export function drawBoard(view: BoardView, full: BoardDoc, canvas: HTMLCanvasElement, pixels = 1) {
  const doc = presented(full);
  canvas.width = THUMB.w * pixels;
  canvas.height = THUMB.h * pixels;
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(pixels, 0, 0, pixels, 0, 0);
  ctx.fillStyle = THEME.canvas;
  ctx.fillRect(0, 0, THUMB.w, THUMB.h);
  const f = fitFrame(doc);
  ctx.save();
  ctx.setTransform(f.scale * pixels, 0, 0, f.scale * pixels, f.dx * pixels, f.dy * pixels);
  ctx.lineCap = "round";
  ctx.strokeStyle = edgeInk();
  ctx.fillStyle = edgeInk();
  ctx.lineWidth = 1.5 / f.scale;
  for (const e of Object.values(doc.edges)) {
    const a = doc.nodes[e.from];
    const b = doc.nodes[e.to];
    if (!a || !b) continue;
    const r = route(a, b);
    strokeRoute(ctx, r);
    arrowHead(ctx, r, 7 / f.scale);
  }
  ctx.restore();
  for (const n of Object.values(doc.nodes).sort((a, b) => a.z - b.z)) {
    ctx.save();
    ctx.translate(f.dx + n.x * f.scale, f.dy + n.y * f.scale);
    view.drawThumb(ctx, n.id, n.w * f.scale, n.h * f.scale, pixels);
    ctx.restore();
  }
}

export async function renderThumbnail(view: BoardView, doc: BoardDoc): Promise<NonNullable<PublishRequest["thumbnail"]> | null> {
  const canvas = document.createElement("canvas");
  drawBoard(view, doc, canvas);
  const blob = await encode(canvas);
  if (!blob) return null;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCodePoint(...bytes.subarray(i, i + 0x8000));
  return { contentType: blob.type as "image/webp" | "image/jpeg", data: btoa(text) };
}
